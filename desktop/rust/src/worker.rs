//! The flow owns a single session. Only a long-running action borrows it on
//! another thread. Polling and cancellation stay responsive during startup.
use crate::{
    browser::{self, Browser},
    cards, checkout,
    flow::{issue, Reply, Worker},
    proxy::{self, Bridge},
    vault::Node,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

type Cancel = Arc<AtomicBool>;

#[derive(Default)]
struct Session {
    // Drop the browser before its only proxy route.
    browser: Option<Browser>,
    bridge: Option<Bridge>,
    account: Option<Value>,
    network: Option<Network>,
}
enum Network {
    Local,
    Proxy(Node),
}

fn busy() -> Value {
    issue("BUSY", "请先结束当前操作。")
}
fn closed() -> Value {
    issue("BROWSER_CLOSED", "本次窗口已关闭，请重新验证账号。")
}
fn changed() -> Value {
    issue(
        "ACCOUNT_CHANGED",
        "无法确认仍为原账号，已停止预填。请重新验证账号。",
    )
}
fn check_cancel(cancel: &Cancel) -> Result<(), Value> {
    if cancel.load(Ordering::Acquire) {
        Err(issue("CANCELLED", "会话已取消。"))
    } else {
        Ok(())
    }
}
fn plan_id(plan: &Value) -> Option<String> {
    let id = plan.as_str()?.to_ascii_lowercase();
    let id = id
        .strip_prefix("pro")
        .filter(|s| !s.is_empty())
        .unwrap_or(&id);
    matches!(id, "free" | "plus" | "go" | "pro" | "100" | "200" | "500").then(|| id.to_owned())
}
fn identity(result: &Value) -> Option<Value> {
    if result["kind"] != "authenticated" {
        return None;
    }
    let a = &result["account"];
    let email = a["email"].as_str()?.trim();
    if email.len() > 254
        || !email.contains('@')
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let mut safe = json!({"email":email,"plan":plan_id(&a["plan"])});
    if a["source"] == "settings" {
        safe["source"] = json!("settings")
    }
    Some(safe)
}
fn login_status(result: Value) -> Reply {
    if let Some(account) = identity(&result) {
        return Ok(json!({"status":"authenticated","active":true,"account":account}));
    }
    match result["kind"].as_str() {
        Some("attention") => Ok(json!({"status":"awaiting_verification","active":true})),
        Some("account-pending" | "authenticated" | "navigating") => Ok(
            json!({"status":"awaiting_account","active":true,"message":"请在独立窗口中确认登录账号"}),
        ),
        Some("invalid") if matches!(result["reason"].as_str(), Some("no-user" | "incomplete")) => {
            Ok(
                json!({"status":"awaiting_account","active":true,"message":"官网暂未返回完整账号信息"}),
            )
        }
        Some("invalid") => Err(issue(
            "SESSION_INVALID",
            "官网未接受登录凭证，请重新获取本人的 sessionToken。",
        )),
        _ => Err(issue(
            "SESSION_NETWORK_ERROR",
            "未能核对官网账号，请检查网络并重试。",
        )),
    }
}
fn trace(node: &Node, bridge: &Bridge, cancel: Cancel) -> Reply {
    let mut browser = Browser::launch(Some(&bridge.url()), node.width, node.height, true, cancel)?;
    browser.trace().map_err(|e| {
        if e["code"] == "PROXY_CHECK_FAILED" {
            bridge.failure().unwrap_or(e)
        } else {
            e
        }
    })
}
fn probe(node: &Node, cancel: Cancel) -> Result<(Value, Node), Value> {
    let mut last = issue("PROXY_CHECK_FAILED", "请核对节点信息后重试。");
    let relays: &[&str] = if node.relay_mode == "auto" {
        &["direct", "system"]
    } else {
        &[&node.relay_mode]
    };
    let dns: &[&str] = if node.dns_mode == "auto" {
        &["proxy", "local"]
    } else {
        &[&node.dns_mode]
    };
    for &relay in relays {
        let mut attempt = node.clone();
        attempt.relay_mode = relay.into();
        for &resolver in dns {
            check_cancel(&cancel)?;
            attempt.dns_mode = resolver.into();
            let bridge = match proxy::start(&attempt, cancel.clone()) {
                Ok(b) => b,
                Err(e) if e["code"] == "SYSTEM_PROXY_UNAVAILABLE" && node.relay_mode == "auto" => {
                    return Err(last)
                }
                Err(e) => {
                    last = e;
                    break;
                }
            };
            let route = bridge.route();
            attempt.protocol = route["protocol"].as_str().ok_or_else(busy)?.to_owned();
            match trace(&attempt, &bridge, cancel.clone()) {
                Ok(info) => {
                    return Ok((
                        json!({"status":"network_ok","mode":"proxy","exitIp":info["exitIp"],"route":route}),
                        attempt,
                    ))
                }
                Err(e) => {
                    last = e;
                    if !matches!(
                        last["code"].as_str(),
                        Some("PROXY_CHECK_FAILED" | "PROXY_CONNECTION_CLOSED" | "DNS_FAILED")
                    ) {
                        break;
                    }
                }
            }
        }
        if attempt.protocol == "https"
            || !matches!(
                last["code"].as_str(),
                Some(
                    "PROXY_CHECK_FAILED"
                        | "PROXY_CONNECTION_CLOSED"
                        | "PROXY_UNREACHABLE"
                        | "PROTOCOL_UNKNOWN"
                        | "PROXY_SOURCE_RESTRICTED"
                        | "DNS_FAILED"
                )
            )
        {
            break;
        }
    }
    Err(last)
}

impl Session {
    fn stop(&mut self) {
        self.browser = None;
        self.bridge = None;
        self.account = None;
    }
    fn start(&mut self, token: String, cancel: Cancel) -> Reply {
        let (width, height) = match self.network.as_ref().ok_or_else(busy)? {
            Network::Local => (1280, 800),
            Network::Proxy(node) => {
                // Verify again immediately before login, using the exact bridge
                // and protocol chosen by the probe. Never fall back to local.
                let bridge = proxy::start(node, cancel.clone())?;
                trace(node, &bridge, cancel.clone())?;
                self.bridge = Some(bridge);
                (node.width, node.height)
            }
        };
        let url = self.bridge.as_ref().map(Bridge::url);
        self.browser = Some(Browser::launch(
            url.as_deref(),
            width,
            height,
            false,
            cancel.clone(),
        )?);
        self.login(Some(token), cancel)
    }
    fn login(&mut self, token: Option<String>, cancel: Cancel) -> Reply {
        let browser = self.browser.as_mut().ok_or_else(closed)?;
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut token = token;
        let mut delays = [650, 1450, 2600].into_iter();
        loop {
            check_cancel(&cancel)?;
            let result = match token.take() {
                Some(t) => browser.login(&t),
                None => browser.verify(),
            };
            let result = match result {
                Err(e) if e["code"] == "VERIFICATION_FAILED" => json!({"kind":"navigating"}),
                other => other?,
            };
            let state = login_status(result)?;
            if state["status"] == "awaiting_account" {
                if let Some(ms) = delays
                    .next()
                    .filter(|ms| Instant::now() + Duration::from_millis(*ms) < deadline)
                {
                    for _ in 0..ms / 50 {
                        check_cancel(&cancel)?;
                        thread::sleep(Duration::from_millis(50))
                    }
                    continue;
                }
            }
            if state["status"] == "authenticated" {
                self.account = Some(state["account"].clone());
            }
            return Ok(state);
        }
    }
    fn prepare(&mut self, plan: String, form: Option<Value>) -> Reply {
        let account = self.account.as_ref().ok_or_else(changed)?;
        let email = account["email"].as_str().ok_or_else(changed)?;
        let browser = self.browser.as_mut().ok_or_else(closed)?;
        let verified = match browser.verify() {
            Ok(v) => v,
            Err(e) if e["code"] == "BROWSER_CLOSED" || e["code"] == "CANCELLED" => return Err(e),
            Err(_) => return Ok(json!({"status":"awaiting_verification","active":true})),
        };
        if verified["kind"] == "attention" {
            return Ok(json!({"status":"awaiting_verification","active":true}));
        }
        let current = identity(&verified).ok_or_else(changed)?;
        if !current["email"]
            .as_str()
            .is_some_and(|e| e.eq_ignore_ascii_case(email))
        {
            return Err(changed());
        }
        if current["plan"] == plan {
            return Err(issue(
                "INVALID_CHECKOUT",
                "当前账号已开通该套餐，请在官网核对。",
            ));
        }
        let result = checkout::prepare(browser, &plan, form.as_ref(), email);
        match result {
            Ok(state) if state["status"] == "checkout_open" && state["checkoutPlan"] == plan => {
                let status = if form.is_some() {
                    "checkout_ready"
                } else {
                    "checkout_open"
                };
                Ok(json!({"status":status,"account":account,"checkoutPlan":plan,"active":true}))
            }
            Err(e) if e["code"] == "VERIFICATION_REQUIRED" => {
                Ok(json!({"status":"awaiting_verification","active":true}))
            }
            Err(e)
                if matches!(
                    e["code"].as_str(),
                    Some("ACCOUNT_CHANGED" | "BROWSER_CLOSED" | "CANCELLED")
                ) =>
            {
                Err(e)
            }
            other => Ok(
                json!({"status":"checkout_attention","active":true,"manual":form.is_none(),"error":other.err().unwrap_or_else(||issue("CHECKOUT_ATTENTION","请在官网核对订单。"))}),
            ),
        }
    }
}

#[derive(Default)]
pub struct Service {
    session: Session,
    installation: Option<Arc<AtomicU8>>,
    task: Option<JoinHandle<(Session, Reply)>>,
    cancel: Cancel,
    state: Value,
}
impl Service {
    fn run(
        &mut self,
        status: &str,
        task: impl FnOnce(&mut Session, Cancel) -> Reply + Send + 'static,
    ) -> Reply {
        let mut session = std::mem::take(&mut self.session);
        let flag = self.cancel.clone();
        self.state = json!({"status":status});
        self.task = Some(thread::spawn(move || {
            let reply = task(&mut session, flag);
            (session, reply)
        }));
        Ok(self.state.clone())
    }
    fn stop(&mut self, reset: bool) {
        self.cancel.store(true, Ordering::Release);
        if let Some(job) = self.task.take() {
            if let Ok((session, _)) = job.join() {
                self.session = session
            }
        }
        self.session.stop();
        self.installation = None;
        if reset || self.state["status"] == "testing" {
            self.session.network = None
        }
        self.cancel = Cancel::default();
        self.state = json!({"status":"idle","tested":self.session.network.is_some()});
    }
    fn poll(&mut self) -> Reply {
        if self.task.as_ref().is_some_and(|t| t.is_finished()) {
            let joined = self.task.take().unwrap().join();
            self.installation = None;
            let reply = match joined {
                Ok((session, r)) => {
                    self.session = session;
                    r
                }
                Err(_) => Err(issue("SERVICE_ERROR", "操作中断，请重试。")),
            };
            self.state = match reply {
                Ok(v) => v,
                Err(e) => {
                    let testing = self.state["status"] == "testing";
                    let status = if self.state["status"] == "installing" {
                        "install_error"
                    } else if testing {
                        "network_error"
                    } else if e["code"] == "ACCOUNT_CHANGED" {
                        "account_changed"
                    } else {
                        "error"
                    };
                    let code = e["code"].as_str().unwrap_or("");
                    self.stop(
                        testing
                            || code.starts_with("PROXY_")
                            || matches!(
                                code,
                                "SYSTEM_PROXY_UNAVAILABLE"
                                    | "CAMOUFOX_MISSING"
                                    | "CAMOUFOX_INCOMPLETE"
                                    | "CAMOUFOX_START_FAILED"
                                    | "DNS_FAILED"
                                    | "PROTOCOL_UNKNOWN"
                            ),
                    );
                    json!({"status":status,"error":e,"tested":self.session.network.is_some(),"active":false})
                }
            };
        }
        if let Some(progress) = &self.installation {
            self.state["message"] =
                json!(browser::install_progress(progress.load(Ordering::Acquire)));
        }
        if self.session.browser.as_mut().is_some_and(|b| !b.alive()) {
            self.stop(false)
        }
        Ok(self.state.clone())
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        self.stop(true)
    }
}
impl Worker for Service {
    fn ask(&mut self, op: &str, data: Value) -> Reply {
        match op {
            "boot" => return Ok(browser::availability()),
            "poll" => return self.poll(),
            "resetNetwork" | "stop" => {
                self.stop(op == "resetNetwork");
                return Ok(self.state.clone());
            }
            _ => {}
        }
        if self.task.is_some() {
            return Err(busy());
        }
        let s = &mut self.session;
        match op {
            "installCamoufox"
                if s.browser.is_none() && s.network.is_none() && data == json!({}) =>
            {
                let progress = Arc::new(AtomicU8::new(0));
                self.installation = Some(progress.clone());
                self.run("installing", move |_, cancel| {
                    browser::install_camoufox(&cancel, &progress)
                })
            }
            "parse" => proxy::parse(
                data["raw"].as_str().unwrap_or(""),
                data["protocol"].as_str().unwrap_or("auto"),
            ),
            "test" | "useLocalNetwork" => {
                if s.browser.is_some() {
                    return Err(busy());
                }
                s.network = None;
                browser::require_installed()?;
                if op == "useLocalNetwork" && data == json!({}) {
                    s.network = Some(Network::Local);
                    self.state = json!({"status":"network_ok","mode":"local"});
                    return Ok(self.state.clone());
                }
                if op != "test" || data["mode"] != "proxy" {
                    return Err(issue("INVALID_REQUEST", "请选择本机环境或代理环境。"));
                }
                let node: Node = serde_json::from_value(data["config"].clone())
                    .map_err(|_| issue("INVALID_PROXY", "请核对节点信息。"))?;
                proxy::validate(&node)?;
                self.run("testing", move |s, c| {
                    let (state, selected) = probe(&node, c)?;
                    s.network = Some(Network::Proxy(selected));
                    Ok(state)
                })
            }
            "login" if s.network.is_some() && s.browser.is_none() => {
                let token = browser::validate_token(data["token"].as_str().unwrap_or(""))?;
                self.run("verifying", move |s, c| s.start(token, c))
            }
            "recheck"
                if matches!(
                    self.state["status"].as_str(),
                    Some("awaiting_account" | "awaiting_verification")
                ) =>
            {
                self.run("checking_account", |s, c| s.login(None, c))
            }
            "focus" => s.browser.as_mut().ok_or_else(closed)?.focus(),
            "legacy" | "previous" | "matchingCards" | "fill" | "revealCard" => {
                if !matches!(
                    self.state["status"].as_str(),
                    Some(
                        "authenticated" | "checkout_attention" | "checkout_open" | "checkout_ready"
                    )
                ) || !s.browser.as_mut().is_some_and(Browser::alive)
                {
                    return Err(closed());
                }
                let a = s.account.as_ref().ok_or_else(changed)?;
                let email = a["email"].as_str().ok_or_else(changed)?;
                if matches!(op, "legacy" | "previous" | "matchingCards") {
                    return cards::list(op, email);
                }
                if !matches!(
                    self.state["status"].as_str(),
                    Some("authenticated" | "checkout_attention")
                ) {
                    return Err(busy());
                }
                if op == "revealCard" {
                    // Validate the live session locally. A reveal must not
                    // navigate, post card data, or put a number into poll().
                    if !data["email"]
                        .as_str()
                        .is_some_and(|e| e.eq_ignore_ascii_case(email))
                    {
                        return Err(changed());
                    }
                    return match data.get("legacy") {
                        Some(shown) => cards::legacy_number(shown, email),
                        None => Ok(json!(true)),
                    };
                }
                let plan = data["plan"]
                    .as_str()
                    .filter(|id| {
                        matches!(*id, "plus" | "go" | "100" | "200" | "500") && a["plan"] != *id
                    })
                    .ok_or_else(|| issue("INVALID_PLAN", "请选择可开通的套餐。"))?
                    .to_owned();
                let mut profile = None;
                let details = if data["manual"] == true {
                    None
                } else {
                    let mut input = data["card"].clone();
                    if let Some(id) = data["legacyId"].as_str() {
                        cards::restore(&mut input, id)?
                    }
                    let (card, form) = cards::normalize(&input)?;
                    if data["remember"] == true {
                        profile = Some(card)
                    }
                    Some(form)
                };
                let mut reply =
                    self.run("preparing_checkout", move |s, _| s.prepare(plan, details))?;
                // Only this response goes to Flow's pending buffer. Poll never
                // contains a card, and Flow strips it before replying to WebKit.
                if let Some(card) = profile {
                    reply["profile"] = json!(card)
                }
                Ok(reply)
            }
            _ => Err(issue("INVALID_REQUEST", "请先核对当前环境和账号。")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classification_does_not_forward_secrets_or_grant_missing_identities() {
        let result=login_status(json!({"kind":"authenticated","account":{"email":"lin@example.test","plan":"pro200","name":"hidden","accessToken":"secret"}})).unwrap();
        assert_eq!(
            result["account"],
            json!({"email":"lin@example.test","plan":"200"})
        );
        for state in [
            json!({"kind":"authenticated","account":{"plan":"plus"}}),
            json!({"kind":"invalid","reason":"no-user"}),
            json!({"kind":"account-pending"}),
        ] {
            let result = login_status(state).unwrap();
            assert_eq!(result["status"], "awaiting_account");
            assert!(result.get("account").is_none());
        }
        assert_eq!(
            login_status(json!({"kind":"attention"})).unwrap()["status"],
            "awaiting_verification"
        );
        assert_eq!(
            login_status(json!({"kind":"invalid","reason":"unauthorized"})).unwrap_err()["code"],
            "SESSION_INVALID"
        );
    }
    #[test]
    fn cancellation_discards_late_success() {
        let mut service = Service::default();
        service
            .run("testing", |s, flag| {
                while !flag.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(1))
                }
                s.network = Some(Network::Local);
                Ok(json!({"status":"network_ok","mode":"proxy"}))
            })
            .unwrap();
        assert!(service.ask("login", json!({"token":"ignored"})).is_err());
        service.ask("resetNetwork", json!({})).unwrap();
        assert_eq!(
            service.poll().unwrap(),
            json!({"status":"idle","tested":false})
        );
        assert!(service.ask("login", json!({"token":"ignored"})).is_err());
    }
    #[test]
    #[ignore = "requires the pinned Camoufox macOS arm64 build"]
    fn offline_camoufox_local_mode_never_receives_node_data() {
        let mut service = Service::default();
        assert!(service
            .ask("useLocalNetwork", json!({"config":{}}))
            .is_err());
        assert_eq!(
            service.ask("useLocalNetwork", json!({})).unwrap()["mode"],
            "local"
        );
        assert!(service.session.bridge.is_none());
        assert!(service
            .ask("fill", json!({"plan":"plus","manual":true}))
            .is_err());
        assert!(service.ask("legacy", json!({})).is_err());
        assert!(service
            .ask("revealCard", json!({"email":"lin@example.test"}))
            .is_err());
        assert!(service
            .ask("login", json!({"token":"invalid token"}))
            .is_err());
        assert!(service.task.is_none());
    }
    #[test]
    #[ignore = "requires the pinned Camoufox macOS arm64 build"]
    fn offline_camoufox_account_change_stops_before_checkout() {
        let mut service = Service::default();
        service.ask("useLocalNetwork", json!({})).unwrap();
        let mut b = Browser::launch(None, 1280, 800, true, service.cancel.clone()).unwrap();
        b.mock(
            "https://chatgpt.com/",
            200,
            "text/html",
            "<main>Mock</main>",
        );
        let endpoint = "https://chatgpt.com/api/auth/session";
        b.mock(
            endpoint,
            200,
            "application/json",
            r#"{"user":{"email":"lin@example.test"},"accessToken":"fixture"}"#,
        );
        service.session.browser = Some(b);
        service.state = service
            .session
            .login(Some("fixture".into()), service.cancel.clone())
            .unwrap();
        assert_eq!(service.state["status"], "authenticated");
        assert!(service
            .ask("revealCard", json!({"email":"other@example.test"}))
            .is_err());
        assert_eq!(
            service
                .ask("revealCard", json!({"email":"lin@example.test"}))
                .unwrap(),
            true
        );
        assert_eq!(service.poll().unwrap()["status"], "authenticated");
        service.session.browser.as_mut().unwrap().mock(
            endpoint,
            200,
            "application/json",
            r#"{"user":{"email":"other@example.test"},"accessToken":"fixture"}"#,
        );
        let res = service
            .ask("fill", json!({"plan":"plus","manual":true}))
            .unwrap();
        assert_eq!(res["status"], "preparing_checkout");
        let until = Instant::now() + Duration::from_secs(15);
        loop {
            let state = service.poll().unwrap();
            if state["status"] != "preparing_checkout" {
                assert_eq!(state["status"], "account_changed");
                assert!(!state.to_string().contains('@'));
                break;
            }
            assert!(Instant::now() < until);
            thread::sleep(Duration::from_millis(20));
        }
        assert!(service.session.browser.is_none() && service.session.account.is_none());
        assert!(service.ask("legacy", json!({})).is_err());
    }
}
