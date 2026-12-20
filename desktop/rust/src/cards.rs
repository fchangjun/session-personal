// Validation is repeated here, at the native boundary. Only reusable fields
// belong to a Card. CVC is part of the current, short-lived form only.
use crate::{
    flow::{issue, Reply},
    vault::{self, Address, Card},
};
use regex::Regex;
use serde_json::{json, Value};
use std::{fs, path::Path, sync::LazyLock};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

fn invalid(message: &str) -> Value {
    issue("INVALID_CHECKOUT", message)
}
fn bad_file() -> Value {
    issue(
        "CARDS_READ_FAILED",
        "无法读取旧版卡片，请检查 cards.json 的格式和权限。",
    )
}
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)(?:\d[\s-]*){12}|(?:cv[vc]2?|csc|安全码|校验码)\s*[:=#-]?\s*\d{3,4}|(?:session|access)[_-]?token["']?\s*[:=]"#
).unwrap()
});
fn secret(text: &str) -> bool {
    SECRET.is_match(&text.nfkc().collect::<String>())
}

fn number(v: &Value) -> Result<String, Value> {
    let value = v.as_str().unwrap_or_default().trim();
    let digits: String = value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if value.len() > 30
        || !(12..=19).contains(&digits.len())
        || !digits.bytes().all(|c| c.is_ascii_digit())
    {
        return Err(invalid("请检查信用卡号。"));
    }
    Ok(digits)
}
fn brand(digits: &str) -> &'static str {
    let prefix = digits[..4].parse::<u16>().unwrap_or_default();
    match prefix {
        4000..=4999 => "Visa",
        5100..=5599 | 2221..=2720 => "Mastercard",
        3400..=3499 | 3700..=3799 => "Amex",
        6011 | 6500..=6599 | 6440..=6499 => "Discover",
        3528..=3589 => "JCB",
        6200..=6299 => "UnionPay",
        _ => "Card",
    }
}
fn address(value: &Value, legacy: bool) -> Result<Address, Value> {
    let field = |key: &str, required: bool, lim: usize| {
        let s = value[key].as_str().unwrap_or("").trim();
        if (required && s.is_empty()) || s.chars().count() > lim || s.chars().any(char::is_control)
        {
            return Err(invalid("请检查持卡人姓名和账单地址。"));
        }
        if secret(s) {
            if legacy {
                return Ok(String::new());
            }
            return Err(invalid("请勿在地址中填写卡号、安全码或登录凭据。"));
        }
        Ok(s.to_owned())
    };
    let country = field("country", true, 2)?.to_ascii_uppercase();
    if country.len() != 2 || !country.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(invalid("请选择账单国家或地区。"));
    }
    let region_required = !legacy && matches!(country.as_str(), "US" | "CA");
    let postal_required = region_required || !legacy && country == "GB";
    Ok(Address {
        name: field("name", true, 200)?,
        country,
        line1: field("line1", true, 200)?,
        line2: field("line2", false, 200)?,
        city: field("city", true, 200)?,
        region: field("region", region_required, 200)?,
        postal_code: field("postalCode", postal_required, 20)?,
    })
}
fn is_sample(address: &Address) -> bool {
    if address.country != "US" {
        return false;
    }
    static EXAMPLES: LazyLock<Value> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../public/us-address-examples.json"))
            .expect("invalid bundled addresses")
    });
    let region = address.region.to_ascii_uppercase();
    let Some(cities) = EXAMPLES[&region].as_object() else {
        return false;
    };
    cities
        .iter()
        .find(|(city, _)| city.eq_ignore_ascii_case(&address.city))
        .and_then(|(_, rows)| rows.as_array())
        .is_some_and(|rows| {
            rows.iter().any(|row| {
                row["line1"]
                    .as_str()
                    .is_some_and(|v| v.eq_ignore_ascii_case(&address.line1))
            })
        })
}

fn expiry(value: &Value, now: Option<OffsetDateTime>) -> Result<String, Value> {
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(0[1-9]|1[0-2])\s*/?\s*([0-9]{2}|[0-9]{4})$").unwrap());
    let error = || invalid("请检查信用卡有效期。");
    let raw = value.as_str().unwrap_or("").trim();
    let m = DATE.captures(raw).ok_or_else(error)?;
    let month = m[1].parse::<u8>().map_err(|_| error())?;
    let year = m[2].parse::<i32>().map_err(|_| error())? + if m[2].len() == 2 { 2000 } else { 0 };
    if now.is_some_and(|t| (year, month) < (t.year(), t.month() as u8) || year > t.year() + 30) {
        return Err(error());
    }
    Ok(format!("{month:02}/{:02}", year % 100))
}

