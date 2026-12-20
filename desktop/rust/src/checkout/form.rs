use super::{
    dom::{Control, Snapshot},
    field::{
        Field::{self, *},
        Input,
    },
    *,
};
use std::thread::sleep;

pub(super) fn confirmation(c: &Control) -> bool {
    c.button && pattern!(r"(?i)^(?:Subscribe(?:\s.*)?|Pay(?:\s.*)?|Confirm (?:subscription|payment|and subscribe)|Start (?:subscription|free trial)|Upgrade to (?:ChatGPT\s+)?(?:Go|Plus|Pro(?:\s+(?:100|200|500))?)|升级(?:至|到)\s*(?:ChatGPT\s*)?(?:Go|Plus|Pro(?:\s*(?:100|200|500))?)|订阅.*|确认订阅|确认支付|开始免费试用|支付.*)$").is_match(&c.label)
}
fn saved(c: &Control) -> bool {
    let pattern = pattern!(r"(?i)(?:^|[^a-z])saved(?:[^a-z]|$)|已保存|••••|\*{4}");
    [&c.label, &c.text, &c.tag]
        .iter()
        .any(|s| pattern.is_match(s))
}
fn new_card(c: &Control) -> bool {
    if !c.enabled || c.selected || saved(c) || confirmation(c) {
        return false;
    }
    let card = pattern!(
        r"(?i)^(?:(?:(?:New|Add(?: new)?|Use(?: a)? new)\s+)?(?:Card|Credit card|Credit or debit card|Debit or credit card)(?:\s+payment)?|(?:使用|添加|新增|新)?(?:银行卡|信用卡|信用卡或借记卡|借记卡或信用卡|信用卡/借记卡|借记卡/信用卡)(?:付款|支付)?)(?:\s+(?:Visa|Mastercard|Amex|American Express|Discover|JCB|UnionPay|银联)(?:[\s,/]+(?:Visa|Mastercard|Amex|American Express|Discover|JCB|UnionPay|银联|\+\d+))*)*$"
    );
    let tagged = c.tag.split_whitespace().any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "card" | "card-tab" | "card-tab-button" | "new-card" | "new_card"
        )
    });
    (card.is_match(&c.label) && (c.text.is_empty() || card.is_match(&c.text)))
        || (tagged && (c.choice || c.button))
}
fn verify_headings(snapshot: &Snapshot, plan: &str) -> Result<()> {
    for h in &snapshot.headings {
        if h.to_ascii_lowercase().starts_with("chatgpt ")
            && pricing::product(h).is_some_and(|id| !matches_plan(&id, plan))
        {
            return Err(conflicting());
        }
    }
    Ok(())
}
pub(super) fn check_product(browser: &mut Browser, page: &Page, plan: &str) -> Result<()> {
    let frames = inspect(browser, page)?;
    let main = frames.first().ok_or_else(changed)?;
    verify_headings(&dom::snapshot(browser, main, false)?, plan)
}

// Before any card details have been sent, the site may transfer control
// from its own checkout to a specific hosted processor on the same tab.
fn before_input(browser: &mut Browser, page: &mut Page, plan: &str) -> Result<()> {
    let actual = page_by_id(browser, &page.id)?;
    if actual.url == page.url {
        return Ok(());
    }
    let previous = parse(&page.url).ok_or_else(changed)?;
    let next = parse(&actual.url).ok_or_else(changed)?;
    if origin(&previous) != SHOP
        || !entry_url(&previous)
        || !HOSTED.contains(&origin(&next))
        || !entry_url(&next)
    {
        return Err(changed());
    }
    explicit_plan(&next, plan)?;
    browser.checkout = Some((page.id.clone(), actual.url.clone(), plan.into()));
    *page = actual;
    Ok(())
}
enum Payment {
    Ready,
    Reveal(Box<(Frame, Control)>),
    Loading,
}

fn payment_probe(browser: &mut Browser, page: &Page, plan: &str) -> Result<Payment> {
    let frames = inspect(browser, page)?;
    let mut alternatives = vec![];
    let mut saved_selected = false;
    for f in &frames {
        let s = dom::snapshot(browser, f, false)?;
        verify_headings(&s, plan)?;
        saved_selected |= s.controls.iter().any(|c| c.selected && saved(c));
        alternatives.extend(s.controls.into_iter().filter(new_card).map(|c| (f, c)));
    }
    if !saved_selected && Number.find(browser, &frames)?.is_some() {
        return Ok(Payment::Ready);
    }
    let safe_count = alternatives.iter().filter(|(_, c)| c.safe).count();
    if safe_count > 1 || (safe_count == 0 && alternatives.len() > 1) {
        return Err(attention(
            "发现多个银行卡付款入口，请在官网选择要填写的新卡表单。",
        ));
    }
    if let Some((frame, control)) = alternatives
        .iter()
        .position(|(_, c)| c.safe)
        .map(|i| alternatives.swap_remove(i))
        .or_else(|| alternatives.pop())
    {
        if !control.safe {
            return Err(attention("请在官方结账页选择银行卡付款方式。"));
        }
        return Ok(Payment::Reveal(Box::new((frame.clone(), control))));
    }
    Ok(Payment::Loading)
}

