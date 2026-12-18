use super::*;
use std::sync::{atomic::AtomicBool, Arc};

#[test]
fn strict_destination_and_plan_hints() {
    for blocked in [
        "http://chatgpt.com/checkout/plus",
        "https://chatgpt.com.evil.test/checkout/plus",
        "https://chatgpt.com@pay.openai.com/c/pay/123",
        "https://checkout.stripe.com/checkout/plus",
        "https://chatgpt.com/checkout/session?intent=confirm",
        "https://chatgpt.com/checkout/%63harge",
        "https://pay.openai.com/c/pay/cancel",
    ] {
        assert!(!parse(blocked).is_some_and(|u| entry_url(&u)));
    }
    for url in [
        "https://chatgpt.com/checkout/plus",
        "https://checkout.stripe.com/c/pay/123?plan_type=ChatGPT_Plus",
        "https://pay.openai.com/c/pay/123?plan_name=plus",
    ] {
        let target = parse(url).unwrap();
        assert!(entry_url(&target));
        assert!(explicit_plan(&target, "plus").unwrap());
        assert!(explicit_plan(&target, "go").is_err());
    }
    let mixed = parse("https://chatgpt.com/checkout/?plan=pro&pro_tier=200").unwrap();
    assert!(explicit_plan(&mixed, "200").unwrap());
    assert!(explicit_plan(&mixed, "100").is_err());
    assert_eq!(
        pricing::product("ChatGPT Plus推荐").as_deref(),
        Some("plus")
    );
    assert_eq!(
        pricing::product("ChatGPT Pro $200 / mo").as_deref(),
        Some("200")
    );
}

const PRICING: &str = r#"<!doctype html><div role="dialog">
  <div><h2>免费版</h2><button disabled>你的当前套餐</button></div>
  <button type="button" onclick="document.querySelector('article').hidden=false;this.hidden=true">View all plans</button>
  <article hidden>
    <div><h2>Go</h2><button type="button" onclick="location='/checkout/session?plan=go'">Get Go</button></div>
    <div data-testid="plus-pricing-modal-column-wrapper"><h2>Plus<span>推荐</span></h2>
      <button type="button" onclick="location='/checkout/session?plan=plus'">升级至 Plus</button></div>
    <div><h2>Pro</h2>
      <button role="radio" aria-checked="false">100</button>
      <button role="radio" aria-checked="false">200</button>
      <button role="radio" aria-checked="false">500</button>
      <button type="button" onclick="location='/checkout/session?plan='+document.querySelector('[aria-checked=true]').innerText">Get Pro</button>
    </div>
  </article>
  <script>for(const b of document.querySelectorAll('[role=radio]'))b.onclick=()=>{
    for(const c of document.querySelectorAll('[role=radio]'))c.setAttribute('aria-checked',String(c===b));
  };</script>
</div>"#;
const CHECKOUT: &str = r#"<!doctype html><h1>ChatGPT Plus</h1><form onsubmit="event.preventDefault();document.body.dataset.submitted='yes'">
  <input name="email" type="email"><input type="checkbox" id="terms">
  <iframe src="https://js.stripe.com/card"></iframe>
  <iframe src="https://untrusted.example.test/card"></iframe>
  <div id="address" hidden>
    <select autocomplete="billing country"><option value="United States">United States</option></select>
    <input id="billingAddress-nameInput">
    <input autocomplete="shipping name">
    <textarea autocomplete="billing street-address"></textarea>
    <input id="city" autocomplete="billing address-level2">
    <select autocomplete="billing address-level1"><option></option><option>Washington</option></select>
    <input autocomplete="billing postal-code" onchange="city.value='';setTimeout(()=>document.querySelector('#final').disabled=false,150)">
  </div>
  <button type="button" onclick="address.hidden=false;this.hidden=true">手动填写地址</button>
  <button disabled id="final" type="submit">Confirm and subscribe</button>
