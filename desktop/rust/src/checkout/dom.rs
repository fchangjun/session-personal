//! Browser-side probes. Do not return input values or use document-wide
//! typing/keyboard events. Recheck the target in the bound document on use.
use super::*;
use serde::{Deserialize, Serialize};

const COMMON: &str = r#"
if (location.href !== request.url || location.origin !== new URL(request.url).origin ||
    JSON.stringify(Array.from(location.ancestorOrigins)) !== JSON.stringify(request.parents)) return null;
const all = (scope, selector) => Array.from(scope.querySelectorAll(selector));
const visible = el => {
  if (!el || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  for (let p=el; p; p=p.parentElement) {
    const s = getComputedStyle(p);
    if (s.display==='none' || s.visibility!=='visible' || s.opacity==='0') return false;
    if (p!==el && /hidden|clip|scroll|auto/.test(s.overflow+s.overflowX+s.overflowY)) {
      const r=p.getBoundingClientRect();
      if (r.width<2 || r.height<2) return false;
    }
  }
  return true;
};
const enabled = el => !el.matches(':disabled,[aria-disabled="true"]');
const headings = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
const clean = s => (s||'').replace(/\s+/g,' ').trim().slice(0,240);
const label = el => clean(el.getAttribute('aria-label') ||
  (el.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>document.getElementById(id)?.innerText).filter(Boolean).join(' ') ||
  (el.type==='submit' && el.tagName==='INPUT' ? el.value : el.innerText) ||
  [...(el.labels||[])].map(l=>l.innerText).join(' '));
"#;

pub(super) fn run(browser: &mut Browser, frame: &Frame, body: &str, args: Value) -> Reply {
    let parents = frame
        .ancestors
        .iter()
        .map(|s| parse(s).map(|url| origin(&url).to_owned()))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(changed)?;
    let request = json!({"url":frame.url, "parents":parents, "args":args});
    let expression =
        format!("((request)=>{{{COMMON}\nconst args = request.args;\n{body}\n}})({request})");
    let reply = browser.evaluate(frame, &expression)?;
    if reply.is_null() {
        Err(changed())
    } else {
        Ok(reply)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Control {
    pub index: usize,
    pub label: String,
    pub text: String,
    pub tag: String,
    pub heading: Vec<String>,
    pub href: String,
    pub selected: bool,
    pub enabled: bool,
    pub switch: bool,
    pub expanded: Option<String>,
    pub safe: bool,
    pub in_form: bool,
    pub button: bool,
    pub choice: bool,
}
#[derive(Deserialize)]
pub(super) struct Snapshot {
    pub controls: Vec<Control>,
    pub headings: Vec<String>,
    pub dialogs: usize,
    pub invalid: bool,
    pub card: bool,
}

// A role=button with an arbitrary name is never sufficient authorization to
// click. Rust filters the inventory to specific plan or form controls, then
// replays this probe and verifies every field of that one control atomically.
const INVENTORY: &str = r#"
const dialogs = all(document,'dialog,[role="dialog"]').filter(visible);
const scope = args.pricing && dialogs.length===1 ? dialogs[0] : document;
const clickable = 'button,a[href],[role="button"],[role="link"],[role="radio"],[role="tab"],input[type="radio"],input[type="button"],input[type="submit"]';
const controls = all(scope,clickable).filter(visible);
const titles = el => all(el,headings).filter(visible).map(label);
function group(el) {
  if (!args.pricing) return [];
  const wrapper = el.closest('[data-testid$="-pricing-modal-column-wrapper"]');
  const owner = wrapper?.dataset.testid.split('-')[0] || '';
  const floor = wrapper || el.closest('article,section,[role="dialog"]');
  for (let p=el.parentElement; p && !p.matches('main,body,html'); p=p.parentElement) {
    const names = titles(p);
    if (names.length) return [owner, ...names].filter(Boolean);
    const simple = all(p,'span,div,p,b,strong,legend').filter(n=>!n.closest(clickable) && !n.children.length &&
      visible(n) && /^(?:ChatGPT\s*)?(?:免费版?|Free|Go|Plus|Pro(?:\s+\$?(?:100|200|500))?|Business|Enterprise|Edu)$/i.test(label(n)));
    if (simple.length===1) return [owner, label(simple[0])].filter(Boolean);
    if (floor===p) break;
  }
  return owner ? [owner] : [];
}
function describe(el,index) {
  const link=el.closest('a[href]');
  const form=el.form || el.closest('form,[role="form"]');
  const button=el.matches('button,[role="button"],input[type="button"],input[type="submit"]');
  const choice=el.matches('[role="tab"],[role="radio"],input[type="radio"]');
  const safe = !el.matches('[formaction],[type="submit" i],[type="image" i]') &&
    !(el.form && ['submit','image'].includes(el.type)) && !link?.hasAttribute('download') &&
    !(args.pricing && form?.querySelector('input[autocomplete*="cc-"],input[name="cardNumber"],iframe[src*="stripe.com"]')) &&
    (args.pricing || (!link && (!el.closest('label') || el.matches('input[type="radio"]'))));
  return {index,label:label(el),text:clean(el.innerText),tag:clean([el.id,el.dataset.testid,choice?el.getAttribute('value'):''].join(' ')),
    heading:group(el),href:link?.href||'',
    selected:el.checked===true || ['aria-checked','aria-pressed','aria-selected'].some(a=>el.getAttribute(a)==='true') ||
      el.dataset.state==='active' || el.classList.contains('p-Tab--selected'),
    enabled:enabled(el),switch:choice || el.hasAttribute('aria-pressed'),expanded:el.getAttribute('aria-expanded'),
    safe,inForm:!!form,button,choice};
}
if (args.target) {
  const old=args.target, el=controls[old.index];
  if (!el) return false;
  const next=describe(el,old.index);
  if (Object.keys(next).some(k=>JSON.stringify(next[k])!==JSON.stringify(old[k]))) return false;
  if (args.scroll) { el.scrollIntoView({block:'center'}); return true; }
  if (!next.enabled || !next.safe || next.href) return false;
  el.click(); return true;
}
const list=controls.map(describe);
if (args.pricing) {
  // Disabled or non-interactive 'Current plan' markers also block a purchase.
  for(const el of all(scope,'div,p,span,strong')) {
    if (!el.children.length && !el.closest(clickable) && visible(el) &&
        /^(?:Your current plan|Current plan|(?:您|你)(?:当前的|的当前)(?:套餐|方案)|当前(?:套餐|方案))$/i.test(label(el))) {
      list.push({...describe(el,list.length),safe:false,enabled:false});
    }
  }
}
return {controls:list,headings:titles(scope),dialogs:dialogs.length,
 invalid:all(scope,'input,textarea,select').some(el=>visible(el) && enabled(el) &&
   (el.getAttribute('aria-invalid')==='true'||el.willValidate && !el.validity.valid)),
 card:all(scope,'input[autocomplete~="cc-number"],input[name="cardNumber"]').some(visible)};
"#;

pub(super) fn snapshot(browser: &mut Browser, frame: &Frame, pricing: bool) -> Result<Snapshot> {
    let data = run(browser, frame, INVENTORY, json!({"pricing":pricing}))?;
    serde_json::from_value(data).map_err(|_| changed())
}

pub(super) enum Action {
    Pricing,
    RevealForm,
    ScrollOnly,
}
pub(super) fn activate(
    browser: &mut Browser,
    frame: &Frame,
    control: &Control,
    action: Action,
) -> Result<()> {
    let ok = run(
        browser,
        frame,
        INVENTORY,
        json!({"pricing":matches!(action,Action::Pricing), "target":control, "scroll":matches!(action,Action::ScrollOnly)}),
    )?;
    if ok == true {
        Ok(())
    } else {
        Err(changed())
    }
}
