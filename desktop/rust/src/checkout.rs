//! All checkout decisions and state live here. The browser evaluates short DOM
//! operations in an isolated world. No code accepts terms or submits a form.
use crate::{
    browser::{Browser, Frame, Page},
    flow::{issue, Reply},
};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use url::Url;

macro_rules! pattern {
    ($pattern:literal) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).unwrap());
        &*RE
    }};
}

mod dom;
mod field;
mod form;
mod pricing;

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, Value>;
const WAIT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(125);
const SHOP: &str = "https://chatgpt.com";
const HOSTED: [&str; 2] = ["https://pay.openai.com", "https://checkout.stripe.com"];
const TIERS: [&str; 3] = ["100", "200", "500"];

fn attention(message: &str) -> Value {
    issue("CHECKOUT_ATTENTION", message)
}
fn changed() -> Value {
    attention("结账页面已变化，请在官网核对后继续。")
}
fn conflicting() -> Value {
    attention("官网显示的套餐与你选择的不一致，请在官网核对。")
}
fn parse(s: &str) -> Option<Url> {
    Url::parse(s)
        .ok()
        .filter(|u| u.scheme() == "https" && u.username().is_empty() && u.password().is_none())
}
fn origin(u: &Url) -> &str {
    &u[..url::Position::BeforePath]
}
fn trusted_url(s: &str) -> bool {
    parse(s).is_some_and(|u| {
        let o = origin(&u);
        matches!(
            o,
            SHOP | "https://js.stripe.com" | "https://cdn.platform.openai.com"
        ) || HOSTED.contains(&o)
    })
}
fn allowed_frame(frame: &Frame, top: &str) -> bool {
    trusted_url(&frame.url)
        && frame.ancestors.iter().all(|s| trusted_url(s))
        && frame.ancestors.last().unwrap_or(&frame.url) == top
}
fn transient(error: &Value) -> bool {
    *error == changed() || error["code"] == "VERIFICATION_FAILED"
}
fn check_challenge(browser: &mut Browser, page: &Page) -> Result<()> {
    match browser.challenge(page) {
        Ok(true) => {
            let _ = browser.bring(page);
            Err(issue(
                "VERIFICATION_REQUIRED",
                "请在独立浏览器中完成网站验证，然后返回这里继续。",
            ))
        }
        Ok(false) => Ok(()),
        Err(e) if transient(&e) => Ok(()),
        Err(e) => Err(e),
    }
}
fn pricing_url(u: &Url) -> bool {
    origin(u) == SHOP
        && (pattern!(r"(?i)^/(?:[a-z]{2}(?:-[a-z0-9]{2,8})*/)?pricing/?$").is_match(u.path())
            || u.path() == "/" && matches!(u.fragment(), None | Some("" | "pricing")))
}
fn entry_url(u: &Url) -> bool {
    // Only a new checkout URL can be followed. Exclude terminal operations
    // even when parameters contain an encoded or hyphenated action name.
    let valid = origin(u) == SHOP
        && (u.path() == "/checkout" || u.path().starts_with("/checkout/"))
        || HOSTED.contains(&origin(u)) && u.path().starts_with("/c/pay/");
    let terminal = pattern!(
        r"(?i)(?:^|[^a-z0-9])(?:confirm|submit|charge|manage|cancel|payment-method|update|unsubscribe)(?:[^a-z0-9]|$)"
    );
    valid
        && !terminal.is_match(&percent_decode_str(u.path()).decode_utf8_lossy())
        && !u.query_pairs().any(|(k, v)| {
            matches!(k.to_ascii_lowercase().as_str(), "action" | "intent") && terminal.is_match(&v)
        })
}
fn plan_id(s: &str) -> String {
    let value = s.trim().to_ascii_lowercase();
    let value = pattern!(r"^chatgpt[ _-]+").replace(&value, "");
    let value = pattern!(r"^pro[ _-]*([0-9]+)$").replace(&value, "$1");
    match value.as_ref() {
        "free" | "go" | "plus" | "pro" | "business" | "enterprise" | "edu" | "100" | "200"
        | "500" => value.into_owned(),
        _ => "unknown".into(),
    }
}
fn matches_plan(id: &str, plan: &str) -> bool {
    id == plan || id == "pro" && TIERS.contains(&plan)
}
fn explicit_plan(u: &Url, plan: &str) -> Result<bool> {
    let mut hints = Vec::new();
    for (key, value) in u.query_pairs() {
        if matches!(
            key.to_ascii_lowercase().as_str(),
            "plan" | "plan_id" | "plan_type" | "plan_name" | "pro_tier" | "tier"
        ) {
            hints.push(plan_id(&value));
        }
    }
    if let Some(slug) = u.path().trim_end_matches('/').strip_prefix("/checkout/") {
        let id = plan_id(&percent_decode_str(slug).decode_utf8_lossy());
        // A checkout session ID may be opaque. Only known slugs convey a plan.
        if id != "unknown" {
            hints.push(id);
        }
    }
    if hints.iter().any(|id| !matches_plan(id, plan)) {
        return Err(conflicting());
    }
    Ok(hints.iter().any(|id| id == plan))
}

