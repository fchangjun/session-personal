use crate::cards;
use crate::history::{self, PreviousCard, Record};
use crate::vault::{Book, Card, Node, Storage};
use serde_json::{json, Value};

pub type Reply = Result<Value, Value>;
pub trait Worker {
    fn ask(&mut self, op: &str, data: Value) -> Reply;
}
pub fn issue(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message})
}
fn locked() -> Value {
    issue(
        "STORAGE_UNAVAILABLE",
        "无法读写本地 JSON。可临时使用，请检查文件格式和权限。",
    )
}
fn invalid() -> Value {
    issue("INVALID_REQUEST", "请检查输入后重试。")
}
fn verified() -> Value {
    issue("NOT_VERIFIED", "请先完成账号验证。")
}

// Only fixed URLs can reach the default browser. The public invite is the
// same as in the guide. Never append user data or proxy credentials.
const NODE_PROVIDER_PAGE: &str = "https://m.novproxy.com/add/invite/quw91xw4k";
const SESSION_PAGE: &str = "https://chatgpt.com/api/auth/session";
const RELEASES_PAGE: &str = "https://github.com/fchangjun/session-personal/releases";

fn open_external(url: &'static str) -> Reply {
    if !matches!(url, NODE_PROVIDER_PAGE | SESSION_PAGE | RELEASES_PAGE) {
        return Err(invalid());
    }
    #[cfg(not(any(test, feature = "smoke")))]
    {
        let opened = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .output()
            .is_ok_and(|result| result.status.success());
        if !opened {
            let message = match url {
                NODE_PROVIDER_PAGE => "无法打开 NovProxy 官网，请检查默认浏览器。",
                RELEASES_PAGE => "无法打开 GitHub 版本页面，请检查默认浏览器。",
                _ => "无法打开会话页面，请检查默认浏览器。",
            };
            return Err(issue("OPEN_PAGE", message));
        }
    }
    Ok(json!(true))
}

