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

#[test]
fn new_card_switch_never_matches_a_wallet_or_saved_card_action() {
    let control = |name: &str| {
        serde_json::from_value(json!({"index":0,"label":name,"text":name,
            "tag":"card","heading":[],"href":"","selected":false,"enabled":true,
            "switch":true,"expanded":null,"safe":true,"inForm":true,"button":true,
            "choice":true,"reportsSelection":true}))
        .unwrap()
    };
    for label in [
        "银行卡",
        "使用新的银行卡",
        "添加新卡",
        "Use a different card",
        "Credit or debit card",
        "Add a new card",
    ] {
        assert!(form::new_card(&control(label)), "{label}");
    }
    for label in [
        "已保存",
        "使用已保存的银行卡",
        "银行卡 •••• 9876",
        "更新",
        "取消",
        "Update card",
        "Save card",
        "Pay",
        "Apple Pay",
        "Google Pay",
        "Card ending in 9876",
        "Confirm payment",
    ] {
        assert!(!form::new_card(&control(label)), "{label}");
    }
}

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
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_manual_checkout_all_plans_and_reuse() {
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
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_card_input_stays_bound_when_clearing_moves_focus() {
    let mut b = fixture();
    let page = b.pages().unwrap().remove(0);
    let frame = b.frames(&page).unwrap().remove(0);
    b.evaluate(
        &frame,
        r#"(()=>{
          document.body.innerHTML='<input autocomplete="cc-number" value="1"><input id="other">';
          const number=document.querySelector('input');
          number.oninput=()=>{ if (!number.value) document.querySelector('#other').focus(); };
          return true;
        })()"#,
    )
    .unwrap();
    let fill = |browser: &mut Browser| {
        field::Field::Number
            .apply(
                browser,
                &page,
                field::Input {
                    value: "4242424242424242",
                    country: "US",
                    optional: false,
                    verify: false,
                },
                Instant::now() + WAIT,
            )
            .unwrap()
    };
    assert!(fill(&mut b));
    let values = "Array.from(document.querySelectorAll('input'),el=>el.value)";
    assert_eq!(
        b.evaluate(&frame, values).unwrap(),
        json!(["4242424242424242", ""])
    );
    // Disable editing in the same isolated world used by the field probe.
    b.evaluate(&frame, "(()=>{document.querySelector('input').value='';document.execCommand=()=>false;return true})()").unwrap();
    assert!(fill(&mut b));
    assert_eq!(
        b.evaluate(&frame, values).unwrap(),
        json!(["4242424242424242", ""])
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_billing_and_card_readback_without_submission() {
    billing_readback(fixture());
}

// Saved card editor and wallet buttons can appear before Stripe mounts
// the new card panel. Nothing here can contact a payment processor.
const PAYMENT_TABS: &str = r#"<!doctype html><body data-clicks="0">
  <button type="button" onclick="document.body.dataset.wrong='wallet'">Apple Pay</button>
  <button type="button" onclick="document.body.dataset.wrong='wallet'">Google Pay</button>
  <div role="tablist">
    <button type="button" id="saved-tab" role="tab" aria-selected="true"
      onclick="document.body.dataset.wrong='saved'">已保存</button>
    <div class="p-Tab" role="tab" aria-selected="false" id="card-tab">
      <button type="button" data-testid="card" aria-label="New card"><span>银行卡</span></button>
    </div>
  </div>
  <form id="saved-panel" onsubmit="event.preventDefault();document.body.dataset.wrong='submit'"
    oninput="document.body.dataset.wrong='edit'">
    <input autocomplete="cc-number" value="•••• •••• •••• 9876" readonly>
    <input autocomplete="cc-exp" aria-invalid="true" value="01 / 20">
    <input autocomplete="cc-csc" readonly value="•••">
    <button data-testid="card">更新</button>
    <button type="button" onclick="document.body.dataset.wrong='cancel'">取消</button>
  </form>
  <section id="new-panel" hidden>
    <input autocomplete="cc-number">
    <input autocomplete="cc-exp">
    <input autocomplete="cc-csc">
  </section>
  <script>
  const tab=document.getElementById('card-tab');
  tab.querySelector('button').onclick=()=>{
    document.body.dataset.clicks++;
    document.getElementById('saved-tab').setAttribute('aria-selected','false');
    tab.setAttribute('aria-selected','true');
    setTimeout(()=>{
      document.getElementById('saved-panel').hidden=true;
      document.getElementById('new-panel').hidden=false;
    },180);
  };
  </script>"#;

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_new_card_tab_for_manual_then_prefill() {
    let mut b = fixture();
    b.mock("https://js.stripe.com/card", 200, "text/html", PAYMENT_TABS);
    for prefill in [false, false, true] {
        let data = sample();
        prepare(&mut b, "plus", prefill.then_some(&data), EMAIL).unwrap();
        let page = b.pages().unwrap().remove(0);
        let card = b
            .frames(&page)
            .unwrap()
            .into_iter()
            .find(|f| f.url == "https://js.stripe.com/card")
            .unwrap();
        assert_eq!(
            b.evaluate(
                &card,
                r#"[document.body.dataset.clicks,!!document.body.dataset.wrong,
            document.getElementById('card-tab').getAttribute('aria-selected'),
            document.getElementById('new-panel').hidden,
            Array.from(document.querySelectorAll('#new-panel input'), el=>!!el.value),
            document.querySelector('#saved-panel [aria-invalid]').value]"#
            )
            .unwrap(),
            json!([
                "1",
                false,
                "true",
                false,
                [prefill, prefill, prefill],
                "01 / 20"
            ])
        );
    }
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_new_card_tab_beats_an_editable_wallet_field() {
    let mut b = fixture();
    // Even if the previous payment option still exposes an eligible input,
    // no part of the card should enter it. The new panel mounts later.
    let wallet = PAYMENT_TABS
        .replace("已保存", "Google Pay")
        .replace("saved-tab", "wallet-tab")
        .replace("saved-panel", "wallet-panel")
        .replace("value=\"•••• •••• •••• 9876\" readonly", "value=\"\"")
        .replace("New card", "Use a different card")
        .replace("银行卡", "使用新的银行卡");
    b.mock("https://js.stripe.com/card", 200, "text/html", &wallet);
    prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap();
    let page = b.pages().unwrap().remove(0);
    let frame = b
        .frames(&page)
        .unwrap()
        .into_iter()
        .find(|f| f.url == "https://js.stripe.com/card")
        .unwrap();
    assert_eq!(
        b.evaluate(
            &frame,
            r#"[document.body.dataset.clicks,!!document.body.dataset.wrong,
        document.querySelector('#wallet-panel input').value === '',
        document.querySelector('#new-panel input').value.length>0]"#
        )
        .unwrap(),
        json!(["1", false, true, true])
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_new_card_tab_must_change_before_prefill() {
    let mut b = fixture();
    let stuck = r#"<!doctype html><h1>ChatGPT Plus</h1><body data-wrong="0">
        <form oninput="document.body.dataset.wrong='edited'" onsubmit="event.preventDefault();document.body.dataset.wrong='submitted'">
        <button type="button" class="p-Tab p-Tab--selected" data-testid="saved-tab">已保存</button>
        <button type="button" role="tab" aria-selected="false" onclick="document.body.dataset.tried='yes'">银行卡</button>
        <input autocomplete="cc-number">
        <button type="button" data-testid="card" onclick="document.body.dataset.wrong='update'">更新</button>
        <button type="submit">Subscribe</button></form>"#;
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        stuck,
    );
    let error = prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap_err();
    assert_eq!(error["code"], "CHECKOUT_ATTENTION");
    let page = b.pages().unwrap().remove(0);
    let frame = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(
            &frame,
            r#"[document.body.dataset.tried,document.body.dataset.wrong,
        document.querySelector('input').value === '']"#
        )
        .unwrap(),
        json!(["yes", "0", true])
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_new_card_tab_inline_checkout_with_wallet_and_mask() {
    let mut b = fixture();
    let pricing = PRICING.replace("location='/checkout/session?plan=plus'",
        "document.querySelector('dialog,[role=dialog]').remove();document.querySelector('main').hidden=false");
    let inline = r#"<main hidden>
        <button type="button" role="tab" aria-selected="true" id="other">Apple Pay</button>
        <button type="button" role="tab" aria-selected="false" onclick="
          document.getElementById('other').setAttribute('aria-selected','false');
          this.setAttribute('aria-selected','true');
          document.getElementById('fresh').hidden=false">新银行卡</button>
        <input name="number" value="**** **** **** 1234">
        <input name="number" id="fresh" hidden>
        <button type="submit" onclick="document.body.dataset.wrong='yes'">Subscribe</button>
    </main>"#;
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        &format!("{pricing}{inline}"),
    );
    prepare(&mut b, "plus", None, EMAIL).unwrap();
    let page = b.pages().unwrap().remove(0);
    let frame = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(
            &frame,
            r#"[document.querySelector('input').value==='**** **** **** 1234',
        document.getElementById('fresh').hidden, !!document.body.dataset.wrong]"#
        )
        .unwrap(),
        json!([true, false, false])
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_new_card_tab_stops_if_the_method_reverts_during_fill() {
    let mut b = fixture();
    let unstable = r#"<!doctype html><body>
      <button type="button" role="tab" id="previous" aria-selected="false">已保存</button>
      <button type="button" role="tab" id="card-tab" aria-selected="true"
        onclick="document.body.dataset.wrong='clicked'">银行卡</button>
      <input autocomplete="cc-number" onchange="
        document.getElementById('card-tab').setAttribute('aria-selected','false');
        document.getElementById('previous').setAttribute('aria-selected','true')">
      <input autocomplete="cc-exp" value="01/20" oninput="document.body.dataset.wrong='edited'">
      <input autocomplete="cc-csc" oninput="document.body.dataset.wrong='edited'">
      <button type="button" onclick="document.body.dataset.wrong='updated'">更新</button>"#;
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        unstable,
    );
    let error = prepare(&mut b, "plus", Some(&sample()), EMAIL).unwrap_err();
    assert_eq!(error["code"], "CHECKOUT_ATTENTION");
    let page = b.pages().unwrap().remove(0);
    let frame = b.frames(&page).unwrap().remove(0);
    assert_eq!(
        b.evaluate(
            &frame,
            r#"[document.getElementById('previous').getAttribute('aria-selected'),
        !!document.body.dataset.wrong,document.querySelector('[autocomplete=cc-exp]').value,
        !!document.querySelector('[autocomplete=cc-csc]').value]"#
        )
        .unwrap(),
        json!(["true", false, "01/20", false])
    );
}

