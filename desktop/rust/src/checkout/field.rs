use super::*;
use std::thread::sleep;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Field {
    Number,
    Cardholder,
    Expiry,
    Month,
    Year,
    Cvc,
    Country,
    Name,
    Email,
    Street,
    Line1,
    Line2,
    City,
    Region,
    Postal,
}
use Field::*;

impl Field {
    // Preserve the priority of the processor's billing selectors. At each
    // priority there must be exactly one candidate across all trusted frames.
    fn spec(self) -> (&'static str, &'static [&'static str]) {
        match self {
            Number => ("卡号", &["input[autocomplete~='cc-number']", "input[name='cardNumber'], input[name='cardnumber'], input[name='number']", "input[data-elements-stable-field-name='cardNumber']"]),
            Cardholder => ("持卡人姓名", &["input[autocomplete~='cc-name']"]),
            Expiry => ("有效期", &["input[autocomplete~='cc-exp']", "input[name='cardExpiry'],input[name='exp-date'],input[name='expiry']", "input[data-elements-stable-field-name='cardExpiry']"]),
            Month => ("有效月份", &["input[autocomplete~='cc-exp-month'],select[autocomplete~='cc-exp-month']"]),
            Year => ("有效年份", &["input[autocomplete~='cc-exp-year'],select[autocomplete~='cc-exp-year']"]),
            Cvc => ("安全码", &["input[autocomplete~='cc-csc']", "input[name='cardCvc'],input[name='cvc']", "input[data-elements-stable-field-name='cardCvc']"]),
            Country => ("国家或地区", &["select#billingAddress-countryInput,select[name='billingAddressCountry']", "select[name='country'][autocomplete~='billing']", "select[autocomplete~='country'],select[name='country']"]),
            Name => ("持卡人姓名", &["input#billingAddress-nameInput,input[name='billingName']", "input[autocomplete~='billing'][autocomplete~='name']", "input[autocomplete~='name'],input[name='name']", "input[autocomplete~='cc-name']"]),
            Email => ("账单邮箱", &["input[type='email'][name='email']", "input[autocomplete~='email']"]),
            Street => ("街道地址",&["textarea[autocomplete~='street-address']"]),
            Line1 => ("街道地址", &["input[name='billingAddressLine1'], input[name='addressLine1'], input[name='line1']", "input[autocomplete~='address-line1'], input[autocomplete~='street-address']"]),
            Line2 => ("地址补充", &["input[name='billingAddressLine2'], input[name='addressLine2'], input[name='line2']", "input[autocomplete~='address-line2']"]),
            City => ("城市", &["input[name='billingAddressCity'],input[name='locality'],input[name='city']", "input[autocomplete~='address-level2']"]),
            Region => ("州或省", &["select[name='billingAddressState'], select[name='administrativeArea'], select[name='state'], select[name='region']", "select[autocomplete~='address-level1']", "input[autocomplete~='address-level1'], input[name='administrativeArea'], input[name='state'], input[name='region']"]),
            Postal => ("邮政编码", &["input[name='billingPostalCode'],input[name='billingAddressPostalCode'],input[name='postalCode'],input[name='postal'],input[name='zip']", "input[data-elements-stable-field-name='postalCode']", "input[autocomplete~='postal-code']"]),
        }
    }
    fn aliases(self, value: &str, country: &str) -> Vec<String> {
        let mut aliases = vec![value.to_owned()];
        match self {
            Month => aliases.push(value.trim_start_matches('0').into()),
            Year => aliases.push(value.trim_start_matches("20").into()),
            Country if value == "US" => {
                aliases.extend(["United States".into(), "United States of America".into()])
            }
            Region if !value.is_empty() => {
                aliases.push(format!("{country}-{value}"));
                if country == "US" {
                    if let Some(full) = STATES.split('|').find_map(|pair| {
                        let (code, name) = pair.split_once(' ')?;
                        code.eq_ignore_ascii_case(value).then_some(name)
                    }) {
                        aliases.push(full.into());
                    }
                }
            }
            _ => {}
        }
        aliases
    }
    pub(super) fn find(
        self,
        browser: &mut Browser,
        frames: &[Frame],
    ) -> Result<Option<(Frame, usize)>> {
        let (name, selectors) = self.spec();
        let mut best = usize::MAX;
        let mut candidate = None;
        let mut ambiguous = false;
        for frame in frames {
            let reply = dom::run(
                browser,
                frame,
                FIELDS,
                json!({"selectors":selectors,
                "number":self == Number, "cardField":self.card_field()}),
            )?;
            let Some(index) = reply["index"].as_u64().map(|v| v as usize) else {
                continue;
            };
            if index > best {
                continue;
            }
            ambiguous = index == best || reply["count"] != 1;
            best = index;
            candidate = Some((frame.clone(), index));
        }
        if ambiguous {
            return Err(attention(&format!(
                "发现多个{name}输入框，请在官方页面核对。"
            )));
        }
        Ok(candidate)
    }

    fn card_field(self) -> bool {
        matches!(self, Number | Expiry | Month | Year | Cvc | Cardholder)
    }

    fn native_fill(
        self,
        browser: &mut Browser,
        frame: &Frame,
        mut args: Value,
        raw: &str,
        hint: Option<&str>,
    ) -> Result<Value> {
        let formatted;
        let text = match hint {
            Some("yy") if raw.len() >= 2 => &raw[raw.len() - 2..],
            Some("yyyy") => {
                let (m, y) = raw.split_once('/').unwrap_or((raw, ""));
                formatted = format!("{m}/20{y}");
                &formatted
            }
            _ => raw,
        };
        args["mode"] = json!("focus");
        if dom::run(browser, frame, FIELDS, args.clone())?.as_str() != Some("focused") {
            return Ok(json!("retry"));
        }
        browser.replace_focused_text(frame, text)?;
        args["mode"] = json!("finish");
        dom::run(browser, frame, FIELDS, args)
    }

    pub(super) fn apply(
        self,
        browser: &mut Browser,
        page: &Page,
        input: Input<'_>,
        deadline: Instant,
    ) -> Result<bool> {
        let (name, selectors) = self.spec();
        let mut retries = 0;
        let mut ambiguous = None;
        loop {
            if page_by_id(browser, &page.id)?.url != page.url {
                return Err(changed());
            }
            let frames = match inspect(browser, page) {
                Ok(frames) => frames,
                Err(e) if transient(&e) && Instant::now() < deadline => {
                    sleep(POLL);
                    continue;
                }
                Err(e) => return Err(e),
            };
            match self.find(browser, &frames) {
                Ok(Some((frame, index))) => {
                    // The input is sent only to the selected, trusted frame,
                    // after checking the merchant document and all ancestors.
                    let args = json!({"selectors":selectors,"index":index,"value":input.value,
                        "aliases":self.aliases(input.value,input.country),
                        "country":self==Country, "year":self==Year, "expiry":self==Expiry,
                        "digits":matches!(self,Number|Expiry|Cvc), "verify":input.verify,
                        "number":self==Number, "cardField":self.card_field()});
                    let mut result = match dom::run(browser, &frame, FIELDS, args.clone()) {
                        Ok(v) => v,
                        Err(e) if transient(&e) && retries < 3 => {
                            retries += 1;
                            json!("retry")
                        }
                        Err(e) => return Err(e),
                    };
                    if let Some(hint) = result
                        .as_str()
                        .and_then(|s| s.strip_prefix("native:"))
                        .filter(|_| !input.verify)
                    {
                        result = match self.native_fill(
                            browser,
                            &frame,
                            args,
                            input.value,
                            (!hint.is_empty()).then_some(hint),
                        ) {
                            Ok(v) => v,
                            Err(e) if transient(&e) && retries < 3 => {
                                retries += 1;
                                json!("retry")
                            }
                            Err(e) => return Err(e),
                        };
                    }
                    match result.as_str() {
                        Some("ok") => return Ok(true),
                        Some("retry") if retries < 3 => retries += 1,
                        Some("choice") => {
                            return Err(attention(&format!(
                                "官方表单没有唯一匹配的{name}选项，请核对填写内容。"
                            )))
                        }
                        _ => {
                            return Err(attention(&format!(
                                "官方表单尚未接受{name}，请在浏览器中核对。"
                            )))
                        }
                    }
                }
                Ok(None) if input.optional && retries == 0 => return Ok(false),
                Ok(None) => {}
                Err(e) if transient(&e) => {}
                Err(e) if e["code"] == "CHECKOUT_ATTENTION" => ambiguous = Some(e),
                Err(e) => return Err(e),
            }
            if Instant::now() >= deadline {
                return Err(ambiguous.unwrap_or_else(|| {
                    attention(&format!("未找到可填写的{name}，请在官网核对付款表单。"))
                }));
            }
            sleep(POLL);
        }
    }
}

pub(super) struct Input<'a> {
    pub value: &'a str,
    pub country: &'a str,
    pub optional: bool,
    pub verify: bool,
}