fn page_by_id(browser: &mut Browser, id: &str) -> Result<Page> {
    browser
        .pages()?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(changed)
}
fn inspect(browser: &mut Browser, page: &Page) -> Result<Vec<Frame>> {
    let frames = browser.frames_matching(page, trusted_url)?;
    if frames
        .first()
        .is_none_or(|f| f.url != page.url || !f.ancestors.is_empty())
    {
        return Err(changed());
    }
    let mut verified = Vec::with_capacity(frames.len());
    for frame in frames {
        // A checkout includes unrelated sandboxed helpers alongside the
        // actual payment widget. Exclude them before probing controls or
        // sending field values. Never continue without the exact top page.
        if !allowed_frame(&frame, &page.url) || !dom::in_scope(browser, &frame)? {
            if frame.ancestors.is_empty() {
                return Err(changed());
            }
            continue;
        }
        verified.push(frame);
    }
    Ok(verified)
}

// A pre-existing checkout tab can belong to another order or merchant.
// Only resume the page reached from our own pricing action in this session.
fn open(browser: &mut Browser, plan: &str) -> Result<Page> {
    let tabs = browser.pages()?;
    if let Some((id, url, selected)) = browser.checkout.as_ref() {
        if let Some(page) = tabs
            .iter()
            .find(|p| &p.id == id && &p.url == url && selected == plan)
        {
            check_challenge(browser, page)?;
            return Ok(page.clone());
        }
    }
    browser.checkout = None;
    let source = tabs
        .into_iter()
        .find(|p| parse(&p.url).is_some_and(|u| origin(&u) == SHOP))
        .ok_or_else(|| attention("请先在原窗口完成登录。"))?;
    let page = pricing::choose(browser, source, plan)?;
    // Remember this exact destination before pausing for human verification.
    browser.checkout = Some((page.id.clone(), page.url.clone(), plan.into()));
    check_challenge(browser, &page)?;
    Ok(page)
}

pub fn prepare(browser: &mut Browser, plan: &str, card: Option<&Value>, email: &str) -> Reply {
    if !matches!(plan, "go" | "plus") && !TIERS.contains(&plan) {
        return Err(issue("INVALID_CHECKOUT", "请选择个人付费套餐。"));
    }
    if !email.contains('@') {
        return Err(issue("NOT_VERIFIED", "请先核对本人账号。"));
    }
    let mut page = open(browser, plan)?;
    browser.bring(&page)?;
    // Both paths must land on the new-card editor, including a reused tab.
    form::choose_payment(browser, &mut page, plan)?;
    if let Some(data) = card {
        form::fill(browser, &mut page, plan, data, email)?;
    } else {
        form::check_product(browser, &page, plan)?;
    }
    if page_by_id(browser, &page.id)?.url != page.url {
        return Err(changed());
    }
    browser.bring(&page)?;
    Ok(json!({"status":"checkout_open","checkoutPlan":plan}))
}