pub struct Flow<W, S> {
    worker: W,
    storage: S,
    saved: Option<Book>,
    testing: Option<(Node, bool)>,
    tested: bool,
    expected_email: Option<String>,
    email: Option<String>,
    current: String,
    plan: Option<String>,
    pending: Option<Card>,
    previous: Vec<PreviousCard>,
    listed_saved: bool,
    editable: bool,
}
impl<W: Worker, S: Storage> Flow<W, S> {
    pub fn new(worker: W, storage: S) -> Self {
        let saved = storage.load().ok();
        Self {
            worker,
            storage,
            saved,
            testing: None,
            tested: false,
            expected_email: None,
            email: None,
            current: String::new(),
            plan: None,
            pending: None,
            previous: Vec::new(),
            listed_saved: false,
            editable: false,
        }
    }
    fn update(&mut self, apply: impl FnOnce(&mut Book)) -> Result<(), Value> {
        let mut next = self.saved.clone().ok_or_else(locked)?;
        apply(&mut next);
        self.storage.save(&next).map_err(|_| locked())?;
        self.saved = Some(next);
        Ok(())
    }
    fn reset_identity(&mut self) {
        self.expected_email = None;
        self.email = None;
        self.current.clear();
        self.plan = None;
        self.pending = None;
        self.previous.clear();
        self.listed_saved = false;
        self.editable = false;
    }
    pub fn records(&self) -> Result<Vec<Record>, Value> {
        if self.saved.is_none() && !self.previous.iter().any(|c| !c.subscriptions.is_empty()) {
            return Err(locked());
        }
        Ok(history::records(
            self.saved.as_ref(),
            self.email.as_deref(),
            &self.previous,
        ))
    }
    fn status(&mut self, mut result: Value) -> Reply {
        let state = result["status"].as_str().unwrap_or_default().to_string();
        self.editable = matches!(state.as_str(), "authenticated" | "checkout_attention");
        match state.as_str() {
            "network_ok" => {
                if let Some((node, remember)) = self.testing.take() {
                    self.tested = true;
                    if remember {
                        if let Err(e) = self.update(|b| b.node = Some(node)) {
                            result["warning"] = e["message"].clone();
                        } else {
                            result["remembered"] = json!(true);
                        }
                    } else if self
                        .saved
                        .as_ref()
                        .and_then(|s| s.node.as_ref())
                        .is_some_and(|old| node.same_endpoint(old))
                    {
                        if let Err(e) = self.update(|b| b.node = None) {
                            result["warning"] = e["message"].clone();
                        } else {
                            result["forgotten"] = json!(true);
                        }
                    }
                }
            }
            "network_error" => {
                self.testing = None;
                self.tested = false;
            }
            "authenticated" => {
                let email = result["account"]["email"]
                    .as_str()
                    .filter(|e| e.contains('@'));
                // A hint from a pasted JSON is a veto, never evidence of a
                // login. Check it before looking up any history or cards.
                if let (Some(expected), Some(observed)) = (self.expected_email.take(), email) {
                    if !expected.eq_ignore_ascii_case(observed.trim()) {
                        self.reset_identity();
                        self.worker.ask("stop", Value::Null)?;
                        return Err(issue(
                            "ACCOUNT_CHANGED",
                            "官网账号与粘贴的会话邮箱不一致，已停止。请核对本人账号后重新验证。",
                        ));
                    }
                }
                if !self.tested
                    || email.is_none()
                    || self.email.as_deref().is_some_and(|previous| {
                        !previous.eq_ignore_ascii_case(email.unwrap_or_default())
                    })
                {
                    self.reset_identity();
                    self.worker.ask("stop", Value::Null)?;
                    return Err(issue(
                        "ACCOUNT_CHANGED",
                        "账号已变化或缺少邮箱，请重新验证。",
                    ));
                }
                let email = email.unwrap().to_string();
                self.current = result["account"]["plan"].as_str().unwrap_or("").to_owned();
                if let Some(book) = &self.saved {
                    result["last"] = json!(book.matching(&email));
                }
                self.email = Some(email);
            }
            "checkout_ready" => {
                self.listed_saved = false;
                if let (Some(card), Some(email), Some(plan)) =
                    (self.pending.take(), self.email.clone(), self.plan.clone())
                {
                    if result["account"]["email"] == email && result["checkoutPlan"] == plan {
                        if let Err(e) = self.update(|b| b.record(email, plan, card)) {
                            result["warning"] = e["message"].clone();
                        } else {
                            result["remembered"] = json!(true);
                        }
                    }
                }
            }
            "checkout_attention" | "checkout_open" | "awaiting_verification" => self.pending = None,
            "idle" | "account_changed" | "error" => {
                self.reset_identity();
                if result["tested"] == false {
                    self.tested = false;
                }
            }
            _ => {}
        }
        Ok(result)
    }
    fn test(&mut self, data: Value) -> Reply {
        if self.testing.is_some() || self.email.is_some() {
            return Err(invalid());
        }
        self.tested = false;
        if !data.as_object().is_some_and(|obj| {
            obj.keys()
                .all(|k| matches!(k.as_str(), "mode" | "config" | "useSaved" | "remember"))
        }) || data.get("mode").is_some_and(|v| v != "proxy")
        {
            return Err(invalid());
        }
        let mut node: Node =
            serde_json::from_value(data["config"].clone()).map_err(|_| invalid())?;
        if node.password.is_empty() && data["useSaved"] == true {
            let old = self
                .saved
                .as_ref()
                .and_then(|s| s.node.as_ref())
                .filter(|old| node.same_endpoint(old))
                .ok_or_else(|| issue("PASSWORD_REQUIRED", "节点已变更，请输入该节点的密码。"))?;
            node.password.clone_from(&old.password);
        }
        let result = self
            .worker
            .ask("test", json!({"mode":"proxy","config":node}))?;
        self.testing = Some((node, data["remember"] == true));
        Ok(result)
    }
    fn use_local_network(&mut self, data: Value) -> Reply {
        if self.testing.is_some() || self.email.is_some() || data != json!({}) {
            return Err(invalid());
        }
        self.tested = false;
        let result = self.worker.ask("useLocalNetwork", json!({}))?;
        if result["status"] != "network_ok" || result["mode"] != "local" {
            return Err(invalid());
        }
        self.reset_identity();
        self.tested = true;
        Ok(result)
    }
    fn reveal_card(&mut self, data: Value) -> Reply {
        let email = self.email.as_deref().ok_or_else(verified)?;
        if !self.tested || !self.editable || self.plan.is_none() || self.pending.is_some() {
            return Err(verified());
        }
        let id = data["id"].as_str().ok_or_else(invalid)?;
        let (legacy, key) = id
            .strip_prefix("legacy-")
            .map_or((false, id), |key| (true, key));
        if data.as_object().is_none_or(|obj| obj.len() != 1)
            || key.len() != 36
            || uuid::Uuid::try_parse(key).is_err()
        {
            return Err(invalid());
        }
        // Validate the exact picker selection. Never use a last-four match,
        // accept a caller-supplied account, or send saved numbers to the browser.
        if legacy {
            let mut candidates = self.previous.iter().filter(|c| c.id == id);
            let shown = json!(candidates.next().ok_or_else(cards::bad_card)?);
            if candidates.next().is_some() {
                return Err(cards::bad_card());
            }
            let number = self
                .worker
                .ask("revealCard", json!({"email":email,"legacy":shown}))?;
            cards::reveal(&number, &shown)
        } else {
            let book = self
                .saved
                .as_ref()
                .filter(|_| self.listed_saved)
                .ok_or_else(cards::bad_card)?;
            let mut candidates = book.cards.iter().filter(|c| c.id == id);
            let card = candidates.next().ok_or_else(cards::bad_card)?;
            if candidates.next().is_some() {
                return Err(cards::bad_card());
            }
            if self.worker.ask("revealCard", json!({"email":email}))? != true {
                return Err(verified());
            }
            cards::reveal(&json!(card.card_number), &card.display())
        }
    }
    fn fill(&mut self, data: Value) -> Reply {
        let plan = self.plan.as_deref().ok_or_else(verified)?;
        if self.email.is_none() || !self.tested || self.pending.is_some() {
            return Err(verified());
        }
        let manual = data["manual"] == true;
        let remember = !manual && data["remember"] == true;
        let mut payload = json!({"plan":plan, "manual":manual});
        if !manual {
            let mut input = data["card"].clone();
            if !input.is_object() {
                return Err(invalid());
            }
            if let Some(id) = data["cardId"].as_str() {
                if let Some(legacy) = id.strip_prefix("legacy-") {
                    payload["legacyId"] = json!(legacy);
                } else {
                    let stored = self
                        .saved
                        .as_ref()
                        .and_then(|b| b.cards.iter().find(|c| c.id == id))
                        .ok_or_else(|| issue("CARD_MISSING", "已存卡片已移除，请重新选择。"))?;
                    input["cardNumber"] = json!(stored.card_number);
                    input["expiry"] = json!(stored.expiry);
                }
            }
            if remember && self.saved.is_none() {
                return Err(locked());
            }
            payload["remember"] = json!(remember);
            payload["card"] = input;
        }
        let mut result = self.worker.ask("fill", payload)?;
        // The private normalized card can only travel from the worker to
        // the vault after checkout_ready. Never return it to the WebView.
        let profile = result
            .as_object_mut()
            .ok_or_else(invalid)?
            .remove("profile");
        self.pending = profile
            .filter(|_| remember)
            .and_then(|v| serde_json::from_value(v).ok());
        self.status(result)
    }
    pub fn execute(&mut self, op: &str, data: Value) -> Reply {
        match op {
            "boot" => {
                let mut result = self.worker.ask("boot", json!({}))?;
                result["node"] = json!(self
                    .saved
                    .as_ref()
                    .and_then(|b| b.node.as_ref())
                    .map(Node::display));
                result["storage"] = json!(self.saved.is_some());
                result["preview"] = json!(cfg!(feature = "dev"));
                result["version"] = json!(env!("CARGO_PKG_VERSION"));
                Ok(result)
            }
            "parse" => self.worker.ask("parse", data),
            "installCamoufox" => {
                if data != json!({})
                    || self.tested
                    || self.testing.is_some()
                    || self.email.is_some()
                {
                    return Err(invalid());
                }
                self.worker.ask(op, data)
            }
            "test" => self.test(data),
            "useLocalNetwork" => self.use_local_network(data),
            "openReleases" => {
                if data != json!({}) {
                    return Err(invalid());
                }
                open_external(RELEASES_PAGE)
            }
            "openNodeProvider" => {
                if self.testing.is_some() || self.email.is_some() || data != json!({}) {
                    return Err(invalid());
                }
                open_external(NODE_PROVIDER_PAGE)
            }
            "openSessionPage" => {
                if !self.tested || self.email.is_some() || data != json!({}) {
                    return Err(invalid());
                }
                open_external(SESSION_PAGE)
            }
            "login" => {
                if !self.tested || self.email.is_some() {
                    return Err(issue("NOT_TESTED", "请先选择本机环境或测试节点。"));
                }
                if !data.as_object().is_some_and(|obj| {
                    obj.keys()
                        .all(|k| matches!(k.as_str(), "token" | "expectedEmail"))
                }) {
                    return Err(invalid());
                }
                if data["token"]
                    .as_str()
                    .is_none_or(|token| token.trim().is_empty())
                {
                    return Err(issue(
                        "TOKEN_REQUIRED",
                        "请粘贴 sessionToken 或完整会话 JSON。",
                    ));
                }
                let result = self.worker.ask(op, json!({"token":data["token"]}))?;
                self.expected_email = data["expectedEmail"]
                    .as_str()
                    .filter(|value| value.len() <= 254 && value.contains('@'))
                    .map(str::to_owned);
                self.status(result)
            }
            "poll" | "recheck" => {
                let result = self.worker.ask(op, json!({}))?;
                self.status(result)
            }
            "select" => {
                if self.email.is_none() || self.pending.is_some() {
                    return Err(verified());
                }
                let plan = data["plan"].as_str().unwrap_or_default();
                if !matches!(plan, "go" | "plus" | "100" | "200" | "500") || plan == self.current {
                    return Err(issue("INVALID_PLAN", "请选择可开通的个人套餐。"));
                }
                self.plan = Some(plan.into());
                Ok(json!({"plan":plan}))
            }
            "fill" => self.fill(data),
            "revealCard" => self.reveal_card(data),
            "focus" => self.worker.ask(op, json!({})),
            "legacy" | "matchingCards" if self.email.is_some() && data == json!({}) => {
                let cards = self.worker.ask(op, json!({}))?;
                self.previous = serde_json::from_value(cards).map_err(|_| invalid())?;
                Ok(json!(&self.previous))
            }
            "previous" if self.email.is_some() => self.worker.ask(op, json!({})),
            "records" if data == json!({}) => Ok(self
                .records()?
                .iter()
                .map(|row| row.for_view(self.email.as_deref()))
                .collect()),
            "overview" => {
                let mut result = self.saved.as_ref().ok_or_else(locked)?.overview();
                self.listed_saved = self.email.is_some();
                result["last"] = json!(self
                    .email
                    .as_deref()
                    .and_then(|e| self.saved.as_ref()?.matching(e)));
                Ok(result)
            }
            "forgetNode" => {
                self.update(|b| b.node = None)?;
                Ok(json!({}))
            }
            "removeCard" => {
                let id = data["id"].as_str().ok_or_else(invalid)?;
                if self.pending.is_some() {
                    return Err(invalid());
                }
                self.update(|b| b.remove(id))?;
                Ok(json!({}))
            }
            "clearHistory" => {
                self.update(|b| b.visits.clear())?;
                Ok(json!({}))
            }
            "stop" | "resetNetwork" => {
                let reply = self.worker.ask(op, json!({}))?;
                if op == "resetNetwork" || self.testing.is_some() {
                    self.tested = false;
                }
                self.testing = None;
                self.reset_identity();
                Ok(reply)
            }
            _ => Err(issue("UNKNOWN_ACTION", "此操作不可用。")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::Memory;

    #[derive(Default)]
    struct Fake {
        commands: Vec<(String, Value)>,
        reply: Value,
    }
    impl Worker for Fake {
        fn ask(&mut self, op: &str, data: Value) -> Reply {
            self.commands.push((op.to_owned(), data));
            if op == "boot" {
                return Ok(json!({"camoufox":{"version":"test","ready":true}}));
            }
            Ok(self.reply.clone())
        }
    }
    fn node() -> Value {
        json!({"host":"192.0.2.1","port":8080,"username":"sample","password":"temporary",
            "protocol":"http","width":1280,"height":800})
    }
    fn profile() -> Value {
        json!({"cardNumber":"4242424242424242","expiry":"12/35","last4":"4242","brand":"Visa","id":"card-one",
            "billing":{"name":"Lin Chen","country":"PH","line1":"Sample","line2":"","city":"Sample City","postalCode":"1100","region":"Sample"},
            "token":"never-record-token","cvc":"never-record-cvc"})
    }
    fn authenticated() -> Flow<Fake, Memory> {
        let mut f = Flow::new(Fake::default(), Memory);
        f.tested = true;
        f.status(
            json!({"status":"authenticated","account":{"email":"lin@example.test","plan":"free"}}),
        )
        .unwrap();
        f.execute("select", json!({"plan":"plus"})).unwrap();
        f
    }
    #[test]
    fn only_install_before_network_selection_and_require_token_at_step_two() {
        let mut f = Flow::new(Fake::default(), Memory);
        assert!(f
            .execute("installCamoufox", json!({"url":"https://invalid.test"}))
            .is_err());
        f.execute("installCamoufox", json!({})).unwrap();
        assert!(f
            .execute("useLocalNetwork", json!({"engine":"custom"}))
            .is_err());
        assert!(f
            .execute("test", json!({"config":node(),"executable":"other"}))
            .is_err());
        f.worker.reply = json!({"status":"network_ok","mode":"local"});
        f.execute("useLocalNetwork", json!({})).unwrap();
        for data in [
            json!({}),
            json!({"token":""}),
            json!({"token":"fixture","engine":"other"}),
        ] {
            assert!(f.execute("login", data).is_err());
        }
        assert!(f.execute("installCamoufox", json!({})).is_err());
        f.worker.reply = json!({"status":"verifying"});
        f.execute("login", json!({"token":"fixture"})).unwrap();
        assert_eq!(
            f.worker.commands.last().unwrap().1,
            json!({"token":"fixture"})
        );
        let mut f = Flow::new(Fake::default(), Memory);
        f.execute("test", json!({"config":node()})).unwrap();
        assert!(f.execute("installCamoufox", json!({})).is_err());
    }
    #[test]
    fn no_login_or_payment_before_checks() {
        let mut f = Flow::new(Fake::default(), Memory);
        for op in [
            "openSessionPage",
            "login",
            "fill",
            "revealCard",
            "select",
            "legacy",
            "confirmPayment",
            "autoPay",
            "session/confirm-payment",
        ] {
            assert!(f.execute(op, json!({})).is_err());
        }
        assert!(f.worker.commands.is_empty());
    }
    #[test]
    fn card_number_requires_a_listed_card_and_active_payment_session() {
        let mut f = authenticated();
        let mut card: Card = serde_json::from_value(profile()).unwrap();
        card.id = uuid::Uuid::new_v4().to_string();
        let request = json!({"id":card.id});
        f.saved.as_mut().unwrap().cards.push(card.clone());
        f.worker.reply = json!(true);
        assert!(f.execute("revealCard", request.clone()).is_err());
        let list = f.execute("overview", json!({})).unwrap();
        assert!(!list.to_string().contains("42424242"));
        for invalid in [
            json!({}),
            json!({"id":"4242"}),
            json!({"id":uuid::Uuid::new_v4().to_string()}),
            json!({"id":card.id,"email":"lin@example.test"}),
        ] {
            assert!(f.execute("revealCard", invalid).is_err());
        }
        f.plan = None;
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.execute("select", json!({"plan":"plus"})).unwrap();
        assert!(f.worker.commands.is_empty());
        let revealed = f.execute("revealCard", request.clone()).unwrap();
        assert_eq!(revealed, json!({"cardNumber":"4242424242424242"}));
        assert_eq!(
            f.worker.commands,
            vec![("revealCard".to_owned(), json!({"email":"lin@example.test"}))]
        );
        f.worker.reply = json!(false);
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.worker.reply = json!(true);
        f.saved.as_mut().unwrap().cards.push(card.clone());
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.saved.as_mut().unwrap().cards.pop();
        for state in [
            "preparing_checkout",
            "awaiting_verification",
            "checkout_open",
            "checkout_ready",
        ] {
            f.status(json!({"status":state})).unwrap();
            assert!(f.execute("revealCard", request.clone()).is_err());
        }
        f.status(json!({"status":"checkout_attention"})).unwrap();
        f.execute("overview", json!({})).unwrap();
        assert!(f.execute("revealCard", request.clone()).is_ok());
        f.execute("stop", json!({})).unwrap();
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.status(json!({"status":"authenticated","account":{"email":"other@example.test"}}))
            .unwrap();
        f.execute("select", json!({"plan":"plus"})).unwrap();
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.execute("overview", json!({})).unwrap();
        f.execute("removeCard", request.clone()).unwrap();
        assert!(f.execute("revealCard", request).is_err());
    }
    #[test]
    fn revealing_legacy_cards_never_forwards_the_worker_reply_or_permissions_across_sessions() {
        let mut f = authenticated();
        let mut shown = profile();
        shown["id"] = json!(format!("legacy-{}", uuid::Uuid::new_v4()));
        shown["subscriptions"] = json!([]);
        let request = json!({"id":shown["id"]});
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.worker.reply = json!([shown]);
        let list = f.execute("legacy", json!({})).unwrap();
        assert!(!list.to_string().contains("42424242"));
        assert!(f.records().unwrap().is_empty());
        f.worker.reply = profile();
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.worker.reply = json!("4242 4242 4242 4242");
        let revealed = f.execute("revealCard", request.clone()).unwrap();
        assert_eq!(revealed, json!({"cardNumber":"4242424242424242"}));
        let (_, sent) = f.worker.commands.last().unwrap();
        assert_eq!(sent["legacy"], list[0]);
        assert_eq!(sent["email"], "lin@example.test");
        f.worker.reply = json!("4111111111111111");
        assert!(f.execute("revealCard", request.clone()).is_err());
        f.status(json!({"status":"account_changed"})).unwrap();
        f.worker.reply = json!("4242424242424242");
        assert!(f.execute("revealCard", request).is_err());
    }
    #[test]
    fn local_network_is_explicit_never_forwards_or_forgets_a_saved_node() {
        let mut f = Flow::new(Fake::default(), Memory);
        f.execute("test", json!({"config":node(),"remember":true}))
            .unwrap();
        assert!(f.execute("useLocalNetwork", json!({})).is_err());
        f.status(json!({"status":"network_ok"})).unwrap();
        f.execute("resetNetwork", json!({})).unwrap();
        assert!(f
            .execute("useLocalNetwork", json!({"config":node()}))
            .is_err());
        assert!(f.execute("login", json!({})).is_err());
        f.worker.reply = json!({"status":"network_ok","mode":"local"});
        f.execute("useLocalNetwork", json!({})).unwrap();
        assert_eq!(
            f.worker.commands.last().unwrap(),
            &("useLocalNetwork".into(), json!({}))
        );
        assert_eq!(
            f.saved.as_ref().unwrap().node.as_ref().unwrap().password,
            "temporary"
        );
        assert!(f.execute("select", json!({"plan":"plus"})).is_err());
        assert!(f.execute("previous", json!({})).is_err());
        assert!(f.execute("fill", json!({"manual":true})).is_err());
        f.worker.reply = json!({"status":"verifying"});
        f.execute("login", json!({"token":"fixture"})).unwrap();
        f.execute("resetNetwork", json!({})).unwrap();
        assert!(f.execute("login", json!({"token":"fixture"})).is_err());
        assert!(authenticated()
            .execute("useLocalNetwork", json!({}))
            .is_err());
    }
    #[test]
    fn only_explicit_node_modes_accept_node_settings() {
        let mut f = Flow::new(Fake::default(), Memory);
        for mode in ["local", "", "test", "ph", "other"] {
            assert!(f
                .execute("test", json!({"mode":mode,"config":node()}))
                .is_err());
        }
        assert!(f.worker.commands.is_empty());
        {
            let mode = "proxy";
            f.execute("test", json!({"mode":mode,"config":node()}))
                .unwrap();
            assert_eq!(f.worker.commands.last().unwrap().1["mode"], mode);
            f.status(json!({"status":"network_error"})).unwrap();
            assert!(f.execute("login", json!({})).is_err());
        }
    }
    #[test]
    fn release_page_is_fixed_and_never_receives_session_data() {
        let mut f = Flow::new(Fake::default(), Memory);
        assert_eq!(
            RELEASES_PAGE,
            "https://github.com/fchangjun/session-personal/releases"
        );
        assert_eq!(f.execute("openReleases", json!({})).unwrap(), true);
        for data in [
            json!({"url":"https://example.test"}),
            json!({"email":"me@example.test"}),
            node(),
        ] {
            assert!(f.execute("openReleases", data).is_err());
        }
        assert!(f.worker.commands.is_empty());
    }
    #[test]
    fn node_provider_invite_is_fixed_and_needs_no_node_or_clipboard_data() {
        let mut f = Flow::new(Fake::default(), Memory);
        assert_eq!(
            NODE_PROVIDER_PAGE,
            "https://m.novproxy.com/add/invite/quw91xw4k"
        );
        assert!(open_external("https://www.novproxy.com/").is_err());
        assert_eq!(f.execute("openNodeProvider", json!({})).unwrap(), true);
        for data in [
            node(),
            json!({"code":"other"}),
            json!({"url":"https://example.test"}),
            json!({"token":"fixture"}),
        ] {
            assert!(f.execute("openNodeProvider", data).is_err());
        }
        assert!(open_external("https://example.test/").is_err());
        assert!(f.worker.commands.is_empty());
        assert!(authenticated()
            .execute("openNodeProvider", json!({}))
            .is_err());
    }
    #[test]
    fn manual_session_page_never_accepts_a_url_or_forwards_anything_to_worker() {
        let mut f = Flow::new(Fake::default(), Memory);
        f.tested = true;
        assert!(f
            .execute("openSessionPage", json!({"url":"https://example.test/"}))
            .is_err());
        assert!(f
            .execute("openSessionPage", json!({"token":"fixture"}))
            .is_err());
        assert_eq!(f.execute("openSessionPage", json!({})).unwrap(), true);
        assert!(f.worker.commands.is_empty());
        assert!(authenticated()
            .execute("openSessionPage", json!({}))
            .is_err());
    }
    #[test]
    fn json_email_can_only_veto_an_independently_verified_account() {
        let mut f = Flow::new(Fake::default(), Memory);
        f.tested = true;
        f.worker.reply = json!({"status":"verifying"});
        let payload = json!({"token":"fixture","expectedEmail":"Lin@example.test"});
        f.execute("login", payload.clone()).unwrap();
        assert_eq!(f.worker.commands[0].1, json!({"token":"fixture"}));
        f.status(json!({"status":"awaiting_account"})).unwrap();
        assert!(f.execute("select", json!({"plan":"plus"})).is_err());
        assert!(f.execute("previous", json!({})).is_err());
        let result = f
            .status(json!({"status":"authenticated","account":{
            "email":"someone-else@example.test","source":"settings"}}))
            .unwrap_err();
        assert_eq!(result["code"], "ACCOUNT_CHANGED");
        assert!(!result.to_string().contains('@'));
        assert_eq!(f.worker.commands.last().unwrap().0, "stop");
        assert!(f.email.is_none() && f.expected_email.is_none());
        f.execute("login", payload).unwrap();
        f.status(json!({"status":"authenticated","account":{
            "email":"lin@example.test","source":"settings"}}))
            .unwrap();
        assert_eq!(f.email.as_deref(), Some("lin@example.test"));
        assert!(f.expected_email.is_none());
        assert!(f.execute("select", json!({"plan":"plus"})).is_ok());
    }
    #[test]
    fn only_current_verified_node_can_be_saved_and_reused() {
        let mut f = Flow::new(Fake::default(), Memory);
        f.execute("test", json!({"config":node(),"remember":true}))
            .unwrap();
        assert!(f.saved.as_ref().unwrap().node.is_none());
        f.status(json!({"status":"network_error"})).unwrap();
        assert!(f.execute("login", json!({})).is_err());
        assert!(f.saved.as_ref().unwrap().node.is_none());
        f.execute("test", json!({"config":node(),"remember":true}))
            .unwrap();
        assert!(f.status(json!({"status":"network_ok"})).unwrap()["remembered"] == true);
        let result = f.execute("boot", json!({})).unwrap();
        assert!(result["node"]["password"].is_null());
        assert_eq!(result["node"]["hasPassword"], true);
        let mut other = node();
        other["password"] = json!("");
        other["host"] = json!("192.0.2.2");
        assert!(f
            .execute("test", json!({"config":other,"useSaved":true}))
            .is_err());
        other["host"] = json!("192.0.2.1");
        f.execute(
            "test",
            json!({"config":other,"useSaved":true,"remember":false}),
        )
        .unwrap();
        assert_eq!(
            f.worker.commands.last().unwrap().1["config"]["password"],
            "temporary"
        );
        f.status(json!({"status":"network_ok"})).unwrap();
        assert!(f.saved.unwrap().node.is_none());
    }
    #[test]
    fn remembers_automatic_preferences_not_a_single_test_result() {
        let mut f = Flow::new(Fake::default(), Memory);
        let mut config = node();
        config["protocol"] = json!("auto");
        let legacy: Node = serde_json::from_value(config.clone()).unwrap();
        assert_eq!(legacy.dns_mode, "auto");
        assert_eq!(legacy.relay_mode, "auto");
        config["relayMode"] = json!("auto");
        config["dnsMode"] = json!("auto");
        f.execute("test", json!({"config":config,"remember":true}))
            .unwrap();
        f.status(json!({"status":"network_ok","route":{
            "protocol":"socks5","relayMode":"direct","dnsMode":"local"
        }}))
        .unwrap();
        let boot = f.execute("boot", json!({})).unwrap();
        for key in ["protocol", "relayMode", "dnsMode"] {
            assert_eq!(boot["node"][key], "auto");
        }
        assert!(boot["node"].get("password").is_none());
        config["password"] = json!("");
        config["dnsMode"] = json!("local");
        assert!(f
            .execute("test", json!({"config":config,"useSaved":true}))
            .is_err());
        config["dnsMode"] = json!("auto");
        f.execute("test", json!({"config":config,"useSaved":true}))
            .unwrap();
        assert_eq!(
            f.worker.commands.last().unwrap().1["config"]["password"],
            "temporary"
        );
    }
    #[test]
    fn manual_checkout_never_forwards_card_or_token() {
        let mut f = authenticated();
        f.worker.reply = json!({"status":"preparing_checkout"});
        f.execute("fill",json!({"manual":true,"card":profile(),"token":"secret","autoPay":true,"plan":"business"})).unwrap();
        assert_eq!(
            f.worker.commands.last().unwrap().1,
            json!({"plan":"plus","manual":true})
        );
        for plan in ["business", "enterprise", "free", "edu", "unlisted"] {
            assert!(f.execute("select", json!({"plan":plan})).is_err());
        }
    }
    #[test]
    fn verified_profile_is_masked_and_only_recorded_after_successful_prefill() {
        let mut f = authenticated();
        f.worker.reply = json!({"status":"preparing_checkout","profile":profile()});
        let reply = f
            .execute("fill", json!({"remember":true,"card":profile()}))
            .unwrap();
        assert!(reply.get("profile").is_none());
        assert!(f.saved.as_ref().unwrap().cards.is_empty());
        f.status(json!({"status":"checkout_attention"})).unwrap();
        assert!(f.saved.as_ref().unwrap().cards.is_empty());
        f.execute("fill", json!({"remember":true,"card":profile()}))
            .unwrap();
        f.status(json!({"status":"checkout_ready","account":{"email":"lin@example.test"},"checkoutPlan":"plus"})).unwrap();
        let book = f.saved.as_ref().unwrap();
        assert_eq!(book.cards.len(), 1);
        assert!(book.matching("LIN@example.test").is_some());
        assert!(book.matching("bob@example.test").is_none());
        let serialized = serde_json::to_string(book).unwrap();
        for secret in ["never-record", "token", "cvc"] {
            assert!(!serialized.contains(secret));
        }
        let view = f.execute("overview", Value::Null).unwrap();
        assert!(!view.to_string().contains("42424242"));
        assert_eq!(view["last"]["cardId"], "card-one");
        f.execute("removeCard", json!({"id":"card-one"})).unwrap();
        assert!(f.saved.unwrap().visits.is_empty());
    }
    #[test]
    fn reuse_of_a_legacy_card_never_implicitly_saves_a_new_profile() {
        for remember in [false, true] {
            let mut f = authenticated();
            f.worker.reply = json!({"status":"preparing_checkout","profile":profile()});
            let response = f
                .execute(
                    "fill",
                    json!({"cardId":"legacy-first","card":{},"remember":remember}),
                )
                .unwrap();
            assert!(response.get("profile").is_none());
            let sent = &f.worker.commands.last().unwrap().1;
            assert_eq!(sent["legacyId"], "first");
            assert_eq!(sent["remember"], remember);
            f.status(json!({"status":"checkout_ready","account":{"email":"lin@example.test"},"checkoutPlan":"plus"})).unwrap();
            assert_eq!(f.records().unwrap().len(), usize::from(remember));
        }
    }

    #[test]
    fn linked_records_keep_addresses_and_people_separate_and_export_only_public_fields() {
        let mut f = authenticated();
        let mut card: Card = serde_json::from_value(profile()).unwrap();
        let book = f.saved.as_mut().unwrap();
        book.node = Some(serde_json::from_value(node()).unwrap());
        card.billing.country = "US".into();
        card.billing.region = "NH".into();
        card.billing.postal_code = "03301".into();
        card.billing.city = "Concord".into();
        book.record("Lin@example.test".into(), "plus".into(), card.clone());
        card.id = "same-again".into();
        book.record("lin@example.test".into(), "100".into(), card.clone());
        card.id = "second-address".into();
        card.billing.line1 = "10 Different Road".into();
        book.record("other@example.test".into(), "go".into(), card.clone());
        book.record("lin@example.test".into(), "500".into(), card.clone());
        card.id = "unrelated".into();
        card.card_number = "4000000000004242".into();
        book.record("lin@example.test".into(), "200".into(), card);
        assert_eq!(book.cards.len(), 3);
        assert_eq!(
            book.matching("other@example.test").unwrap().card_id,
            "second-address"
        );
        assert_eq!(
            book.matching("LIN@example.test").unwrap().card_id,
            "unrelated"
        );
        let rows = f.records().unwrap();
        assert_eq!(rows.len(), 5);
        let json = history::document(&rows);
        let profiles = json["profiles"].as_array().unwrap();
        assert_eq!(profiles.len(), 4);
        let old = &profiles[3];
        assert_eq!(old["history"].as_array().unwrap().len(), 2);
        assert_eq!(old["history"][0]["type"], "prefill");
        assert_eq!(old["history"][0]["plan"], "100");
        assert!(old["history"][0]["at"].as_str().unwrap().ends_with('Z'));
        assert_eq!(old["card"], json!({"brand":"Visa","last4":"4242"}));
        assert_eq!(old["billing"]["line1"], "Sample");
        assert_eq!(old["billing"]["postalCode"], "03301");
        assert_eq!(profiles[2]["billing"]["line1"], "10 Different Road");
        assert_eq!(profiles[2]["email"], "other@example.test");
        for private in [
            "cardNumber",
            "42424242",
            "40000000",
            "expiry",
            "cvc",
            "token",
            "password",
            "temporary",
            "card-one",
        ] {
            assert!(!json.to_string().contains(private));
        }
        assert!(f
            .execute("exportHistory", json!({"path":"/tmp/invalid.json"}))
            .is_err());
        assert!(f
            .execute("records", json!({"email":"other@example.test"}))
            .is_err());
        f.execute("removeCard", json!({"id":"second-address"}))
            .unwrap();
        assert_eq!(f.records().unwrap().len(), 3);
        f.execute("clearHistory", json!({})).unwrap();
        assert!(f.records().unwrap().is_empty());
        assert_eq!(f.saved.as_ref().unwrap().cards.len(), 2);
    }

    #[test]
    fn reuse_links_distinguish_matching_last_four_and_require_the_verified_account() {
        let mut f = authenticated();
        let mut card: Card = serde_json::from_value(profile()).unwrap();
        let book = f.saved.as_mut().unwrap();
        book.record("LIN@example.test".into(), "plus".into(), card.clone());
        card.id = "card-two".into();
        card.card_number = "4000000000004242".into();
        book.record("lin@example.test".into(), "100".into(), card.clone());
        book.record("other@example.test".into(), "go".into(), card);

        let items = f.execute("records", json!({})).unwrap();
        assert_eq!(items[0]["email"], "other@example.test");
        assert!(items[0].get("cardId").is_none());
        assert_eq!(items[1]["last4"], items[2]["last4"]);
        assert_eq!(items[1]["cardId"], "card-two");
        assert_eq!(items[2]["cardId"], "card-one");
        for private in [
            "cardNumber",
            "42424242",
            "40000000",
            "cvc",
            "expiry",
            "token",
        ] {
            assert!(!items.to_string().contains(private));
        }
        let rows = f.records().unwrap();
        for document in [json!(rows), history::document(&rows)] {
            for private in ["cardId", "card-one", "card-two"] {
                assert!(!document.to_string().contains(private));
            }
        }
        f.execute("stop", json!({})).unwrap();
        let logged_out = f.execute("records", json!({})).unwrap();
        let rows = logged_out.as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|row| row.get("cardId").is_none()));
    }

    #[test]
    fn legacy_subscription_history_is_limited_to_the_verified_session() {
        let mut f = authenticated();
        let mut previous = profile();
        previous["id"] = json!("legacy-first");
        previous["subscriptions"] = json!([{"at":1780000000,"plan":"plus"}]);
        f.worker.reply = json!([previous]);
        let visible = f.execute("matchingCards", json!({})).unwrap();
        assert!(!visible.to_string().contains("42424242"));
        assert!(visible[0].get("token").is_none());
        assert_eq!(visible[0]["expiry"], "12/35");
        let items = f.execute("records", json!({})).unwrap();
        assert_eq!(items[0]["source"], "subscription");
        assert_eq!(items[0]["cardId"], "legacy-first");
        assert_eq!(items[0]["email"], "lin@example.test");
        assert_eq!(items[0]["plan"], "plus");
        assert_eq!(items[0]["billing"]["name"], "Lin Chen");
        assert!(!items.to_string().contains("42424242"));
        assert!(f.saved.as_ref().unwrap().cards.is_empty());
        f.execute("stop", json!({})).unwrap();
        assert!(f.records().unwrap().is_empty());
        assert!(f.execute("matchingCards", json!({})).is_err());
    }

    #[test]
    fn account_change_invalidates_previous_consent() {
        let mut f = authenticated();
        f.worker.reply = json!({"status":"preparing_checkout","profile":profile()});
        f.execute("fill", json!({"remember":true,"card":profile()}))
            .unwrap();
        assert!(f
            .status(json!({"status":"authenticated","account":{"email":"another@example.test"}}))
            .is_err());
        assert!(f.pending.is_none());
        assert!(f.email.is_none());
        assert!(f.plan.is_none());
        assert!(f.saved.unwrap().visits.is_empty());
    }
    #[test]
    fn cancelling_before_success_never_persists_a_node() {
        let mut f = Flow::new(Fake::default(), Memory);
        f.execute("test", json!({"config":node(),"remember":true}))
            .unwrap();
        f.execute("resetNetwork", json!({})).unwrap();
        f.status(json!({"status":"network_ok"})).unwrap();
        assert!(!f.tested);
        assert!(f.saved.unwrap().node.is_none());
    }
    struct Unavailable;
    impl Storage for Unavailable {
        fn load(&self) -> Result<Book, ()> {
            Err(())
        }
        fn save(&self, _: &Book) -> Result<(), ()> {
            panic!("never replace inaccessible profiles")
        }
    }
    #[test]
    fn unavailable_storage_allows_temporary_use_only() {
        let mut f = Flow::new(Fake::default(), Unavailable);
        assert_eq!(f.execute("boot", json!({})).unwrap()["storage"], false);
        f.execute("test", json!({"config":node(),"remember":true}))
            .unwrap();
        assert!(f.status(json!({"status":"network_ok"})).unwrap()["warning"].is_string());
        assert!(f.tested);
        assert!(f.execute("overview", json!({})).is_err());
    }
}