// Do not use broad "type into focused element" APIs without binding the frame
// and active element first. Return only a status code, never form values.
const FIELDS: &str = r#"
// Do not touch a saved-card expiry/CVC editor while its panel animates
// away. Only compare mask markers here, never return an input's value.
const savedEditor = el => args.cardField && !!el.closest(
  '#saved-panel,#saved-card,[data-testid="saved-card"],[data-testid="saved-panel"],[aria-labelledby~="saved-tab"],[role="tabpanel"][data-state="inactive"]'
);
const masked = el => args.number && (/(?:[•●*·xX]\s*){3,}/.test(el.value) ||
  (el.maxLength > 0 && el.maxLength <= 4));
const eligible = el=> visible(el) && enabled(el) && !el.readOnly && !el.matches(
  '[aria-readonly="true"],[autocomplete~="shipping" i],input:is([type="submit"],[type="image"],[type="button"],[type="radio"],[type="checkbox"],[type="file"],[type="hidden"])'
) && !savedEditor(el) && !masked(el);
for(let index=0;index<args.selectors.length;index++) {
  const matches=all(document,args.selectors[index]).filter(eligible);
  if (!matches.length) continue;
  if (args.index===undefined) return {index,count:matches.length};
  if (args.index!==index || matches.length!==1) return 'retry';
  const el=matches[0];
  let expected=args.value;
  let hint='';
  if (el.tagName==='SELECT') {
    if (args.country) args.aliases.push(new Intl.DisplayNames(['en'],{type:'region'}).of(expected));
    const allowed=args.aliases.map(a=>a.trim().toLowerCase());
    const choices=Array.from(el.options).filter(o=>!o.matches(':disabled') &&
      [o.label,o.value].some(v=>allowed.includes(v.trim().toLowerCase())));
    if (choices.length!==1) return 'choice';
    expected=choices[0].value;
    const equal=()=>el.value.trim()===expected.trim();
    const live=()=>el.isConnected && location.href===request.url && eligible(el);
    if (!args.verify && !equal()) {
      el.focus();
      if (!live()) return 'retry';
      choices[0].selected=true;
      el.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      if (!live()) return 'retry';
      el.dispatchEvent(new Event('change',{bubbles:true}));
      if (!live()) return 'retry';
      el.blur();
    }
    if (!live()) return 'retry';
    return equal() && el.getAttribute('aria-invalid')!=='true' ? 'ok' : 'invalid';
  }
  if (args.year && (el.maxLength===2 || /^YY$/i.test(el.placeholder))) {
    expected=expected.slice(-2);
    hint='yy';
  } else if (args.expiry) {
    const [month,year]=expected.split('/');
    if (el.type==='month') expected='20'+year+'-'+month;
    else if (/YYYY/i.test(el.placeholder)) { expected=month+'/20'+year; hint='yyyy'; }
  }
  const equal=()=>args.digits ? el.value.replace(/\D/g,'')===expected.replace(/\D/g,'') :
    el.value.trim()===expected.trim();
  const live=()=>el.isConnected && location.href===request.url && eligible(el);
  const finishBlur=()=>{
    let changed=false;
    const mark=()=>{ changed=true; };
    el.addEventListener('change',mark,{once:true});
    el.blur();
    el.removeEventListener('change',mark);
    if (!changed && live()) el.dispatchEvent(new Event('change',{bubbles:true}));
  };
  if (args.mode==='focus') {
    el.focus();
    if (!live() || document.activeElement!==el) return 'retry';
    if (typeof el.select==='function') el.select();
    document.execCommand('selectAll',false,null);
    return live() && document.activeElement===el ? 'focused' : 'retry';
  }
  if (args.mode==='finish') {
    if (!live()) return 'retry';
    finishBlur();
    if (!live()) return 'retry';
    return equal() && el.getAttribute('aria-invalid')!=='true' ? 'ok' : 'invalid';
  }
  if (!args.verify && !equal()) {
    el.focus();
    if (!live() || document.activeElement!==el) return 'retry';
    if (el.type==='month') {
      el.value=expected;
      el.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      if (!live()) return 'retry';
      el.dispatchEvent(new Event('change',{bubbles:true}));
      if (!live()) return 'retry';
      el.blur();
    } else {
      const focused=()=>live() && document.activeElement===el;
      const clear=()=>{
        if (!focused()) return false;
        if (typeof el.select==='function') el.select();
        if (!focused()) return false;
        document.execCommand('selectAll',false,null);
        if (!focused()) return false;
        if (el.value.length) document.execCommand('delete',false,null);
        return focused();
      };
      if (!clear()) return 'retry';
      if (expected.length) document.execCommand('insertText',false,expected);
      if (!live()) return 'retry';
      if (!equal() && expected.length) {
        if (!clear()) return 'retry';
        for (const ch of expected) {
          if (!focused()) return 'retry';
          document.execCommand('insertText',false,ch);
        }
      }
      if (!live()) return 'retry';
      // Never send card data through a later, focus-dependent browser command.
      // The isolated world can update this exact input even if editing is disabled.
      if (!equal() && args.cardField) {
        if (!focused()) return 'retry';
        el.value=expected;
        el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertText',data:expected}));
        if (!live()) return 'retry';
      }
      if (!equal() && args.cardField) return 'invalid';
      if (!equal()) return 'native:'+hint;
      finishBlur();
      if (!live()) return 'retry';
      if (!equal()) return args.cardField ? 'invalid' : 'native:'+hint;
    }
  }
  if (!live()) return 'retry';
  return equal() && el.getAttribute('aria-invalid')!=='true' ? 'ok' : 'invalid';
}
return args.index===undefined ? {} : 'retry';
"#;

const STATES:&str="AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|DC District of Columbia|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming";