fn checked_number(raw: &Value) -> Result<String, Value> {
    let digits = number(raw)?;
    let sum: u32 = digits
        .bytes()
        .rev()
        .enumerate()
        .map(|(i, b)| {
            let v = u32::from(b - b'0') * (1 + (i % 2) as u32);
            if v > 9 {
                v - 9
            } else {
                v
            }
        })
        .sum();
    if sum == 0 || !sum.is_multiple_of(10) {
        return Err(invalid("请检查信用卡号。"));
    }
    Ok(digits)
}

// The eye control is the only IPC path that can return a stored number.
// Construct a new response; do not forward the backing profile or worker reply.
pub fn reveal(raw: &Value, shown: &Value) -> Reply {
    let digits = checked_number(raw)?;
    expiry(&shown["expiry"], Some(OffsetDateTime::now_utc()))?;
    if shown["last4"] != digits[digits.len() - 4..] || shown["brand"] != brand(&digits) {
        return Err(bad_card());
    }
    Ok(json!({"cardNumber": digits}))
}

pub fn bad_card() -> Value {
    issue("CARD_MISSING", "卡片已移除或资料已变化，请重新选择。")
}

pub fn normalize(input: &Value) -> Result<(Card, Value), Value> {
    let digits = checked_number(&input["cardNumber"])?;
    let cvc = input["cvc"].as_str().unwrap_or("").trim();
    if !(3..=4).contains(&cvc.len()) || !cvc.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("请填写 3 或 4 位安全码。"));
    }
    let billing = address(&input["billing"], false)?;
    if is_sample(&billing) {
        return Err(invalid("请将参考地址改为本人在发卡行登记的地址。"));
    }
    let card = Card {
        id: Uuid::new_v4().to_string(),
        brand: brand(&digits).into(),
        last4: digits[digits.len() - 4..].into(),
        card_number: digits,
        expiry: expiry(&input["expiry"], Some(OffsetDateTime::now_utc()))?,
        billing,
    };
    let details = json!({"cardNumber":card.card_number,"expiry":card.expiry,"billing":card.billing,"cvc":cvc});
    Ok((card, details))
}

