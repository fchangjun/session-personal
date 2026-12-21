//! Restrict navigation to one unambiguous pricing action. A label copied
//! from a confirmation or an account-management action is never a candidate.
use super::{dom::Control, *};
use std::{collections::HashSet, thread::sleep};

pub(super) fn product(label: &str) -> Option<String> {
    let captures = pattern!(r"(?i)^(?:ChatGPT\s*)?(Free(?: plan)?|免费版?|Plus|Go|Pro|Business|Enterprise|Edu|100|200|500)(?:\s*(?:US\$|USD|\$)?\s*(\d+)(?:\.00)?(?:\s*USD)?(?:\s*/\s*(?:mo(?:nth)?|月))?)?\s*(?:推荐|热门|当前热门|最受欢迎|Recommended|(?:Most\s+)?Popular)?$").captures(label.trim())?;
    let id = captures[1].to_ascii_lowercase();
    Some(if id == "pro" {
        captures.get(2).map_or(id, |tier| tier.as_str().to_string())
    } else if id.starts_with("免费") || id == "free plan" {
        "free".to_string()
    } else {
        id
    })
}
fn current(c: &Control) -> bool {
    pattern!(r"(?i)^(?:Your current plan|Current plan|(?:您|你)(?:当前的|的当前)(?:套餐|方案)|当前(?:套餐|方案)|Manage (?:your )?(?:subscription|plan)|管理(?:我的|当前)?(?:订阅|套餐|方案))$").is_match(&c.label)
}
fn tier(c: &Control) -> Option<&str> {
    if !c.switch
        || !c.safe
        || !c.enabled
        || !c.href.is_empty()
        || !c
            .heading
            .iter()
            .any(|h| product(h).as_deref() == Some("pro"))
    {
        return None;
    }
    pattern!(r"(?i)^(?:Pro\s*)?(?:US\$|USD|\$)?\s*(100|200|500)(?:\.00)?(?:\s*USD)?(?:\s*/\s*(?:mo(?:nth)?|月))?$")
        .captures(&c.label)?.get(1).map(|t|t.as_str())
}

fn candidate(control: &Control, plan: &str, active_tier: Option<&str>) -> Result<bool> {
    if !control.enabled
        || !control.safe
        || control.switch
        || control.expanded.is_some()
        || (!control.button && control.href.is_empty())
    {
        return Ok(false);
    }
    let forbidden = pattern!(
        r"(?i)\b(?:manage|cancel|confirm|submit|payment|pay|charge|unsubscribe|place order|current plan)\b|^subscribe(?:\s+now)?$|管理|取消|确认|提交|付款|支付|下单|当前套餐|完成订购|^(?:立即)?订阅$"
    );
    if forbidden.is_match(&control.label)
        || forbidden.is_match(&control.text)
        || control.heading.iter().any(|s| forbidden.is_match(s))
    {
        return Ok(false);
    }
    let action = pattern!(
        r"(?i)^(?:(?:Get|Try|Choose|Select|Upgrade to|Subscribe to|Get started with)\s+(?:the\s+)?|(?:立即)?(?:升级(?:至|到|为)?|获取|选择|试用|订阅|开通|开始使用)\s*)((?:ChatGPT\s*)?(?:Go|Plus|Pro(?:\s*(?:US\$|USD|\$)?\s*(?:100|200|500)(?:\.00)?(?:\s*USD)?)?))(?:\s*(?:plan|版本|套餐|方案))?$"
    );
    let generic = pattern!(
        r"(?i)^(?:立即体验|开始使用|升级|升级套餐|选择套餐|选择方案|Get started|Try now|Choose plan|Select plan|Upgrade|Upgrade plan)$"
    );
    let mut labels: Vec<_> = control.heading.iter().filter_map(|h| product(h)).collect();
    let mut recognized = generic.is_match(&control.label);
    for name in [&control.label, &control.text] {
        if let Some(captures) = action.captures(name) {
            recognized |= name == &control.label;
            if let Some(id) = product(&captures[1]) {
                labels.push(id);
            }
        }
    }
    let named = labels.iter().any(|id| id == plan);
    let in_pro = TIERS.contains(&plan) && labels.iter().any(|id| id == "pro");
    let href = parse(&control.href).filter(entry_url);
    let link_matches = match href.as_ref().map(|u| explicit_plan(u, plan)) {
        Some(Ok(exact)) => exact,
        Some(Err(e)) if named => return Err(e),
        Some(Err(_)) => return Ok(false),
        None if !control.href.is_empty() => return Ok(false),
        None => false,
    };
    // A "Continue" label has no unique meaning. Only navigate its actual URL
    // when that URL identifies the selected plan and the control is not part
    // of a form. Never invoke an unknown click handler.
    if !recognized && (!link_matches || control.in_form) {
        return Ok(false);
    }
    if !(named || link_matches || in_pro && active_tier == Some(plan)) {
        return Ok(false);
    }
    if labels.iter().any(|id| !matches_plan(id, plan)) {
        if !named && !link_matches {
            return Ok(false);
        }
        return Err(conflicting());
    }
    Ok(true)
}