</form>"#;
const CARD: &str = r#"<!doctype html><form>
    <label><input type="radio" onchange="document.querySelector('section').hidden=false">Credit or debit card</label>
    <section hidden>
      <input autocomplete="cc-number">
      <select autocomplete="cc-exp-month"><option></option><option value="3">Mar</option></select>
      <input autocomplete="cc-exp-year" maxlength="2">
      <input autocomplete="cc-csc">
    </section>
</form>"#;
const EMAIL: &str = "fixture@example.test";
fn sample() -> Value {
    json!({"cardNumber":"4242424242424242","cvc":"123","expiry":"03/32","billing":{
        "name":"Fixture Example","country":"US","line1":"12 Example Road","line2":"Unit 2",
        "city":"Seattle","region":"WA","postalCode":"98101"}})
}
fn fixture() -> Browser {
    let mut b = Browser::launch(None, 1280, 800, true, Arc::new(AtomicBool::new(false))).unwrap();
    b.mock(
        "https://chatgpt.com/",
        200,
        "text/html",
        "<main>Home</main>",
    );
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        PRICING,
    );
    b.mock(
        "https://chatgpt.com/?cta_tab=personal&highlight_plan=pro",
        200,
        "text/html",
        PRICING,
    );
    b.mock("https://js.stripe.com/card", 200, "text/html", CARD);
    b.mock(
        "https://untrusted.example.test/card",
        200,
        "text/html",
        "<input autocomplete='cc-number'>",
    );
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        CHECKOUT,
    );
    let page = b.pages().unwrap().remove(0);
    b.navigate(&page, "https://chatgpt.com/").unwrap();
    b
}

#[test]
fn offline_chrome_manual_checkout_all_plans_and_reuse() {
    if !crate::browser::installed() {
        return;
    }
    let mut b = fixture();
    for plan in ["go", "100", "200", "500", "plus"] {
        let url = format!("https://chatgpt.com/checkout/session?plan={plan}");
        b.mock(&url, 200, "text/html", "<input autocomplete='cc-number'>");
        assert_eq!(
            prepare(&mut b, plan, None, EMAIL).unwrap()["status"],
            "checkout_open"
        );
        let p = b.pages().unwrap().remove(0);
        assert_eq!(p.url, url);
        let frame = b.frames(&p).unwrap().remove(0);
        assert_eq!(
            b.evaluate(&frame, "document.querySelector('input').value")
                .unwrap(),
            ""
        );
        prepare(&mut b, plan, None, EMAIL).unwrap();
        assert_eq!(b.evaluate(&frame, "location.href").unwrap(), url);
    }
    assert_eq!(b.pages().unwrap().len(), 1);
}

#[test]
fn offline_chrome_billing_and_card_readback_without_submission() {
    if !crate::browser::installed() {
        return;
    }
    let mut b = fixture();
    let data = sample();
    let result = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap();
    assert_eq!(
        result,
        json!({"status":"checkout_open","checkoutPlan":"plus"})
    );
    let page = b.pages().unwrap().remove(0);
    let frames = b.frames(&page).unwrap();
    let main = &frames[0];
    let card = frames
        .iter()
        .find(|f| f.url == "https://js.stripe.com/card")
        .unwrap();
    let decoy = frames
        .iter()
        .find(|f| f.url == "https://untrusted.example.test/card")
        .unwrap();
    assert_eq!(
        b.evaluate(decoy, "document.querySelector('input').value")
            .unwrap(),
        ""
    );
    assert_eq!(
        b.evaluate(
            card,
            "Array.from(document.querySelectorAll('section input,section select'),e=>e.value)"
        )
        .unwrap(),
        json!(["4242424242424242", "3", "32", "123"])
    );
    assert_eq!(b.evaluate(main,r#"[document.querySelector('[name=email]').value,document.querySelector('textarea').value,
        document.querySelector('#city').value,document.querySelector('[autocomplete="shipping name"]').value,
        !!document.body.dataset.submitted,document.querySelector('#terms').checked]"#).unwrap(),
        json!([EMAIL,"12 Example Road\nUnit 2","Seattle","",false,false]));
    b.evaluate(main, "document.querySelector('#terms').required=true")
        .unwrap();
    let err = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap_err();
    assert_eq!(err["code"], "CHECKOUT_ATTENTION");
    assert_eq!(
        b.evaluate(
            main,
            "document.querySelector('#terms').checked || !!document.body.dataset.submitted"
        )
        .unwrap(),
        false
    );
    prepare(&mut b, "plus", None, EMAIL).unwrap();
}

