// Compiled only with --features smoke. No user files, proxy or Chrome access.
use crate::{
    cards,
    flow::{issue, Reply, Worker},
    proxy,
};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Service {
    waited: bool,
    state: Value,
}
impl Worker for Service {
    fn ask(&mut self, op: &str, data: Value) -> Reply {
        let account = json!({"email":"lin@example.test","plan":"free"});
        self.state = match op {
            "boot" => return Ok(json!({"installed":true})),
            "parse" => {
                return proxy::parse(
                    data["raw"].as_str().unwrap(),
                    data["protocol"].as_str().unwrap(),
                )
            }
            "test"
                if data["mode"] == "proxy"
                    && data["config"]["host"] == "192.0.2.1"
                    && data["config"]["password"] == "sample-password" =>
            {
                self.state = json!({"status":"network_ok","mode":"proxy","exitIp":"203.0.113.9","route":{"protocol":"socks5","relayMode":"system","dnsMode":"proxy"}});
                return Ok(json!({"status":"testing"}));
            }
            "useLocalNetwork" => json!({"status":"network_ok","mode":"local"}),
            "login" if !self.waited => {
                self.waited = true;
                json!({"status":"awaiting_account"})
            }
            "login" | "recheck" => json!({"status":"authenticated","account":account}),
            "matchingCards" | "legacy" => return Ok(json!([])),
            "poll" => return Ok(self.state.clone()),
            "fill" if data["plan"] == "plus" => {
                let (card, form) = cards::normalize(&data["card"])?;
                if form["cardNumber"] != "4242424242424242" || form["expiry"] != "12/35" {
                    return Err(issue("FIXTURE", "卡片数据错误"));
                }
                if form["cvc"] == "321"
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