#[derive(Clone, Default)]
struct Selection {
    expanded: bool,
    tier_menu: bool,
    inspected: HashSet<String>,
    pending: Option<String>,
}
enum Step<'a> {
    Wait,
    Show(&'a Control),
    Enter(&'a Control),
}

impl Selection {
    fn next<'a>(&mut self, controls: &'a [Control], plan: &str) -> Result<Step<'a>> {
        let mut free = false;
        for marker in controls.iter().filter(|c| current(c)) {
            let ids: Vec<_> = marker.heading.iter().filter_map(|h| product(h)).collect();
            if ids.is_empty()
                || ids.iter().any(|id| id != "free")
                || pattern!(r"(?i)manage|管理").is_match(&marker.label)
            {
                return Err(attention(
                    "当前账号已有订阅或无法确认当前套餐，请在官网核对套餐变更。",
                ));
            }
            free = true;
        }
        if !self.expanded {
            let all: Vec<_> = controls
                .iter()
                .filter(|c| {
                    c.safe
                        && c.enabled
                        && c.href.is_empty()
                        && pattern!(
                            r"(?i)^(?:View all plans|See all plans|查看所有套餐|查看全部套餐)$"
                        )
                        .is_match(&c.label)
                })
                .collect();
            if let [one] = all[..] {
                self.expanded = true;
                return Ok(Step::Show(one));
            }
        }

        let tiers: Vec<_> = controls
            .iter()
            .filter_map(|c| tier(c).map(|id| (id, c)))
            .collect();
        if tiers.iter().filter(|(_, c)| c.selected).count() > 1
            || TIERS
                .iter()
                .any(|t| tiers.iter().filter(|(id, _)| id == t).count() > 1)
        {
            return Err(attention("官方 Pro 档位不唯一，请在浏览器中核对。"));
        }
        let active = tiers.iter().find(|(_, c)| c.selected).map(|(id, _)| *id);
        if self.pending.as_deref().is_some_and(|id| Some(id) != active) {
            return Ok(Step::Wait);
        }
        self.pending = None;
        if let Some(id) = active {
            self.inspected.insert(id.to_string());
        }
        // When no Free marker is shown, selecting each visible pricing radio
        // can reveal an existing subscription. Never click a purchase CTA here.
        let check = tiers
            .iter()
            .find(|(id, _)| !free && !self.inspected.contains(*id))
            .or_else(|| {
                tiers
                    .iter()
                    .find(|(id, _)| *id == plan && active != Some(plan))
            });
        if let Some((id, c)) = check {
            self.pending = Some(id.to_string());
            return Ok(Step::Show(c));
        }
        let mut found = None;
        for c in controls {
            if candidate(c, plan, active)? && found.replace(c).is_some() {
                return Err(attention("官网出现多个套餐入口，请在浏览器中核对。"));
            }
        }
        if let Some(c) = found {
            return Ok(Step::Enter(c));
        }
        if TIERS.contains(&plan) && !self.tier_menu {
            let menu: Vec<_> = controls.iter().filter(|c| c.safe && c.enabled && c.href.is_empty() &&
                c.heading.iter().any(|h| product(h).as_deref()==Some("pro")) &&
                pattern!(r"(?i)^(?:(?:View|See|Choose|Select) (?:all |a )?(?:Pro )?(?:tiers?|options)|(?:查看|展开|选择)(?:全部|所有)?\s*(?:Pro\s*)?(?:档位|档次|版本))$").is_match(&c.label)).collect();
            if let [one] = menu[..] {
                self.tier_menu = true;
                return Ok(Step::Show(one));
            }
        }
        Ok(Step::Wait)
    }
}