fn billing_readback(mut b: Browser) {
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
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_wrong_product_blocks_pre_fill() {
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
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_hosted_handoff_and_saved_card_preserved() {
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
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_does_not_follow_a_second_form_after_input() {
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

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_react_controlled_stripe_accordion_and_partial_address_expand() {
    let mut b = fixture();
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        r#"<!doctype html><div role="dialog">
          <div><h3><span>Free</span></h3><button disabled>Your current plan</button></div>
          <div data-testid="chatgpt-plus-pricing-modal-column-wrapper">
            <h3><span>Plus</span><span>Popular</span></h3>
            <button type="button" onclick="location='/checkout/session?plan=plus'">Subscribe to Plus</button>
          </div>
        </div>
        <script>history.replaceState(null,'','/');</script>"#,
    );
    b.mock(
        "https://js.stripe.com/payment",
        200,
        "text/html",
        r#"<!doctype html><form>
          <label class="accordion">
            <input type="radio" name="pm" value="card" style="opacity:0;position:absolute;width:1px;height:1px"
              onchange="document.getElementById('panel').hidden=false;this.checked=true">
            <span role="button" data-testid="card-tab">Card <span>Visa Mastercard</span></span>
          </label>
          <div id="panel" hidden>
            <input id="num" name="number" autocomplete="cc-number" value="">
            <input id="exp" name="expiry" autocomplete="cc-exp" placeholder="MM / YY" value="">
            <input id="cvc" name="cvc" autocomplete="cc-csc" value="">
          </div>
          <script>
            for (const id of ['num','exp','cvc']) {
              const el = document.getElementById(id);
              let state = '';
              el.addEventListener('input', e => {
                if (e instanceof InputEvent) {
                  const raw = el.value.replace(/\D/g, '');
                  state = id === 'num' ? raw.replace(/(.{4})/g, '$1 ').trim()
                    : id === 'exp' && raw.length >= 4 ? raw.slice(0,2) + ' / ' + raw.slice(2,4) : raw;
                }
                el.value = state;
              });
              el.addEventListener('blur', () => { el.value = state; });
            }
          </script>
        </form>"#,
    );
    b.mock(
        "https://js.stripe.com/address",
        200,
        "text/html",
        r#"<!doctype html><form>
          <input id="billingAddress-nameInput" name="name" autocomplete="billing name" value="">
          <select id="billingAddress-countryInput" name="country" autocomplete="billing country">
            <option value="PH">Philippines</option>
            <option value="US">United States</option>
          </select>
          <input id="line1" name="addressLine1" autocomplete="billing address-line1" value="">
          <button type="button" onclick="document.getElementById('rest').hidden=false;this.hidden=true">Enter address manually</button>
          <div id="rest" hidden>
            <input id="line2" name="addressLine2" autocomplete="billing address-line2" value="">
            <input id="city" name="locality" autocomplete="billing address-level2" value="">
            <select id="state" name="administrativeArea" autocomplete="billing address-level1"><option value="">Select</option></select>
            <input id="zip" name="postalCode" autocomplete="billing postal-code" value="">
          </div>
          <script>
            function controlled(el, onState) {
              const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, 'value');
              let state = desc.get.call(el), tracker = state;
              Object.defineProperty(el, 'value', {
                get() { return desc.get.call(this); },
                set(v) { tracker = String(v); desc.set.call(this, v); }
              });
              const sync = () => {
                const cur = desc.get.call(el);
                if (cur !== tracker) { tracker = cur; state = cur; if (onState) onState(state); }
                desc.set.call(el, state);
              };
              el.addEventListener('input', sync);
              el.addEventListener('change', sync);
              el.addEventListener('blur', () => desc.set.call(el, state));
            }
            const st = document.getElementById('state');
            controlled(document.getElementById('billingAddress-countryInput'), c => {
              st.innerHTML = c === 'US' ? '<option value="">State</option><option value="WA">Washington</option>' : '<option value="">Province</option>';
            });
            for (const id of ['billingAddress-nameInput','line1','line2','city','zip']) controlled(document.getElementById(id));
          </script>
        </form>"#,
    );
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        r#"<!doctype html><h1>ChatGPT Plus</h1>
          <form onsubmit="event.preventDefault();document.body.dataset.submitted='yes'">
            <label><input type="checkbox" id="consent">Agree<span role="button">Card</span></label>
            <iframe id="payment"></iframe>
            <script>setTimeout(() => {
              document.getElementById('payment').src='https://js.stripe.com/payment#wait=false';
            }, 180)</script>
            <iframe src="https://js.stripe.com/address#wait=false"></iframe>
            <button type="submit">Subscribe</button>
          </form>"#,
    );
    let data = sample();
    let result = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap();
    assert_eq!(
        result,
        json!({"status":"checkout_open","checkoutPlan":"plus"})
    );
    let page = b.pages().unwrap().remove(0);
    let frames = b.frames(&page).unwrap();
    let main = &frames[0];
    let payment = frames
        .iter()
        .find(|f| f.url.starts_with("https://js.stripe.com/payment"))
        .unwrap();
    let address = frames
        .iter()
        .find(|f| f.url.starts_with("https://js.stripe.com/address"))
        .unwrap();
    assert_eq!(
        b.evaluate(
            payment,
            "Array.from(document.querySelectorAll('#panel input'),e=>e.value)"
        )
        .unwrap(),
        json!(["4242 4242 4242 4242", "03 / 32", "123"])
    );
    assert_eq!(
        b.evaluate(
            address,
            "Array.from(document.querySelectorAll('input,select'),e=>e.value)"
        )
        .unwrap(),
        json!([
            "Fixture Example",
            "US",
            "12 Example Road",
            "Unit 2",
            "Seattle",
            "WA",
            "98101"
        ])
    );
    assert_eq!(
        b.evaluate(
            main,
            "document.querySelector('#consent').checked || !!document.body.dataset.submitted"
        )
        .unwrap(),
        false
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_same_url_pricing_retry_and_native_input_fallback() {
    let mut b = fixture();
    // First attempt sits on #pricing with no matching plan yet, leaving the tab on /?cta_tab=personal#pricing.
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        "<div role='dialog'><h3>Free</h3></div>",
    );
    let page = b.pages().unwrap().remove(0);
    b.navigate(&page, "https://chatgpt.com/?cta_tab=personal#pricing")
        .unwrap();
    // Now update the mock and verify choose() reloads the same #pricing document instead of no-oping,
    // and that native text input fills every field even if document.execCommand is disabled.
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        PRICING,
    );
    b.mock(
        "https://js.stripe.com/card",
        200,
        "text/html",
        &format!("{CARD}<script>document.execCommand=()=>false;</script>"),
    );
    b.mock(
        "https://chatgpt.com/checkout/session?plan=plus",
        200,
        "text/html",
        &format!("{CHECKOUT}<script>document.execCommand=()=>false;</script>"),
    );
    let data = sample();
    let result = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap();
    assert_eq!(
        result,
        json!({"status":"checkout_open","checkoutPlan":"plus"})
    );
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_only_resumes_the_checkout_opened_by_our_pricing_action() {
    let mut b = fixture();
    let source = b.pages().unwrap().remove(0);
    let unrelated = "https://checkout.stripe.com/c/pay/unrelated";
    b.mock(unrelated, 200, "text/html", HOSTED_CHECKOUT);
    let other = b.new_page().unwrap();
    b.navigate(&other, unrelated).unwrap();
    let target = "https://chatgpt.com/checkout/session?plan=plus";
    b.mock(
        target,
        200,
        "text/html",
        "<div id='challenge-running'>Verify</div>",
    );
    let err = prepare(&mut b, "plus", None, EMAIL).unwrap_err();
    assert_eq!(err["code"], "VERIFICATION_REQUIRED");
    assert_eq!(
        b.checkout,
        Some((source.id.clone(), target.into(), "plus".into()))
    );
    // Clearing the challenge in place must resume this document without
    // reloading the mock challenge or switching to the other checkout.
    let frame = b.frames(&source).unwrap().remove(0);
    b.evaluate(
        &frame,
        "document.body.innerHTML='<h1>ChatGPT Plus</h1><input autocomplete=cc-number>'",
    )
    .unwrap();
    prepare(&mut b, "plus", None, EMAIL).unwrap();
    assert_eq!(b.evaluate(&frame, "location.href").unwrap(), target);
    assert_eq!(page_by_id(&mut b, &other.id).unwrap().url, unrelated);
}

#[test]
#[ignore = "requires the pinned Camoufox macOS arm64 build"]
fn offline_camoufox_challenge_pauses_and_resumes_without_reloading_verified_modal() {
    let mut b = fixture();
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        200,
        "text/html",
        r#"<!doctype html><title>Just a moment...</title><div id="challenge-running">Verify</div>"#,
    );
    let data = sample();
    let err = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap_err();
    assert_eq!(err["code"], "VERIFICATION_REQUIRED");

    // Simulate user completing verification in-place in Camoufox; poison network mock to 500
    // to prove the subsequent retry reuses the already-verified modal WITHOUT reloading!
    let page = b.pages().unwrap().remove(0);
    let main = b.frames(&page).unwrap().remove(0);
    b.evaluate(
        &main,
        &format!(
            "(() => {{ document.title = 'ChatGPT'; document.body.innerHTML = {}; window.__kept = true; }})()",
            json!(PRICING)
        ),
    )
    .unwrap();
    // Re-bind inline radio script since innerHTML assignment doesn't execute <script> tags.
    b.mock(
        "https://chatgpt.com/?cta_tab=personal",
        500,
        "text/html",
        "must not reload verified pricing modal",
    );
    let result = prepare(&mut b, "plus", Some(&data), EMAIL).unwrap();
    assert_eq!(
        result,
        json!({"status":"checkout_open","checkoutPlan":"plus"})
    );
}
