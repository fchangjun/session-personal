// Compiled only with --features smoke. No user files, proxy or browser access.
use crate::{
    cards,
    flow::{issue, Reply, Worker},
    proxy,
};
use serde_json::{json, Value};

const LEGACY_ID: &str = "legacy-00000000-0000-4000-8000-000000000001";

#[derive(Default)]
pub struct Service {
    installed_fox: bool,
    waited: bool,
    state: Value,
}
impl Worker for Service {
    fn ask(&mut self, op: &str, data: Value) -> Reply {
        let account = json!({"email":"lin@example.test","plan":"free"});
        self.state = match op {
            "boot" => {
                return Ok(json!({
                "camoufox":{"version":"156.0.1-beta.36","ready":self.installed_fox}}));
            }
            "installCamoufox" if data == json!({}) => {
                self.installed_fox = true;
                self.state = json!({"status":"installed"});
                return Ok(json!({"status":"installing"}));
            }
            "parse" => {
                return proxy::parse(
                    data["raw"].as_str().unwrap(),
                    data["protocol"].as_str().unwrap(),
                )
            }
            "test"
                if self.installed_fox
                    && data["mode"] == "proxy"
                    && data["config"]["host"] == "192.0.2.1"
                    && data["config"]["password"] == "sample-password" =>
            {
                self.state = json!({"status":"network_ok","mode":"proxy","exitIp":"203.0.113.9","route":{"protocol":"socks5","relayMode":"system","dnsMode":"proxy"}});
                return Ok(json!({"status":"testing"}));
            }
            "useLocalNetwork" if data == json!({}) && self.installed_fox => {
                json!({"status":"network_ok","mode":"local"})
            }
            "login" if !self.installed_fox || data != json!({"token":"fixture-session"}) => {
                return Err(issue("FIXTURE", "Camoufox 登录参数错误"))
            }
            "login" if !self.waited => {
                self.waited = true;
                json!({"status":"awaiting_account"})
            }
            "login" | "recheck" => json!({"status":"authenticated","account":account}),
            "matchingCards" => return Ok(json!([])),
            "legacy" => {
                return Ok(json!([{
                    "id": LEGACY_ID, "brand": "Visa", "last4":"1111", "expiry":"12/35",
                    "billing":{"name":"Legacy Holder","country":"US","region":"NH",
                         "city":"Nashua","postalCode":"03060","line1":"24 Example Road","line2":""},
                    "subscriptions":[]
                }]))
            }
            "revealCard" if data["email"] == account["email"] => {
                return match data.get("legacy") {
                    Some(card) if card["id"] == LEGACY_ID => Ok(json!("4111111111111111")),
                    None => Ok(json!(true)),
                    _ => Err(cards::bad_card()),
                }
            }
            "poll" => return Ok(self.state.clone()),
            "fill" if data == json!({"plan":"plus","manual":true}) => {
                self.state =
                    json!({"status":"checkout_open","checkoutPlan":"plus","account":account});
                return Ok(json!({"status":"preparing_checkout"}));
            }
            "fill" if data["plan"] == "plus" => {
                let mut input = data["card"].clone();
                let legacy = data.get("legacyId").is_some();
                if legacy {
                    if data["legacyId"].as_str() != LEGACY_ID.strip_prefix("legacy-") {
                        return Err(cards::bad_card());
                    }
                    input["cardNumber"] = json!("4111111111111111");
                    input["expiry"] = json!("12/35");
                }
                let (card, form) = cards::normalize(&input)?;
                if (!legacy && form["cardNumber"] != "4242424242424242")
                    || form["expiry"] != "12/35"
                {
                    return Err(issue("FIXTURE", "卡片数据错误"));
                }
                if form["cvc"] == "111" {
                    self.state = json!({"status":"checkout_attention","active":true,
                        "error":issue("CHECKOUT_ATTENTION", "模拟部分预填。")});
                    return Ok(json!({"status":"preparing_checkout","profile":card}));
                }
                if !legacy
                    && form["cvc"] == "321"
                    && form["billing"]
                        != json!({"country":"US","city":"Nashua","region":"NH","line1":"16 Example Road","name":"Test Holder","postalCode":"03060","line2":""})
                {
                    return Err(issue("FIXTURE", "地址数据错误"));
                }
                self.state =
                    json!({"status":"checkout_ready","checkoutPlan":"plus","account":account});
                return Ok(json!({"status":"preparing_checkout","profile":card}));
            }
            "stop" | "resetNetwork" => json!({"status":"idle"}),
            "focus" => return Ok(json!({"focused":true})),
            _ => return Err(issue("FIXTURE", "未预期的操作")),
        };
        Ok(self.state.clone())
    }
}