fn modal_ready(browser: &mut Browser, page: &Page, plan: &str) -> bool {
    let Some(u) = parse(&page.url).filter(pricing_url) else {
        return false;
    };
    let Some(main) = inspect(browser, page)
        .ok()
        .and_then(|frames| frames.into_iter().next())
    else {
        return false;
    };
    let Ok(s) = dom::snapshot(browser, &main, true) else {
        return false;
    };
    let expand_btn = pattern!(r"(?i)^(?:View all plans|See all plans|查看所有套餐|查看全部套餐)$");
    let has_plan_content = s.headings.iter().any(|h| product(h).is_some())
        || s.controls.iter().any(|c| {
            expand_btn.is_match(&c.label) || c.heading.iter().any(|h| product(h).is_some())
        });
    let on_pricing_surface = s.dialogs == 1 || u.path() != "/" || u.fragment() == Some("pricing");
    let pro_ok = !TIERS.contains(&plan)
        || page.url.contains("highlight_plan=pro")
        || s.controls.iter().any(|c| expand_btn.is_match(&c.label))
        || s.headings
            .iter()
            .any(|h| product(h).as_deref() == Some("pro"))
        || s.controls.iter().any(|c| {
            c.heading
                .iter()
                .any(|h| product(h).as_deref() == Some("pro"))
        });
    !s.card && on_pricing_surface && has_plan_content && pro_ok
}

