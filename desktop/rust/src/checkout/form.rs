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
fn other_method(c: &Control) -> bool {
    let other = pattern!(
        r"(?i)(?:^|[^a-z])(?:saved|ending(?: in)?|last four|apple[ _-]?pay|google[ _-]?pay|g[ _-]?pay|paypal|link|gcash|wallet)(?:[^a-z]|$)|已保存|已储存|已儲存|已存卡|已绑定|已綁定|尾号|尾號|(?:[•●*·x]\s*){3,}"
    );
    [&c.label, &c.text, &c.tag]
        .iter()
        .any(|s| other.is_match(s))
}

// Match only a payment-method switch. A generic "card" ID is not enough
// to activate an update, wallet or final payment button.
pub(super) fn new_card(c: &Control) -> bool {
    if other_method(c) || confirmation(c) || !c.href.is_empty() {
        return false;
    }
    let action = pattern!(
        r"(?i)\b(?:update|edit|cancel|save|remove|delete|pay|confirm|subscribe|submit)\b|更新|编辑|編輯|取消|保存|删除|移除|确认|确认支付|立即支付|订阅|提交"
    );
    if [&c.label, &c.text, &c.tag]
        .iter()
        .any(|v| action.is_match(v))
    {
        return false;
    }
    let card = pattern!(
        r"(?i)^(?:(?:(?:New|(?:Add|Use)(?: a)?(?: new| different)?)\s+)?(?:Card|Bank card|Credit card|Debit card|Credit or debit card|Debit or credit card|Credit/debit card)(?:\s+payment)?|(?:使用|添加|新增|加入)?(?:一张|一張)?(?:新|其他|其它)?(?:的)?(?:银行卡|銀行卡|信用卡|借记卡|借記卡|簽帳金融卡|信用卡或借记卡|借记卡或信用卡|信用卡/借记卡|借记卡/信用卡|卡)(?:付款|支付)?)(?:\s+(?:Visa|Mastercard|Amex|American Express|Discover|JCB|UnionPay|银联)(?:[\s,/]+(?:Visa|Mastercard|Amex|American Express|Discover|JCB|UnionPay|银联|\+\d+))*)*$"
    );
    let tagged = c.tag.split_whitespace().any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "card"
                | "card-tab"
                | "card-tab-button"
                | "new-card"
                | "new_card"
                | "new-card-tab"
                | "payment-method-card"
        )
    });
    // Keep the processor's stable identifier path for icon-only switches
    // and localized accessible labels, alongside the exact name matcher.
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
    Ready(Frame, usize),
    Reveal(Box<(Frame, Control)>),
    Manual,
    Loading,
}

fn payment_probe(
    browser: &mut Browser,
    page: &Page,
    plan: &str,
    switched: bool,
) -> Result<Payment> {
    let frames = inspect(browser, page)?;
    let mut target = None;
    let mut card_selected = false;
    let mut other_selected = false;
    let mut blocked = false;
    for frame in &frames {
        let snapshot = dom::snapshot(browser, frame, false)?;
        verify_headings(&snapshot, plan)?;
        for c in snapshot.controls {
            other_selected |= c.selected && other_method(&c);
            if !new_card(&c) {
                continue;
            }
            other_selected |= c.competing;
            if !c.safe {
                blocked = true;
            } else if c.selected {
                card_selected = true;
            } else if c.enabled {
                if target.is_some() {
                    return Err(attention(
                        "发现多个银行卡付款入口，请在官网选择要填写的新卡表单。",
                    ));
                }
                target = Some((frame, c));
            } else {
                blocked = true;
            }
        }
    }
    // A visible number field may belong to the previous payment option.
    // Prefer the switch first, then wait for the selection and editor.
    if !card_selected {
        if let Some((frame, c)) = target {
            if !switched || c.reports_selection || other_selected {
                return Ok(Payment::Reveal(Box::new((frame.clone(), c))));
            }
        } else if blocked || other_selected {
            return Ok(Payment::Manual);
        }
    }
    if !other_selected {
        if let Some((frame, index)) = Number.find(browser, &frames)? {
            return Ok(Payment::Ready(frame, index));
        }
    }
    Ok(Payment::Loading)
}

pub(super) fn choose_payment(browser: &mut Browser, page: &mut Page, plan: &str) -> Result<()> {
    let start = Instant::now();
    let end = start + WAIT;
    let mut last_click = None;
    let mut clicks = 0;
    let mut ready = None;
    while Instant::now() < end {
        before_input(browser, page, plan)?;
        check_challenge(browser, page)?;
        let previous = ready.take();
        match payment_probe(browser, page, plan, clicks > 0) {
            // Wait for the same editable field in the same document twice.
            Ok(Payment::Ready(frame, index)) => {
                let current = (frame, index);
                if previous.as_ref() == Some(&current) {
                    return Ok(());
                }
                ready = Some(current);
            }
            Err(e) if transient(&e) => (),
            Err(e) => return Err(e),
            // A parent document can precede a payment iframe. Only re-read
            // during this grace period. Never click a disabled or unsafe control.
            Ok(Payment::Manual) if start.elapsed() >= Duration::from_secs(2) => {
                return Err(attention("请在官网选择「银行卡」并打开新卡表单。"));
            }
            Ok(Payment::Reveal(target))
                if last_click
                    .is_none_or(|t: Instant| t.elapsed() >= Duration::from_millis(1500)) =>
            {
                if clicks >= 2 {
                    return Err(attention(
                        "官网未切换到新银行卡表单，请在浏览器中选择「银行卡」。",
                    ));
                }
                let (frame, control) = *target;
                match dom::activate(browser, &frame, &control, dom::Action::RevealForm) {
                    Ok(()) => {
                        clicks += 1;
                        last_click = Some(Instant::now());
                    }
                    Err(e) if transient(&e) => (),
                    Err(e) => return Err(e),
                }
            }
            Ok(_) => (),
        }
        sleep(POLL);
    }
    Err(attention(
        "未能打开可填写的新银行卡表单，请在官网核对付款方式。",
    ))
}

// Once typing starts, never switch methods or follow a replacement page.
// A checkout that reverts to a saved method needs the user's attention.
fn check_card_method(browser: &mut Browser, page: &Page, plan: &str) -> Result<()> {
    check_challenge(browser, page)?;
    if matches!(
        payment_probe(browser, page, plan, true)?,
        Payment::Ready(..)
    ) {
        Ok(())
    } else {
        Err(attention(
            "付款方式已变化，已停止预填。请在官网核对新银行卡表单。",
        ))
    }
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

    check_card_method(browser, page, plan)?;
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
    let expiry_field = wait_for(browser, page, &[Expiry, Month], false)?;
    check_card_method(browser, page, plan)?;
    if expiry_field == Expiry {
        write(browser, Expiry, expiry, false)?;
    } else {
        write(browser, Month, month, false)?;
        write(browser, Year, &format!("20{year}"), false)?;
    }
    check_card_method(browser, page, plan)?;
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
        check_card_method(browser, page, plan)?;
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
