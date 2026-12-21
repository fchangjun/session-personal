//! Browser-side probes. Do not return input values or use document-wide
//! typing/keyboard events. Recheck the target in the bound document on use.
use super::*;
use serde::{Deserialize, Serialize};

// A document at a trusted URL may still be sandboxed or have an opaque
// ancestor. Use the same check when discovering frames and on every action.
const IN_SCOPE: &str = r#"(
  location.href === request.url && window.origin === location.origin &&
  location.origin === new URL(request.url).origin &&
  JSON.stringify(Array.from(location.ancestorOrigins)) === JSON.stringify(request.parents)
)"#;

const COMMON: &str = r#"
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
const text = el => {
  if (!el) return '';
  const parts = [...el.childNodes].map(n => n.nodeType===3 ? n.textContent :
    (n.nodeType===1 && visible(n) ? text(n) : '')).filter(s => s && s.trim());
  return clean(parts.join(' ') || el.innerText);
};
const label = el => !el ? '' : clean(el.getAttribute('aria-label') ||
  (el.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>text(document.getElementById(id))).filter(Boolean).join(' ') ||
  (el.type==='submit' && el.tagName==='INPUT' ? el.value : text(el)) ||
  [...(el.labels||[])].map(l=>text(l)).join(' '));
"#;

fn context(frame: &Frame) -> Reply {
    let parents = frame
        .ancestors
        .iter()
        .map(|s| parse(s).map(|url| origin(&url).to_owned()))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(changed)?;
    Ok(json!({"url":frame.url, "parents":parents}))
}

pub(super) fn in_scope(browser: &mut Browser, frame: &Frame) -> Result<bool> {
    let request = context(frame)?;
    let check = format!("((request)=>{IN_SCOPE})({request})");
    Ok(browser.evaluate(frame, &check)? == true)
}