fn read_legacy(path: &Path) -> Result<Vec<Value>, Value> {
    use std::io::Read;
    let file = match fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Ok(file)
            if file
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() <= 16 * 1024 * 1024) =>
        {
            file
        }
        _ => return Err(bad_file()),
    };
    let mut rows: Vec<Value> =
        serde_json::from_reader(std::io::BufReader::new(file.take(16 * 1024 * 1024)))
            .map_err(|_| bad_file())?;
    rows.truncate(100);
    Ok(rows)
}
fn legacy_rows() -> Result<Vec<Value>, Value> {
    let root = vault::data_root().ok_or_else(bad_file)?;
    read_legacy(&root.join("cards.json"))
}
pub fn restore(input: &mut Value, id: &str) -> Result<(), Value> {
    let card = legacy_rows()?
        .into_iter()
        .find(|v| v["id"] == id && Uuid::try_parse(id).is_ok())
        .ok_or_else(|| issue("CARD_NOT_FOUND", "旧版卡片已移除，请重新选择。"))?;
    input["cardNumber"] = card["cardNumber"].clone();
    input["expiry"] = card["expiry"].clone();
    Ok(())
}
pub fn legacy_number(shown: &Value, email: &str) -> Reply {
    legacy_number_from(legacy_rows()?, shown, email)
}
fn legacy_number_from(rows: Vec<Value>, shown: &Value, email: &str) -> Reply {
    let id = shown["id"]
        .as_str()
        .and_then(|id| id.strip_prefix("legacy-"))
        .ok_or_else(bad_card)?;
    let mut matches = rows.into_iter().filter(|row| row["id"] == id);
    let mut row = matches.next().ok_or_else(bad_card)?;
    // A stale picker must not silently switch to another profile. This also
    // rejects ambiguous IDs and removed verified-account matches.
    if matches.next().is_some() || masked(&row, email)? != *shown {
        return Err(bad_card());
    }
    Ok(row["cardNumber"].take())
}
fn masked(row: &Value, email: &str) -> Reply {
    let id = row["id"]
        .as_str()
        .filter(|id| id.len() == 36 && Uuid::try_parse(id).is_ok())
        .ok_or_else(bad_file)?;
    let digits = number(&row["cardNumber"]).map_err(|_| bad_file())?;
    let expiry = expiry(&row["expiry"], None).map_err(|_| bad_file())?;
    let billing = address(&row["billing"], true).map_err(|_| bad_file())?;
    let mut subscriptions: Vec<Value> = row["recharges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            if entry["verified"] != true
                || entry["source"] == "manual"
                || !entry["email"].as_str()?.trim().eq_ignore_ascii_case(email)
            {
                return None;
            }
            let at = OffsetDateTime::parse(entry["at"].as_str()?, &Rfc3339)
                .ok()?
                .unix_timestamp();
            if at < 0 {
                return None;
            }
            let plan = entry["plan"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let plan = match plan.as_str() {
                "free" | "plus" | "go" | "pro" | "100" | "200" | "500" => plan.as_str(),
                _ => "",
            };
            Some(json!({"at":at,"plan":plan}))
        })
        .take(500)
        .collect();
    subscriptions.sort_by_key(|v| std::cmp::Reverse(v["at"].as_u64()));
    Ok(
        json!({"id":format!("legacy-{id}"),"last4":&digits[digits.len()-4..],"brand":brand(&digits),
        "expiry":expiry,"billing":billing,"subscriptions":subscriptions}),
    )
}
pub fn list(op: &str, email: &str) -> Reply {
    let mut cards = legacy_rows()?
        .iter()
        .map(|row| masked(row, email))
        .collect::<Result<Vec<_>, _>>()?;
    if op != "legacy" {
        cards.retain(|v| v["subscriptions"][0]["at"].is_u64());
        cards.sort_by_key(|v| std::cmp::Reverse(v["subscriptions"][0]["at"].as_u64()));
    }
    Ok(if op == "previous" {
        cards.into_iter().next().unwrap_or_default()
    } else {
        Value::Array(cards)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value {
        json!({"cardNumber":"4242 4242 4242 4242","cvc":"987","expiry":"12/35","autoPay":true,"token":"ignored",
            "id":Uuid::new_v4().to_string(),"billing":{"name":"Demo","country":"US","line1":"Example","city":"Demo","region":"NH","postalCode":"03060"}})
    }
    #[test]
    fn only_whitelisted_fields_and_valid_data() {
        let (card, form) = normalize(&sample()).unwrap();
        assert_eq!(card.brand, "Visa");
        assert_eq!(form["cvc"], "987");
        assert!(form.get("autoPay").is_none() && form.get("token").is_none());
        assert!(serde_json::to_value(&card).unwrap().get("cvc").is_none());
        for (field, bad) in [
            ("cardNumber", "000000000000"),
            ("cardNumber", "4242424242424243"),
            ("expiry", "09/01"),
            ("cvc", "12"),
        ] {
            let mut v = sample();
            v[field] = json!(bad);
            assert!(normalize(&v).is_err());
        }
        for bad in ["ＣＶＣ 123", "sessionToken=xxx", "4242-4242-4242-4242"] {
            let mut v = sample();
            v["billing"]["city"] = json!(bad);
            assert!(normalize(&v).is_err());
        }
    }
    #[test]
    fn reveal_requires_an_unchanged_unique_valid_profile() {
        let row = sample();
        let email = "lin@example.test";
        let shown = masked(&row, email).unwrap();
        let from = |rows| legacy_number_from(rows, &shown, email);
        let raw = from(vec![row.clone()]).unwrap();
        assert_eq!(
            reveal(&raw, &shown).unwrap(),
            json!({"cardNumber":"4242424242424242"})
        );
        assert!(from(vec![]).is_err());
        assert!(from(vec![row.clone(), row.clone()]).is_err());
        let mut changed = row;
        changed["billing"]["line1"] = json!("Changed");
        assert!(from(vec![changed]).is_err());
        for value in [
            "4242",
            "4111111111111111",
            "4242424242424243",
            "4242424242424242 cvc",
        ] {
            assert!(reveal(&json!(value), &shown).is_err());
        }
        let mut expired = shown;
        expired["expiry"] = json!("01/01");
        assert!(reveal(&raw, &expired).is_err());
    }
    #[test]
    fn references_require_personal_details_before_prefill() {
        let mut v = sample();
        v["billing"]["city"] = json!("Nashua");
        v["billing"]["line1"] = json!("229 Main Street");
        assert!(normalize(&v).is_err());
        v["billing"]["line1"] = json!("16 Example Road");
        assert!(normalize(&v).is_ok());
    }
    #[test]
    fn legacy_filter_and_read_only() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("cards.json");
        let mut v = sample();
        v["recharges"] = json!([
          {"verified":true,"email":"lin@example.test","at":"2025-01-01T00:00:00Z","plan":"go","tokenHash":"secret"},
          {"verified":true,"email":"other@example.test","at":"2025-01-02T00:00:00Z","plan":"go"},
          {"verified":true,"email":"lin@example.test","source":"manual","at":"2025-01-03T00:00:00Z","plan":"go"}
        ]);
        let bytes = serde_json::to_vec(&vec![v]).unwrap();
        fs::write(&path, &bytes).unwrap();
        let shown = masked(&read_legacy(&path).unwrap()[0], "Lin@example.test").unwrap();
        assert_eq!(shown["subscriptions"].as_array().unwrap().len(), 1);
        for s in ["@", "cardNumber", "token", "secret", "cvc"] {
            assert!(!shown.to_string().contains(s))
        }
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
}