#[test]
fn offline_chrome_wrong_product_blocks_pre_fill() {
    if !crate::browser::installed() {
        return;
    }
    let mut b = fixture();
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        "<h2>ChatGPT Go</h2><input autocomplete='cc-number'>",
    );
    let error = prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap_err();
    assert_eq!(error, conflicting());
    let page = b.pages().unwrap().remove(0);
    let main = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(&main, "document.querySelector('input').value")
            .unwrap(),
        ""
    );
}

const HOSTED_CHECKOUT: &str = r#"<!doctype html><h1>ChatGPT Plus</h1>
<form onsubmit="event.preventDefault();document.body.dataset.submitted='yes'">
  <button type="button" role="tab" aria-selected="true" id="saved-tab">已保存</button>
  <input autocomplete="cc-number" disabled value="saved">
  <button type="button" role="tab" aria-selected="false"
    onclick="this.setAttribute('aria-selected','true');document.querySelector('#saved-tab').setAttribute('aria-selected','false');document.querySelector('section').hidden=false">银行卡</button>
  <section hidden>
    <input name="cardNumber" autocomplete="cc-number">
    <input autocomplete="cc-exp" placeholder="MM/YYYY">
    <input autocomplete="cc-csc">
  </section>
  <select id="billingAddress-countryInput"><option value="US">USA</option></select>
  <input name="billingName"><input name="addressLine1"><input name="addressLine2">
  <input name="locality">
  <select name="administrativeArea"><option value="WA">Washington</option></select>
  <input name="postalCode">
  <button type="submit">Subscribe</button>
</form>"#;

#[test]
fn offline_chrome_hosted_handoff_and_saved_card_preserved() {
    if !crate::browser::installed() {
        return;
    }
    let mut b = fixture();
    let hosted = "https://checkout.stripe.com/c/pay/mock?plan=plus";
    b.mock(hosted, 200, "text/html", HOSTED_CHECKOUT);
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        &format!("<script>setTimeout(()=>location.assign('{hosted}'),380)</script>"),
    );
    prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap();
    let page = b.pages().unwrap().remove(0);
    assert_eq!(page.url, hosted);
    let frame = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(
            &frame,
            r#"[document.querySelector('input:disabled').value,
        ...Array.from(document.querySelectorAll('section input'), el=>el.value),
        !!document.body.dataset.submitted]"#
        )
        .unwrap(),
        json!(["saved", "4242424242424242", "03/2032", "123", false])
    );
}

#[test]
fn offline_chrome_does_not_follow_a_second_form_after_input() {
    if !crate::browser::installed() {
        return;
    }
    let mut b = fixture();
    let hosted = "https://pay.openai.com/c/pay/replaced";
    b.mock(hosted, 200, "text/html", HOSTED_CHECKOUT);
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        &format!(r#"<input autocomplete="cc-number" oninput="location.assign('{hosted}')">"#),
    );
    prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap_err();
    let deadline = Instant::now() + Duration::from_secs(5);
    let page = loop {
        let page = b.pages().unwrap().remove(0);
        if page.url == hosted {
            break page;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(POLL);
    };
    let frame = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(
            &frame,
            "Array.from(document.querySelectorAll('section input'),el=>el.value)"
        )
        .unwrap(),
        json!(["", "", ""])
    );
}