pub(super) fn run(browser: &mut Browser, frame: &Frame, body: &str, args: Value) -> Reply {
    let mut request = context(frame)?;
    request["args"] = args;
    let expression =
        format!("((request)=>{{if (!{IN_SCOPE}) return null;{COMMON}\nconst args = request.args;\n{body}\n}})({request})");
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
    #[serde(default)]
    pub competing: bool,
    #[serde(default)]
    pub reports_selection: bool,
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
const radioLabels = args.pricing ? [] : all(scope,'label').filter(el => visible(el) &&
  el.control?.matches('input[type="radio"]') && !visible(el.control) &&
  !all(el,'button,[role="button"],[role="tab"],[role="radio"]').some(visible));
// Stripe may place the state on an outer tab and the click handler on
// the button inside it. Expose a single target and retain both states.
const tab = '[role="tab"],[role="radio"],.p-Tab,[data-testid="card-tab"],[data-testid="saved-tab"]';
const methods = args.pricing ? clickable : clickable+','+tab;
const selectedMethod = '[aria-checked="true"],[aria-pressed="true"],[aria-selected="true"],[data-state="active"],[data-state="checked"],[data-state="selected"],[data-selected="true"],.p-Tab--selected,.p-TabButton--selected,.Tab--selected';
const controls = [...new Set([...all(scope,methods).filter(visible), ...radioLabels])].filter(el => {
  if (args.pricing) return true;
  if (el.matches(tab) && !el.matches('button,input') && all(el,clickable).some(visible)) return false;
  if (!el.matches('input[type="radio"]') && el.closest('label')?.control?.matches('input[type="radio"]') &&
      visible(el.closest('label').control)) return false;
  return !el.parentElement?.closest('button');
});
const titles = el => all(el,headings).filter(visible).map(label);
function group(el) {
  if (!args.pricing) return [];
  const wrapper = el.closest('[data-testid$="-pricing-modal-column-wrapper"]');
  const rawOwner = wrapper?.dataset.testid.replace(/-pricing-modal-column-wrapper$/i,'').replace(/^chatgpt-/i,'') || '';
  const owner = /^(?:free|go|plus|pro|business|enterprise|edu|100|200|500)$/i.test(rawOwner) ? rawOwner : '';
  const floor = wrapper || el.closest('article,section,[role="dialog"]');
  for (let p=el.parentElement; p && !p.matches('main,body,html'); p=p.parentElement) {
    const names = titles(p);
    if (names.length) return [owner, ...names].filter(Boolean);
    const simple = all(p,'span,div,p,b,strong,legend').filter(n=>!n.closest(clickable) && !n.children.length &&
      visible(n) && /^(?:ChatGPT\s*)?(?:免费版?|Free(?: plan)?|Go|Plus|Pro(?:\s+\$?(?:100|200|500))?|Business|Enterprise|Edu)(?:\s*(?:推荐|热门|当前热门|最受欢迎|Recommended|(?:Most\s+)?Popular))?$/i.test(label(n)));
    if (simple.length===1) return [owner, label(simple[0])].filter(Boolean);
    if (floor===p) break;
  }
  return owner ? [owner] : [];
}
function describe(el,index) {
  const link=el.closest('a[href]');
  const form=el.form || el.closest('form,[role="form"]');
  const lbl=el.closest('label');
  const radio=el.matches('input[type="radio"]') ? el :
    (lbl?.control?.matches('input[type="radio"]') ? lbl.control : null);
  const targetEl=el.tagName==='LABEL' && radio ? radio : el;
  const owner=args.pricing ? null : el.parentElement?.closest(tab);
  const parts=[el,owner,radio].filter(Boolean);
  // Tab order and the names of alternative payment methods vary by account.
  // Some widgets mark only the active sibling. Wait for that marker to move.
  const methodGroup=args.pricing ? null : el.closest('[role="tablist"],[role="radiogroup"],.p-Tabs');
  const competing=!!methodGroup && all(methodGroup,methods).some(peer=>visible(peer) &&
    (peer.matches(selectedMethod) || peer.matches('input[type="radio"]:checked')) &&
    !parts.some(part=>part.contains(peer) || peer.contains(part)));
  const stateAttrs=['aria-checked','aria-pressed','aria-selected'];
  if (!args.pricing) stateAttrs.push('aria-expanded');
  const button=el.matches('button,[role="button"],input[type="button"],input[type="submit"]');
  const choice=el.matches('[role="tab"],[role="radio"],input[type="radio"]') || (el.tagName==='LABEL' && !!radio) ||
    (!args.pricing && (!!owner || el.matches(tab)));
  const labelSafe=!lbl || (!!radio && !lbl.querySelector('input[type="checkbox"],button[type="submit"],input[type="submit"]')) ||
    (!lbl.control && !lbl.querySelector('input[type="checkbox"],input[type="radio"],button[type="submit"],input[type="submit"]'));
  const safe = !targetEl.matches('[formaction],[type="submit" i],[type="image" i]') &&
    !(targetEl.form && ['submit','image'].includes(targetEl.type)) && !link?.hasAttribute('download') &&
    !(args.pricing && form?.querySelector('input[autocomplete*="cc-"],input[name="cardNumber"],iframe[src*="stripe.com"]')) &&
    (args.pricing || (!link && labelSafe && !el.closest('[formaction],[role="checkbox"]') &&
      !el.querySelector('a[href],input[type="checkbox"],[role="checkbox"],button[type="submit"],input[type="submit"]')));
  return {index,label:label(el)||label(owner),text:text(el)||text(owner),tag:clean([el.id,el.dataset.testid,owner?.id,owner?.dataset.testid,radio?.id||'',radio?.dataset?.testid||'',(choice||radio)?(targetEl.getAttribute('value')||radio?.getAttribute('value')||''):''].filter(Boolean).join(' ')),
    heading:group(el),href:link?.href||'',
    selected:parts.some(p=>p.checked===true || p.matches(selectedMethod) ||
      (!args.pricing && p.getAttribute('aria-expanded')==='true')),
    competing,reportsSelection:!!radio || parts.some(p=>stateAttrs.some(a=>p.hasAttribute(a)) ||
      p.matches('[data-state="inactive"],[data-state="unchecked"],[data-selected]')),
    enabled:parts.every(enabled),switch:choice || el.hasAttribute('aria-pressed'),expanded:el.getAttribute('aria-expanded'),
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
    let scroll = matches!(action, Action::ScrollOnly);
    let ok = run(
        browser,
        frame,
        INVENTORY,
        json!({"pricing":matches!(action,Action::Pricing), "target":control, "scroll":scroll}),
    )?;
    if ok == true {
        Ok(())
    } else {
        Err(changed())
    }
}