fn choose_payment(browser: &mut Browser, page: &mut Page, plan: &str) -> Result<()> {
    let end = Instant::now() + WAIT;
    let mut last_click = None;
    let mut clicks = 0;
    while Instant::now() < end {
        before_input(browser, page, plan)?;
        check_challenge(browser, page)?;
        match payment_probe(browser, page, plan) {
            // During hosted redirects Chrome replaces the renderer before it
            // publishes its new target URL. Retry only the read-only probe.
            Err(e) if transient(&e) => (),
            Err(e) => return Err(e),
            Ok(Payment::Ready) => return Ok(()),
            Ok(Payment::Reveal(target))
                if clicks < 3
                    && last_click
                        .is_none_or(|t: Instant| t.elapsed() >= Duration::from_millis(1200)) =>
            {
                let (frame, control) = *target;
                dom::activate(browser, &frame, &control, dom::Action::RevealForm)?;
                clicks += 1;
                last_click = Some(Instant::now());
            }
            Ok(_) => (),
        }
        sleep(POLL);
    }
    Err(attention(
        "未能打开可填写的新银行卡表单，请在官网核对付款方式。",
    ))
}
fn wait_for(browser: &mut Browser, page: &Page, keys: &[Field], manual: bool) -> Result<Field> {
    let deadline = Instant::now() + WAIT;
    let mut expand = manual;
    while Instant::now() < deadline {
        if page_by_id(browser, &page.id)?.url != page.url {
            return Err(changed());
        }
        check_challenge(browser, page)?;
        let step = (|| -> Result<Option<(Field, bool)>> {
            let frames = inspect(browser, page)?;
            for &field in keys {
                if field.find(browser, &frames)?.is_some() {
                    return Ok(Some((field, false)));
                }
            }
            if expand {
                let mut entries = vec![];
                for f in &frames {
                    let snapshot = dom::snapshot(browser, f, false)?;
                    for c in snapshot.controls {
                        let valid = pattern!(
                            r"(?i)^(?:Enter (?:the |your )?(?:billing )?address manually|手动(?:输入|填写)(?:账单)?地址)$"
                        );
                        if c.button
                            && c.enabled
                            && valid.is_match(&c.label)
                            && (c.text.is_empty() || valid.is_match(&c.text))
                        {
                            entries.push((f, c));
                        }
                    }
                }
                if entries.len() > 1 {
                    return Err(attention("发现多个手动填写地址入口，请在官网核对。"));
                }
                if let Some((f, c)) = entries.pop() {
                    if !c.safe {
                        return Err(attention("请在官方结账页手动展开账单地址。"));
                    }
                    if c.expanded.as_deref() != Some("true") {
                        dom::activate(browser, f, &c, dom::Action::RevealForm)?;
                    }
                    return Ok(Some((keys[0], true)));
                }
            }
            Ok(None)
        })();
        match step {
            Ok(Some((_, true))) => expand = false,
            Ok(Some((field, false))) => return Ok(field),
            Ok(None) => {}
            Err(e) if transient(&e) => {}
            Err(e) => return Err(e),
        }
        sleep(POLL);
    }
    Err(attention(if manual {
        "信用卡资料已填入，账单地址区域尚未出现。请在官网核对或手动填写。"
    } else {
        "未找到银行卡有效期，请在官网核对。"
    }))
}