pub(super) fn choose(browser: &mut Browser, source: Page, plan: &str) -> Result<Page> {
    check_challenge(browser, &source)?;
    let path = if TIERS.contains(&plan) {
        "https://chatgpt.com/?cta_tab=personal&highlight_plan=pro#pricing"
    } else {
        "https://chatgpt.com/?cta_tab=personal#pricing"
    };
    let mut reloaded_same_path = false;
    if !modal_ready(browser, &source, plan) && source.url != path {
        browser.navigate(&source, path)?;
    }
    let start = Instant::now();
    let deadline = start + WAIT;
    let mut selection = Selection::default();
    while Instant::now() < deadline {
        let page = page_by_id(browser, &source.id)?;
        check_challenge(browser, &page)?;
        if !parse(&page.url).is_some_and(|u| pricing_url(&u)) {
            return Err(changed());
        }
        let frames = match inspect(browser, &page) {
            Ok(frames) => frames,
            Err(e) if transient(&e) => {
                sleep(POLL);
                continue;
            }
            Err(e) => return Err(e),
        };
        let Some(main) = frames.first() else {
            sleep(POLL);
            continue;
        };
        let snapshot = match dom::snapshot(browser, main, true) {
            Ok(snapshot) => snapshot,
            Err(e) if transient(&e) => {
                sleep(POLL);
                continue;
            }
            Err(e) => return Err(e),
        };
        if snapshot.dialogs > 1 || snapshot.card {
            return Err(changed());
        }
        let previous = selection.clone();
        match selection.next(&snapshot.controls, plan)? {
            Step::Wait
                if !reloaded_same_path
                    && page.url == path
                    && start.elapsed() >= Duration::from_millis(1500) =>
            {
                reloaded_same_path = true;
                browser.reload(&page)?;
            }
            Step::Wait => {}
            Step::Show(c) => match dom::activate(browser, main, c, dom::Action::Pricing) {
                Ok(()) => {}
                Err(e) if transient(&e) => selection = previous,
                Err(e) => return Err(e),
            },
            Step::Enter(c) => {
                let existing: HashSet<_> = browser.pages()?.into_iter().map(|p| p.id).collect();
                if c.href.is_empty() {
                    match dom::activate(browser, main, c, dom::Action::Pricing) {
                        Ok(()) => {}
                        Err(e) if transient(&e) => {
                            selection = previous;
                            sleep(POLL);
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                } else if let Err(e) = browser.navigate(&page, &c.href) {
                    if e["code"] == "VERIFICATION_REQUIRED" {
                        // A response header can pause navigation before wait_for_checkout.
                        // Only the exact link approved by candidate() may be resumed.
                        browser.checkout = Some((page.id.clone(), c.href.clone(), plan.into()));
                    }
                    return Err(e);
                }
                return wait_for_checkout(browser, &source.id, plan, existing);
            }
        }
        sleep(POLL);
    }
    Err(attention(
        "官网未显示可确认的套餐入口，请在浏览器中核对可用套餐和档位。",
    ))
}

fn wait_for_checkout(
    browser: &mut Browser,
    source: &str,
    plan: &str,
    existing: HashSet<String>,
) -> Result<Page> {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        sleep(POLL);
        for page in browser.pages()? {
            if page.id != source
                && (existing.contains(&page.id) || page.opener.as_deref() != Some(source))
            {
                continue;
            }
            if page.url == "about:blank" {
                continue;
            }
            let url = parse(&page.url);
            if let Some(u) = url.as_ref().filter(|u| entry_url(u)) {
                explicit_plan(u, plan)?;
                // open() records the linked tab before checking for a challenge.
                return Ok(page);
            }
            if let Err(e) = check_challenge(browser, &page) {
                // A background target can still report pricing while its main
                // frame already shows the checkout challenge. Wait for the
                // target to catch up before pausing on that exact tab.
                if e["code"] == "VERIFICATION_REQUIRED"
                    && matches!(inspect(browser, &page), Err(err) if transient(&err))
                {
                    continue;
                }
                return Err(e);
            }
            let u = url.ok_or_else(changed)?;
            explicit_plan(&u, plan)?;
            if !pricing_url(&u) {
                return Err(changed());
            }
            // The page target can still report pricing while the renderer
            // commits checkout. Retry only this read-only probe on navigation.
            match inline_form(browser, &page) {
                Ok(true) => return Ok(page),
                Ok(false) => (),
                Err(e) if e == changed() || e["code"] == "VERIFICATION_FAILED" => continue,
                Err(e) => return Err(e),
            }
        }
    }
    Err(attention("结账页面尚未就绪，请在浏览器中完成验证后重试。"))
}

fn inline_form(browser: &mut Browser, page: &Page) -> Result<bool> {
    let mut card = false;
    let mut confirmations = 0;
    for frame in inspect(browser, page)? {
        let s = dom::snapshot(browser, &frame, false)?;
        if s.headings.iter().any(|h| product(h).is_some()) {
            return Ok(false);
        }
        // A wallet or the saved-card panel can hide every number input at
        // this point. A method switch in this same checkout also identifies it.
        card |= s.card
            || s.controls.iter().any(|c| {
                c.safe && (c.choice || c.switch || c.reports_selection) && form::new_card(c)
            });
        confirmations += s.controls.iter().filter(|c| form::confirmation(c)).count();
    }
    Ok(card && confirmations == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(label: &str, heading: &str, href: &str) -> Control {
        serde_json::from_value(json!({"index":0, "label":label, "text":label,
        "tag":"", "heading":[heading], "href":href, "selected":false,
        "enabled":true, "switch":false, "expanded":null, "safe":true,
        "inForm":false, "button":true, "choice":false}))
        .unwrap()
    }
    #[test]
    fn no_ambiguous_or_terminal_pricing_actions() {
        for name in [
            "Confirm and subscribe",
            "Pay",
            "Subscribe",
            "管理订阅",
            "确认付款",
            "Continue",
        ] {
            assert!(!candidate(&control(name, "Plus", ""), "plus", None).unwrap());
        }
        for url in [
            "https://untrusted.example.test/checkout/plus",
            "https://chatgpt.com/checkout/charge?plan=plus",
        ] {
            assert!(!candidate(&control("Get Plus", "Plus", url), "plus", None).unwrap());
        }
        assert!(candidate(&control("Get Plus", "Go", ""), "plus", None).is_err());
        assert!(candidate(
            &control("Continue", "Plus", "https://chatgpt.com/checkout/plus"),
            "plus",
            None
        )
        .unwrap());
        let controls = [
            control("Try now", "Plus", ""),
            control("Get Plus", "Plus", ""),
        ];
        assert!(Selection::default().next(&controls, "plus").is_err());
        let current = [
            control("Your current plan", "Go", ""),
            control("Get Plus", "Plus", ""),
        ];
        assert!(Selection::default().next(&current, "plus").is_err());
    }
    #[test]
    fn generic_pro_requires_an_explicit_tier() {
        let get = control("Upgrade to Pro", "Pro", "");
        assert!(!candidate(&get, "200", None).unwrap());
        assert!(!candidate(&get, "200", Some("100")).unwrap());
        assert!(candidate(&get, "200", Some("200")).unwrap());
        assert!(candidate(&control("Subscribe to Pro", "Pro", ""), "200", Some("200")).unwrap());
        assert!(candidate(
            &control("Subscribe to Plus", "Plus Popular", ""),
            "plus",
            None
        )
        .unwrap());
        assert!(candidate(&control("Upgrade", "Plus 热门", ""), "plus", None).unwrap());
    }
}