// Only inspect and scroll to the final action. A required checkbox, a
// disabled button or a different product always needs manual review.
fn review(browser: &mut Browser, page: &Page, plan: &str, final_read: bool) -> Result<()> {
    let deadline = Instant::now() + WAIT;
    loop {
        if page_by_id(browser, &page.id)?.url != page.url {
            return Err(changed());
        }
        let probe = (|| -> Result<(Vec<(Frame, Control)>, bool)> {
            let frames = inspect(browser, page)?;
            let mut actions = vec![];
            let mut invalid = false;
            for f in &frames {
                let s = dom::snapshot(browser, f, false)?;
                verify_headings(&s, plan)?;
                invalid |= s.invalid;
                actions.extend(
                    s.controls
                        .into_iter()
                        .filter(confirmation)
                        .map(|c| (f.clone(), c)),
                );
            }
            Ok((actions, invalid))
        })();
        let (mut actions, invalid) = match probe {
            Ok(found) => found,
            Err(e) if !final_read && transient(&e) && Instant::now() < deadline => {
                sleep(POLL);
                continue;
            }
            Err(e) => return Err(e),
        };
        if actions.len() > 1 {
            return Err(attention("请在官方结账页核对最终确认步骤。"));
        }
        if let Some((f, c)) = actions.pop().filter(|(_, c)| c.enabled) {
            if invalid {
                return Err(attention(
                    "官方表单还有待核对或确认的项目，请在浏览器中处理。",
                ));
            }
            if final_read {
                dom::activate(browser, &f, &c, dom::Action::ScrollOnly)?;
            }
            return Ok(());
        }
        if final_read || Instant::now() >= deadline {
            return Err(attention(
                "资料已填入，官方结账页仍有待处理项目，请在浏览器中核对提示。",
            ));
        }
        sleep(POLL);
    }
}

fn required<'a>(data: &'a Value, key: &str) -> Result<&'a str> {
    data[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| issue("INVALID_CHECKOUT", "请核对结账资料。"))
}
pub(super) fn fill(
    browser: &mut Browser,
    page: &mut Page,
    plan: &str,
    data: &Value,
    email: &str,
) -> Result<()> {
    let b = &data["billing"];
    let name = required(b, "name")?;
    let country = required(b, "country")?;
    let number = required(data, "cardNumber")?;
    let cvc = required(data, "cvc")?;
    let expiry = required(data, "expiry")?;
    let (month, year) = expiry
        .split_once('/')
        .ok_or_else(|| issue("INVALID_CHECKOUT", "请检查有效期。"))?;
    let line1 = required(b, "line1")?;
    let line2 = b["line2"].as_str().unwrap_or_default();
    let city = required(b, "city")?;
    let region = b["region"].as_str().unwrap_or_default();
    let postal = b["postalCode"].as_str().unwrap_or_default();

    choose_payment(browser, page, plan)?;
    check_product(browser, page, plan)?;
    let mut written = Vec::new();
    let mut write =
        |browser: &mut Browser, field: Field, value: &str, optional: bool| -> Result<()> {
            let input = Input {
                value,
                country,
                optional,
                verify: false,
            };
            if field.apply(browser, page, input, Instant::now() + WAIT)? {
                written.push((field, value.to_owned()));
            }
            Ok(())
        };
    write(browser, Number, number, false)?;
    write(browser, Cardholder, name, true)?;
    if wait_for(browser, page, &[Expiry, Month], false)? == Expiry {
        write(browser, Expiry, expiry, false)?;
    } else {
        write(browser, Month, month, false)?;
        write(browser, Year, &format!("20{year}"), false)?;
    }
    write(browser, Cvc, cvc, false)?;
    browser.bring(page)?;
    wait_for(browser, page, &[Country, Line1, Street], true)?;
    write(browser, Country, country, false)?;
    let street = wait_for(browser, page, &[Line1, Street], true)?;
    if street == Street {
        write(browser, Name, name, false)?;
        write(browser, Email, email, true)?;
        write(
            browser,
            Street,
            format!("{line1}\n{line2}").trim_end(),
            false,
        )?;
    } else {
        write(browser, Line1, line1, false)?;
        // Stripe Address Element shows Country and an autocomplete Line1 upfront
        // while keeping City, State and ZIP collapsed behind "Enter address manually".
        wait_for(browser, page, &[City], true)?;
        write(browser, Name, name, false)?;
        write(browser, Email, email, true)?;
        write(browser, Line2, line2, line2.is_empty())?;
    }
    write(browser, City, city, false)?;
    write(browser, Region, region, region.is_empty())?;
    write(browser, Postal, postal, postal.is_empty())?;

    // A change of country or region may recreate earlier inputs. First
    // repair those, then wait for tax recalculation and perform a read-only
    // pass before the UI is allowed to mark this profile as prefilled.
    for verify in [false, true] {
        check_product(browser, page, plan)?;
        let deadline = Instant::now() + WAIT;
        for (field, value) in &written {
            let input = Input {
                value,
                country,
                optional: false,
                verify,
            };
            field.apply(browser, page, input, deadline)?;
        }
        review(browser, page, plan, verify)?;
    }
    Ok(())
}
