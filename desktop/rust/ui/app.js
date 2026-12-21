import addressExamples from './us-address-examples.js';
import { parseCardText, passesLuhn } from './card-parser.js';
import billingRegions from './us-billing-regions.js';
import { inspectSessionInput } from './session-input.js';
import { plans, planName, defaultPlan, addressKeys, labels, countryName, countries, copyAddress, completeNode, isExpired, formatCard, formatExpiry } from './model.js';

const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const txt = (id, value) => { $(id).textContent = value; };
const show = (id, yes = true) => { $(id).hidden = !yes; };
const set = (id, value = '') => { $(id).value = value; };
const val = id => $(id).value.trim();
const create = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
function icon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + id);
  svg.append(use);
  return svg;
}
all('[data-icon]').forEach(el => el.prepend(icon(el.dataset.icon)));
const pages = ['network','identity','pricing','payment'];
const cardPlaceholder = $('cardNumber').placeholder;
const { states } = billingRegions;
const stateNames = { OR:'俄勒冈州', DE:'特拉华州', MT:'蒙大拿州', NH:'新罕布什尔州' };
const S = {
  step: 1, ready: false, storage: true, savedNode: null, useSaved: false, tested: false,
  busy: '', active: false, account: null, plan: '', selected: null, cards: [], legacy: [], last: null,
  outcome: '', awaiting: '', changed: false, epoch: 0, legacyLoaded: false, matchesLoaded: false, visits: [],
  networkMode:'local', networkOverrides: {}, invalidPaste: false, testMessage: '',
  camoufox: { ready:false },
};

let counter = 0;
let tokenRevision = 0;
const pending = new Map();
function post(op, data = {}, id = 0) {
  window.ipc.postMessage(JSON.stringify({ id, op, data }));
}
function ask(op, data) {
  const id = ++counter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('服务响应超时，请检查本次浏览器窗口后再试。'));
    }, op === 'exportHistory' ? 600000 : 42000);
    pending.set(id, { resolve, reject, timer });
    post(op, data, id);
  });
}
window.sessionReceive = (id, reply) => {
  const item = pending.get(id);
  if (!item) return;
  pending.delete(id);
  clearTimeout(item.timer);
  if (reply.error) item.reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
  else item.resolve(reply.result);
};

let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  txt('toast', message);
  show('toast');
  toastTimer = setTimeout(() => show('toast', false), 2900);
}
function status(message, kind = '', action = null, label = '') {
  $('message').className = kind;
  $('messageIcon').replaceChildren(kind === 'loading' ? create('span', '', 'spinner') :
    icon(kind === 'error' ? 'info' : kind === 'ok' ? 'check' : 'shield'));
  txt('messageText', message);
  txt('inlineAction', label);
  $('inlineAction').onclick = action;
  show('inlineAction', !!action);
}
function checkoutDone() { return ['checkout_ready','checkout_open'].includes(S.outcome); }
function hint() {
  if (S.busy || S.awaiting || checkoutDone()) return;
  switch (S.step) {
    case 1:
      if (S.ready && !S.camoufox.ready) return status('请先安装 Camoufox 内核。');
      status(S.networkMode === 'local' ? '如已开启系统代理或 VPN，Camoufox 会沿用当前网络设置。' :
        S.invalidPaste ? '请重新粘贴节点，或手动核对并填写节点信息。' :
        S.useSaved ? '上次的节点已带入，继续前需要重新测试。' : '粘贴节点后，点击下方按钮测试连接。');
      break;
    case 2:
      if (S.account) return status('请确认邮箱与要订阅的账号一致。','ok',safe(() => ask('focus')),'查看 Camoufox 窗口');
      status('提交后将在独立的 Camoufox 窗口中打开官网并核对账号。');
      break;
    case 3:
      status(S.account?.plan === 'pro' ? '此账号已有 Pro，请在官网核对具体档位。' :
        S.account?.source === 'settings' && !S.plan ? '仅核对了邮箱，请先在官网确认当前套餐，再选择要开通的套餐。' :
        S.plan ? '已选择 ' + planName(S.plan) + '，付款前请在官网核对价格。' : '请选择要开通的个人套餐。');
      break;
    case 4: {
      const issue = paymentIssue();
      if (issue) return status(issue.message);
      if (S.outcome === 'checkout_attention') return status('资料已补齐，可以重新预填，也可以在官网手动补充。','',safe(() => ask('focus')),'查看窗口');
      status('将打开 ' + planName(S.plan) + ' 结账页并切到新银行卡表单，付款由你在官网确认。');
    }
  }
}
function updateEngineError(error) {
  if (['CAMOUFOX_MISSING','CAMOUFOX_INCOMPLETE'].includes(error?.code)) S.camoufox = {...S.camoufox,ready:false,error};
}
function failure(error) {
  const message = error?.message || '操作未完成，请重试。';
  if ($('sheet').open) {
    let note = $('sheetError');
    if (!note) {
      note = create('p', '', 'danger');
      note.id = 'sheetError';
      $('sheetContent').append(note);
    }
    note.textContent = message;
  } else status(message, 'error');
}
const safe = fn => async (...args) => { try { await fn(...args); } catch (error) { failure(error); } };
const click = (id, fn) => $(id).addEventListener('click', safe(fn));
function button(title, fn, cls) {
  const el = create('button', title, cls);
  el.onclick = safe(fn);
  return el;
}
function dialog(title, ...items) {
  hideCardDetails();
  txt('sheetTitle', title);
  $('sheetContent').replaceChildren(...items);
  if (!$('sheet').open) $('sheet').showModal();
}
function dismiss() { $('sheet').close(); }
$('sheet').addEventListener('close', () => { if (!$('sheet').open) $('sheetContent').replaceChildren(); });
click('dismiss', dismiss);
function confirmAction(title, text, label, fn, danger = false) {
  const actions = create('div', null, 'actions');
  actions.append(button('取消', dismiss, 'secondary'), button(label, async () => { dismiss(); await fn(); }, danger ? 'primary danger' : 'primary'));
  dialog(title, create('p', text), actions);
  actions.firstChild.focus();
}
function networkData() {
  return { host: val('host'), port: Number(val('port')), username: val('username'), password: $('password').value,
    protocol: val('protocol'), relayMode: val('relay'), dnsMode: val('dns'),
    width: Number(val('width')), height: Number(val('height')) };
}
function billing() { return Object.fromEntries(addressKeys.map(k => [k,val(k)])); }
function usesExample() {
  if (val('country') !== 'US' || !val('line1')) return false;
  const state = addressExamples[val('region').toUpperCase()];
  if (!state) return false;
  const city = val('city').toLowerCase();
  const examples = state[Object.keys(state).find(name => name.toLowerCase() === city)];
  return examples?.some(sample => sample.line1.toLowerCase() === val('line1').toLowerCase()) || false;
}
function cardData() {
  const details = { cvc: val('cvc'), billing: billing() };
  // A saved card is always resolved by ID in Rust, even while it is visible.
  if (!S.selected) Object.assign(details,{cardNumber:val('cardNumber'),expiry:val('expiry')});
  return details;
}
// A single validation path drives the hint, focus target and prefill gate.
function paymentIssue() {
  if (usesExample()) return {id:'line1',reference:true,message:'请将示例改成你在发卡行登记的街道和门牌号。',action:'修改街道地址'};
  if (S.selected) {
    if (isExpired(S.selected.expiry)) return {id:'chooseCard',message:'卡片已过期，请更换卡片。'};
  } else {
    if (!passesLuhn(val('cardNumber').replace(/[\s-]/g,''))) {
      return {id:'cardNumber',message:val('cardNumber') ? '请检查卡号是否完整、正确。' : '请填写卡号，或选择已存卡片。'};
    }
    if (isExpired(val('expiry'))) return {id:'expiry',message:'请填写正确且未过期的有效期（月/年）。'};
  }
  if (!/^\d{3,4}$/.test(val('cvc'))) {
    return {id:'cvc',message:S.outcome === 'checkout_attention' ? '重新预填前，请再次输入 3 或 4 位安全码。' :
      '请填写 3 或 4 位安全码。安全码不会保存。',action:'填写安全码'};
  }
  for (const id of ['name','country','region','city','postalCode','line1']) {
    if (val(id)) continue;
    if (id === 'region' && !['US','CA'].includes(val('country'))) continue;
    if (id === 'postalCode' && !['US','CA','GB'].includes(val('country'))) continue;
    return {id,message:'请填写' + labels[id] + '。'};
  }
  return null;
}
function focusIssue(issue) {
  const menu = {region:'usRegion',city:'usCity',postalCode:'usPostalCode'};
  const field = $(!$('usFields').hidden && menu[issue.id] ? menu[issue.id] : issue.id);
  status(issue.message,'error');
  if (field.matches('input,select')) field.setAttribute('aria-invalid','true');
  field.focus();
  if (issue.reference) field.select();
}
// Keep the draft in the textarea only. Never include it or a JSON parse
// exception (which can quote the source) in a status message.
function inspectDraft() {
  const raw = $('token').value;
  if (raw.length > 245760) return { error:{message:'内容过长，请只粘贴 sessionToken。'} };
  if (/^\s*Bearer\s/i.test(raw)) return { error:{message:'不支持 Bearer 凭证，请使用 sessionToken。'} };
  if (/^\s*["']/.test(raw)) return { error:{message:'请去掉两侧的引号，或粘贴完整会话 JSON。'} };
  return inspectSessionInput(raw);
}
function updateTokenFormat(locked) {
  const field = $('token');
  const format = $('tokenFormat');
  const { token, data, error } = inspectDraft();
  const invalid = !!field.value && !!error;
  field.setAttribute('aria-invalid',String(invalid));
  $('tokenClear').disabled = locked || !field.value;
  const message = invalid ? error.message : !token ? '粘贴后自动检查格式' :
    data ? '会话 JSON · 已找到 ' + (data.sessionToken != null ? 'sessionToken' : 'session_token') :
      '纯文本 · ' + token.length + ' 个字符，请确认是 sessionToken';
  if (format.textContent !== message) {
    format.className = invalid ? 'error' : data ? 'ok' : '';
    format.replaceChildren(icon(data ? 'check' : 'info'),message);
  }
  return !!token;
}
function refresh() {
  const busy = !!S.busy;
  const local = S.networkMode === 'local';
  const locked = busy || !!S.awaiting;
  const waitingForAccount = S.awaiting === 'account';
  const validDraft = S.step === 2 && !S.account && updateTokenFormat(locked);
  const done = checkoutDone();
  const editing = S.step === 4 && !done && !locked;
  if (!editing) hideCardDetails();
  const issue = editing ? paymentIssue() : null;
  show('referenceHint',!!issue?.reference);
  const digits = val('cardNumber').replace(/\D/g,'');
  const brand = /^4/.test(digits) ? 'VISA' : /^3[47]/.test(digits) ? 'AMEX' : /^5[1-5]/.test(digits) ? 'Mastercard' : '';
  $('cardMask').replaceChildren(digits ? maskedNumber(digits.slice(-4)) : '', create('strong',brand));
  $('cardEye').disabled = !editing || (!S.selected && !digits);
  $('cvcEye').disabled = !editing || !val('cvc');
  const label = ['', local ? '继续验证账号' : '测试连接并继续', S.account ? '选择个人套餐' : '验证并打开 Camoufox', '继续填写付款资料',
    done ? '返回浏览器' : issue ? issue.action || '补全付款资料' : S.outcome ? '重新预填' : '前往订阅'];
  const busyText = { install:'正在安装内核', test:'正在测试连接', login:'正在验证账号', fill:'正在准备结账页', recheck:'正在重新检查', stop:'正在清理会话', parse:'正在识别', load:'正在加载' };
  let enabled = S.ready && !busy;
  if (enabled && !S.awaiting) {
    if (S.step === 1) enabled = S.camoufox.ready && (local || (!S.invalidPaste && completeNode(networkData(), S.useSaved)));
    if (S.step === 2) enabled = S.tested && !!(S.account || validDraft);
    if (S.step === 3) enabled = !!S.account && !!S.plan;
    if (S.step === 4) enabled = !!S.account && !!S.plan;
  }
  $('next').disabled = !enabled;
  txt('nextText', busy ? busyText[S.busy] : waitingForAccount ? '重新检查登录' : S.awaiting ? '已完成验证，重新检查' : label[S.step]);
  $('nextIcon').replaceChildren(busy ? create('span', '', 'spinner') : icon(S.step === 4 && !issue ? 'open' : 'arrow'));
  show('back', S.step > 1);
  txt('back', done || S.awaiting ? '结束本次会话' : '上一步');
  $('back').disabled = busy;
  for (const item of all('#steps button')) {
    const step = Number(item.dataset.step);
    item.disabled = locked || done || step >= S.step;
    item.classList.toggle('future', step > S.step);
    if (step === S.step) item.setAttribute('aria-current','step'); else item.removeAttribute('aria-current');
    item.firstElementChild.replaceChildren(step < S.step ? icon('check') : String(step));
  }
  for (const el of all('#networkModes input')) el.disabled = busy;
  for (const el of all('#nodeFields input,#nodeFields select,#nodeFields button')) el.disabled = busy || local;
  $('rememberNode').disabled = busy || local || !S.storage;
  $('engineCheck').disabled = $('installEngine').disabled = busy;
  $('changeNode').disabled = $('changeAccount').disabled = busy;
  show('tokenEditor',!S.account && !S.awaiting);
  show('accountWait',S.step === 2 && !!S.awaiting);
  $('viewAccountWindow').disabled = busy;
  $('token').disabled = $('getToken').disabled = $('tokenPaste').disabled = locked || !!S.account;
  for (const el of all('#payment input,#payment select,#chooseCard,#manual,#toggleRegion,#references')) {
    el.disabled = locked || done;
    if (!issue || el.id !== issue.id) el.removeAttribute('aria-invalid');
  }
  $('usCity').disabled ||= !val('usRegion');
  $('usPostalCode').disabled ||= !val('usCity');
  $('rememberCard').disabled = locked || done || !S.storage;
  show('manual', !done && !S.awaiting);
  show('verified',!!S.account);
  if (S.step === 1) {
    show('missing',S.ready && !S.camoufox.ready && S.busy !== 'install');
    txt('missingText',S.camoufox.error?.message || '尚未安装 Camoufox。');
    show('installEngine',!S.camoufox.ready);
    txt('engineStatus',!S.ready ? '正在检测 Camoufox' : S.busy === 'install' ? '正在安装 Camoufox' :
      S.camoufox.ready ? 'Camoufox · 指纹保护' : 'Camoufox 未就绪');
    $('engineStatus').className = 'badge ' + (S.camoufox.ready ? 'green' : 'amber');
    show('nodeFields',!local);
    show('networkStatus',!local);
    show('localInfo',local);
    txt('networkStatus', S.busy === 'test' ? '测试中' : S.invalidPaste ? '待核对' :
      S.useSaved ? '待复测' : completeNode(networkData(),false) ? '待测试' : '待配置');
  }
}
function goto(step) {
  S.step = step;
  pages.forEach((id,i) => show(id,i+1 === step));
  $('content').scrollTop = 0;
  all('.email').forEach(el => {
    const email = S.account?.email || '';
    el.replaceChildren(icon('check'),create('span',email));
    el.title = email;
  });
  if (step === 3) renderPlans();
  if (step === 4) txt('planLabel', planName(S.plan) + ' · 月付');
  refresh();
  hint();
  $(pages[step-1]).querySelector('h1').focus({ preventScroll: true });
}
function clearCard() {
  hideCardDetails();
  S.selected = null;
  S.changed = false;
  for (const id of ['cardNumber','expiry','cvc']) set(id);
  $('rememberCard').checked = false;
  $('cardNumber').placeholder = cardPlaceholder;
  $('expiry').placeholder = 'MM/YY';
  setAddress();
  show('cardNumber'); show('savedCard',false);
  $('expiry').readOnly = false;
  txt('numberLabel','卡号');
  txt('chooseCard','选择已存卡'); txt('cvcLabel','安全码'); txt('saveText','保存卡号和账单地址');
  txt('cardName',''); showUsage();
}
function clearIdentity() {
  S.outcome = '';
  clearCard();
  S.active = false;
  S.awaiting = '';
  S.last = S.account = null;
  S.plan = '';
  S.cards = []; S.legacy = []; S.visits = []; S.legacyLoaded = S.matchesLoaded = false;
  ++tokenRevision;
  set('token');
  txt('accountEmail',''); txt('avatar',''); txt('currentPlan','');
  $('plans').replaceChildren();
}
function setNode(node = {}) {
  S.invalidPaste = false;
  for (const key of ['host','port','username','password']) set(key,node[key]);
  set('protocol',node.protocol || 'auto');
  set('relay',node.relayMode || 'auto');
  set('dns',node.dnsMode || 'auto');
  set('width',node.width || 1280); set('height',node.height || 800);
  S.useSaved = !!node.hasPassword;
  $('password').placeholder = S.useSaved ? '已保存，留空继续使用' : '请输入节点密码';
  $('rememberNode').checked = S.useSaved;
  $('password').type = 'password';
  $('eye').replaceChildren(icon('hidden'));
  $('eye').setAttribute('aria-label','显示密码');
}
function editNetwork(event) {
  if (S.busy) return;
  const key = event?.target.id;
  if (['protocol','relay','dns'].includes(key)) S.networkOverrides[key] = val(key);
  if (['host','port','username','password'].includes(key)) S.invalidPaste = false;
  S.tested = false;
  if (S.useSaved) {
    const old = S.savedNode;
    const node = networkData();
    S.useSaved = ['host','port','username','protocol','relayMode','dnsMode'].every(k => node[k] === (old[k] ?? 'auto')) && !node.password;
    if (!S.useSaved) $('password').placeholder = '请输入节点密码';
  }
  refresh(); hint();
}
for (const el of all('#nodeFields input:not(#nodeRaw),#nodeFields select')) el.addEventListener('input',editNetwork);
for (const radio of all('#networkModes input')) radio.addEventListener('change', () => {
  if (S.busy || S.step !== 1 || !radio.checked) return;
  S.networkMode = radio.value;
  S.tested = false;
  $('content').scrollTop = 0;
  $('password').type = 'password';
  $('eye').replaceChildren(icon('hidden'));
  $('eye').setAttribute('aria-label','显示密码');
  refresh(); hint();
});
click('networkAuto', () => {
  S.networkOverrides = {};
  for (const key of ['protocol','relay','dns']) set(key, 'auto');
  editNetwork();
});
click('advanced', () => {
  const open = $('advancedFields').hidden;
  show('advancedFields',open);
  $('advanced').setAttribute('aria-expanded',String(open));
  if (open) $('advancedFields').scrollIntoView({block:'nearest'});
});
click('eye', () => {
  if (S.useSaved) return toast('已保存的密码不会显示。输入新密码即可更换。');
  const hidden = $('password').type === 'password';
  $('password').type = hidden ? 'text' : 'password';
  $('eye').replaceChildren(icon(hidden ? 'eye' : 'hidden'));
  $('eye').setAttribute('aria-label',hidden ? '隐藏密码' : '显示密码');
});
async function parseNode(raw) {
  if (S.busy || S.step !== 1 || S.networkMode === 'local') return;
  if (!raw.trim()) return status('请先复制一条节点信息。','error');
  const remember = !S.useSaved && $('rememberNode').checked;
  const {width,height} = networkData();
  set('nodeRaw');
  txt('nodePaste','粘贴并识别');
  S.busy = 'parse'; S.tested = false; refresh();
  try {
    // Only carry deliberate overrides across pastes, never a previous
    // node's scheme, relay or resolver. Parsing does not start a test.
    const {protocol = 'auto', relay = 'auto', dns = 'auto'} = S.networkOverrides;
    const result = await ask('parse',{raw,protocol});
    if (S.busy !== 'parse') return;
    setNode({ ...result, width, height, relayMode:relay, dnsMode:dns });
    $('rememberNode').checked = remember;
    const complete = completeNode(networkData(), false);
    status(complete ? '节点已填入，点击下方按钮测试连接。' : '请补全节点用户名和密码。', complete ? 'ok' : '');
  } catch (error) {
    S.invalidPaste = true;
    throw error;
  } finally {
    if (S.busy === 'parse') { S.busy = ''; refresh(); }
  }
}
$('nodeRaw').addEventListener('paste', safe(async event => {
  event.preventDefault();
  await parseNode(event.clipboardData.getData('text/plain'));
}));
$('nodeRaw').addEventListener('input', () => txt('nodePaste',val('nodeRaw') ? '识别填入' : '粘贴并识别'));
click('nodePaste', async () => {
  await parseNode(val('nodeRaw') || await ask('paste'));
  txt('nodePaste','粘贴并识别');
});
click('getNode', async () => {
  if (S.busy || S.step !== 1 || S.networkMode === 'local') return;
  await ask('openNodeProvider');
  toast('已在默认浏览器打开 NovProxy 官网。');
});
click('getToken', async () => {
  await ask('openSessionPage');
  toast('已在默认浏览器打开，请确认是本人账号。');
});
function tokenChanged() {
  ++tokenRevision;
  refresh(); hint();
}
click('tokenPaste', async () => {
  const revision = ++tokenRevision;
  const value = await ask('paste');
  if (revision !== tokenRevision || S.step !== 2 || $('token').disabled) return;
  set('token',value);
  $('token').scrollTop = 0;
  $('token').focus({preventScroll:true});
  tokenChanged();
});
click('tokenClear', () => {
  set('token');
  tokenChanged();
  $('token').focus({preventScroll:true});
});
$('token').addEventListener('input',tokenChanged);
click('help', () => dialog('填写登录凭证',
  create('p','「获取 Token」会在默认浏览器中打开会话页面。请确认已登录本人账号。应用不会自动读取页面内容。'),
  create('p','支持 sessionToken 或包含它的完整会话 JSON。单独的 accessToken 无法用于这里的登录。回车换行，⌘ + 回车验证账号。'),
  create('p','格式检查只在本机进行，账号是否有效以官网验证为准。请勿将凭证发给他人。')));

function renderPlans() {
  const grid = $('plans');
  grid.replaceChildren();
  for (const plan of plans) {
    const current = plan.id === S.account?.plan;
    const el = button('', () => {
      if (S.busy) return;
      S.plan = plan.id;
      all('.plan').forEach(card => card.setAttribute('aria-pressed', String(card.dataset.plan === S.plan)));
      hint(); refresh();
    },'plan');
    el.dataset.plan = plan.id;
    el.setAttribute('aria-pressed', String(S.plan === plan.id));
    el.disabled = current || plan.id === 'free';
    const head = create('span',null,'row');
    head.append(create('strong',plan.name));
    if (current) {
      const badge = create('span','当前套餐','badge green');
      badge.prepend(icon('check'));
      head.append(badge);
    } else if (!el.disabled) {
      const tick = create('i',null,'tick');
      tick.append(icon('check'));
      head.append(tick);
    }
    el.append(head);
    if (!plan.us) el.append(create('span','免费','freeText'),create('span','无需付款','muted'));
    else for (const [label,quote] of [['菲律宾',plan.ph],['美区',plan.us]]) {
      const row = create('span',null,'quoteRow');
      row.append(create('span',label),create('b',quote?.[0] || '暂无报价', quote ? '' : 'empty'),
        create('small',quote ? '≈ ' + quote[1] : ''));
      el.append(row);
    }
    grid.append(el);
  }
}
function cardTitle(card) { return card.brand + '  •••• ' + card.last4; }
function maskedNumber(last4) { return '••••  ••••  ••••  ' + last4; }

// Keep a revealed saved number only in its visible text node. Closing the
// view also invalidates any response still on the way from the native host.
let revealRequest = 0;
const revealTimers = new Map();
function setVisible(eye, visible) {
  const control = $(eye);
  const label = (visible ? '隐藏' : '显示') + (eye === 'cardEye' ? '完整卡号' : '本次安全码');
  control.setAttribute('aria-pressed',String(visible));
  control.setAttribute('aria-label',label);
  control.title = label;
  control.replaceChildren(icon(visible ? 'eye' : 'hidden'));
  clearTimeout(revealTimers.get(eye));
  revealTimers.delete(eye);
  if (visible) revealTimers.set(eye,setTimeout(() => setVisible(eye,false),15000));
  if (eye === 'cvcEye') {
    $('cvc').type = visible ? 'text' : 'password';
  } else {
    if (!visible) {
      ++revealRequest;
      control.removeAttribute('aria-busy');
      txt('cardName',S.selected ? maskedNumber(S.selected.last4) : '');
    }
    $('cardNumber').type = visible && !S.selected ? 'text' : 'password';
  }
}
function hideCardDetails() {
  if (revealTimers.has('cardEye') || $('cardEye').hasAttribute('aria-busy')) setVisible('cardEye',false);
  if (revealTimers.has('cvcEye')) setVisible('cvcEye',false);
}
click('cardEye',async () => {
  const eye = $('cardEye');
  if (revealTimers.has('cardEye') || eye.hasAttribute('aria-busy')) return setVisible('cardEye',false);
  const card = S.selected;
  if (!card) return setVisible('cardEye',true);
  const request = ++revealRequest;
  eye.setAttribute('aria-busy','true');
  try {
    const result = await ask('revealCard',{id:card.id});
    if (request !== revealRequest || card !== S.selected) return;
    if (!/^\d{12,19}$/.test(result?.cardNumber) || !result.cardNumber.endsWith(card.last4)) {
      throw new Error('卡片信息已变化，请重新选择。');
    }
    txt('cardName',formatCard(result.cardNumber));
    setVisible('cardEye',true);
  } catch (error) {
    if (request === revealRequest) failure(error);
  } finally {
    if (request === revealRequest) eye.removeAttribute('aria-busy');
  }
});
click('cvcEye',() => setVisible('cvcEye',!revealTimers.has('cvcEye')));
window.addEventListener('blur',hideCardDetails);
document.addEventListener('visibilitychange',() => { if (document.hidden) hideCardDetails(); });
window.sessionBlurred = hideCardDetails;
function cardAddress(card) {
  return [card.billing.line1,card.billing.city].filter(Boolean).join(' · ');
}
function cardEvents(card) {
  if (!card?.id || !S.account) return [];
  return card.id.startsWith('legacy-') ? card.subscriptions || [] : S.visits.filter(v => v.cardId === card.id);
}
function usage(card) {
  const events = cardEvents(card);
  if (!events.length) return null;
  const confirmed = card.id.startsWith('legacy-');
  const { at, plan } = events[0];
  const date = new Date(at * 1000).toLocaleDateString('zh-CN');
  const label = confirmed ? '本账号曾订阅' : '本账号曾预填';
  const text = [label,plan ? planName(plan) : '',date,events.length > 1 ? '共 ' + events.length + ' 次' : ''].filter(Boolean).join(' · ');
  return {text,confirmed};
}
function linkedCards() {
  const latest = card => cardEvents(card)[0]?.at || 0;
  return [...S.cards,...S.legacy].sort((a,b) => latest(b) - latest(a));
}
function showUsage() {
  const previous = usage(S.selected);
  txt('cardUsage',previous?.text || '');
  show('cardUsage',!!previous);
}
// The reference list is local and never replaces a saved profile on selection.
// Use native selects to keep keyboard navigation available in WebKit.
function openReferences() {
  const region = create('select');
  const city = create('select');
  region.id = 'referenceState';
  city.id = 'referenceCity';
  const menus = create('div',null,'grid referenceMenus');
  for (const [s,label] of [[region,'州'],[city,'城市']]) {
    const field = create('label',label);
    field.append(s);
    menus.append(field);
  }
  const items = create('div',null,'referenceItems');
  const place = val('country') === 'US' ? val('region').toUpperCase() : '';
  const current = states.find(s => [s.code,s.name.toUpperCase()].includes(place));
  for (const state of states) region.add(new Option(stateNames[state.code] + ' · ' + state.code,state.code));
  region.value = current?.code || 'OR';
  const first = { OR:'Portland', DE:'Wilmington', NH:'Manchester', MT:'Billings' };
  const list = () => {
    items.replaceChildren();
    const state = region.value, locality = city.value;
    for (const row of addressExamples[state][locality] || []) {
      const choice = button('',() => {
        dismiss();
        setAddress({country:'US',region:state,city:locality,postalCode:row.postalCode,line1:row.line1,name:val('name')});
        $('rememberCard').checked = false;
        S.changed = true;
        refresh(); hint();
        $('line1').focus();
        $('line1').select();
      },'picker');
      const text = create('div');
      text.append(create('strong',row.line1),create('small',locality + ', ' + state + ' ' + row.postalCode),
        create('small',row.place + ' · ' + row.source));
      choice.append(text,create('span','填入','badge blue'));
      items.append(choice);
    }
    if (!items.childElementCount) items.append(create('p','这里暂无参考地址，请返回账单地址手动填写。'));
  };
  const populate = () => {
    const state = region.value;
    const options = states.find(s => s.code === state).cities.map(c => c.name);
    const previous = current?.code === state && options.find(name => name.toLowerCase() === val('city').toLowerCase());
    city.replaceChildren(...options.filter(name => addressExamples[state][name]?.length || name === previous)
      .map(name => new Option(name + ' · ' + (addressExamples[state][name]?.length || 0) + ' 处',name)));
    city.value = previous || first[state];
    if (!city.value) city.selectedIndex = 0;
    list();
  };
  region.addEventListener('change',populate);
  city.addEventListener('change',list);
  populate();
  dialog('美国地址参考',create('p','以下为公共场所地址，仅供参考格式。选择后可逐项修改，请使用发卡行登记的本人地址。'),menus,items);
}
click('references',openReferences);

// The ordinary address fields are the single source for copying, validation and saving.
// The three US menus write through to them, including five-digit ZIPs that begin with 0.
function fillRegions(region) {
  const state = states.find(s => [s.code,s.name.toUpperCase()].includes(region.toUpperCase()));
  const list = $('usRegion');
  list.replaceChildren(new Option('选择州',''),...states.map(s =>
    new Option(s.code + ' · ' + stateNames[s.code] + ' · ' + s.name,s.code)));
  // A saved US address can be outside the bundled directory. Keep its
  // original choices, without adding them to another state or city.
  if (region && !state) list.add(new Option(region,region));
  set('usRegion',state?.code || region);
  set('region',val('usRegion'));
  return state;
}
function fillPostalCodes(city, postalCode = '') {
  const codes = city?.postalCodes || [];
  $('usPostalCode').replaceChildren(new Option(city ? '选择邮编' : '先选城市',''),...codes.map(zip => new Option(zip,zip)));
  if (postalCode && !codes.includes(postalCode)) $('usPostalCode').add(new Option(postalCode,postalCode));
  set('usPostalCode',postalCode || (codes.length === 1 ? codes[0] : ''));
  set('postalCode',val('usPostalCode'));
}
function fillCities(state, city = '', postalCode = '') {
  const cities = state?.cities || [];
  const match = cities.find(item => item.name.toLowerCase() === city.toLowerCase());
  $('usCity').replaceChildren(new Option(state ? '选择城市' : '先选择州',''),...cities.map(item => new Option(item.name,item.name)));
  if (city && !match) $('usCity').add(new Option(city,city));
  set('usCity',match?.name || city);
  set('city',val('usCity'));
  fillPostalCodes(match,postalCode);
}
function showLocation(useMenu = true) {
  const us = val('country') === 'US';
  const menu = us && useMenu;
  show('toggleRegion',us);
  txt('toggleRegion',menu ? '手动填写地区' : '按州选择');
  show('usFields',menu);
  show('manualLocation',!menu);
  show('manualPostalCode',!menu);
  if (!menu) {
    set('usRegion');
    $('usCity').replaceChildren();
    $('usPostalCode').replaceChildren();
    return;
  }
  const state = fillRegions(val('region'));
  fillCities(state,val('city'),val('postalCode'));
}
function clearStreet() {
  set('line1'); set('line2');
}
function updateLocation() {
  S.changed = true;
  if (S.selected?.id) $('rememberCard').checked = false;
  refresh(); hint();
}
$('country').addEventListener('change', () => {
  for (const key of ['region','city','postalCode']) set(key);
  clearStreet();
  showLocation();
  updateLocation();
});
$('usFields').addEventListener('change',event => {
  if (event.target.id === 'usRegion') {
    fillCities(fillRegions(val('usRegion')));
    clearStreet();
  } else if (event.target.id === 'usCity') {
    const state = states.find(item => item.code === val('usRegion'));
    set('city',val('usCity'));
    fillPostalCodes(state?.cities.find(item => item.name === val('usCity')));
    clearStreet();
  } else set('postalCode',val('usPostalCode'));
  updateLocation();
});
click('toggleRegion',() => {
  const menu = $('usFields').hidden;
  showLocation(menu);
  refresh(); hint();
  $(menu ? 'usRegion' : 'region').focus();
});
function setAddress(address) {
  for (const key of addressKeys) set(key,address?.[key] || (key === 'country' ? 'PH' : ''));
  if (address?.country && !val('country')) {
    $('country').add(new Option(countryName(address.country) || address.country,address.country));
    set('country',address.country);
  }
  showLocation();
}
function selectCard(card) {
  clearCard();
  S.selected = card;
  if (card) {
    setAddress(card.billing);
    show('cardNumber',false); show('savedCard');
    txt('numberLabel',card.brand + ' 卡号');
    txt('cardName',maskedNumber(card.last4));
    set('expiry',card.expiry);
    $('expiry').readOnly = true;
    txt('chooseCard','更换卡片'); txt('cvcLabel','本次安全码');
    const legacy = card.id.startsWith('legacy-');
    txt('saveText',legacy ? '另存卡号和账单地址' : '记住卡号和账单地址');
    showUsage();
    $('rememberCard').checked = !legacy && card.id === S.last?.cardId;
  }
  refresh(); hint();
  if (S.step === 4) $(card ? 'cvc' : 'cardNumber').focus({ preventScroll:true });
}
function chooseCard() {
  const items = [];
  const cards = linkedCards();
  const paid = S.account?.plan && S.account.plan !== 'free';
  if (paid || cards.some(usage)) {
    items.push(create('p',S.account.email + (paid ? ' · 当前套餐 ' + planName(S.account.plan) : '') ,'accountLine'));
  }
  if (!cards.length) items.push(create('p','暂无已存卡片，请填写本人的卡片和发卡行登记地址。'));
  for (const card of cards) {
    const previous = usage(card);
    const expired = isExpired(card.expiry);
    const cb = () => { dismiss(); selectCard(card); };
    const item = button('',cb, 'picker' + (card.id === S.selected?.id ? ' chosen' : ''));
    const details = create('div');
    details.append(create('strong',cardTitle(card)),create('small',card.billing.name + ' · ' + card.expiry),
      create('small',cardAddress(card)));
    if (previous) details.append(create('small',previous.text,'usage'));
    const tag = expired ? '已过期' :
      previous?.confirmed ? '已核实订阅' : card.id === S.last?.cardId ? '上次使用' :
      previous ? '曾预填' : card.id.startsWith('legacy-') ? '旧版' : '选择';
    item.append(details,create('span',tag,'badge ' + (expired ? 'amber' : previous?.confirmed ? 'green' : 'blue')));
    item.disabled = expired;
    items.push(item);
  }
  items.push(button('＋ 使用新卡',() => { dismiss(); selectCard(null); S.changed = true; },'picker'));
  if (!S.legacyLoaded) items.push(button('读取旧版保存在这台 Mac 上的卡片',async () => {
    S.legacy = await ask('legacy');
    S.legacyLoaded = S.matchesLoaded = true;
    if (!S.legacy.length) { dialog('旧版卡片',create('p','没有找到旧版保存的卡片。'),button('返回选择',chooseCard)); return; }
    chooseCard();
  }));
  dialog('选择信用卡',...items);
  $('sheetContent').querySelector('.picker.chosen')?.focus();
}
click('chooseCard',chooseCard);
async function copyBilling(key) {
  const text = copyAddress(billing(),key);
  if (!text || (!key && !addressKeys.some(k => k !== 'country' && val(k)))) {
    return toast('这项账单信息还未填写');
  }
  await ask('copy',{text});
  toast('已复制' + (key ? labels[key] : '账单信息'));
}
click('copyAll', () => copyBilling());
all('[data-copy]').forEach(el => el.addEventListener('click',safe(event => {
  event.preventDefault();
  return copyBilling(el.dataset.copy);
})));
$('cardNumber').addEventListener('paste',event => {
  const raw = event.clipboardData?.getData('text/plain') || '';
  const digits = raw.replace(/[\s-]/g,'');
  // Let WebKit handle edits to a few digits, including a partial selection.
  if (!raw || /^\d{1,11}$/.test(digits)) return;
  event.preventDefault();
  if (S.selected || S.busy || S.awaiting || checkoutDone()) return;
  const parsed = /^\d{12,19}$/.test(digits) ? {cardNumber:formatCard(digits)} : parseCardText(raw);
  const number = parsed?.cardNumber.replace(/\D/g,'');
  if (!number || !passesLuhn(number)) {
    return status('未找到唯一有效的卡号，原资料已保留。请只粘贴一张卡。','error');
  }
  const previous = val('cardNumber').replace(/\D/g,'');
  if (previous && previous !== number) {
    set('expiry'); set('cvc'); set('name');
    $('rememberCard').checked = false;
  }
  hideCardDetails();
  set('cardNumber',parsed.cardNumber);
  if (parsed.expiry) set('expiry',parsed.expiry);
  if (parsed.cvc) set('cvc',parsed.cvc);
  if (parsed.billingName) set('name',parsed.billingName);
  S.changed = true;
  refresh(); hint();
  if (parsed.expiry || parsed.cvc || parsed.billingName) {
    toast('已拆分卡片资料，请核对填入的各项。');
  }
});
$('payment').addEventListener('input',event => {
  const el = event.target;
  if (el.tagName === 'SELECT') return;
  if (el.id === 'cardNumber') set(el.id,formatCard(el.value));
  if (el.id === 'expiry') set(el.id,formatExpiry(el.value));
  if (el.id === 'cvc') set(el.id,el.value.replace(/\D/g,''));
  if ((el.id === 'cardNumber' || el.id === 'cvc') && !el.value) hideCardDetails();
  if (S.selected?.id && addressKeys.includes(el.id)) $('rememberCard').checked = false;
  if (el.type !== 'checkbox') S.changed = true;
  el.removeAttribute('aria-invalid');
  refresh(); hint();
});
for (const code of countries) $('country').add(new Option(countryName(code),code));

async function loadAccountMatches() {
  if (!S.account || S.matchesLoaded || S.outcome || S.awaiting) return;
  const account = S.account;
  // Only verified matches can be restored. A missing legacy file must
  // not block working with the native vault or a new card.
  const matches = await ask('matchingCards').catch(() => null);
  if (S.account === account && Array.isArray(matches)) {
    S.legacy = matches;
    S.matchesLoaded = true;
  }
}
async function pricingNext() {
  const plan = S.plan;
  S.busy = 'load'; refresh();
  try {
    await ask('select',{plan});
    if (S.storage) await overview();
    await loadAccountMatches();
    if (!S.selected && !S.changed) {
      const previous = linkedCards().find(card => usage(card) && !isExpired(card.expiry));
      selectCard(previous || null);
    }
    goto(4);
  } finally {
    S.busy = ''; refresh(); hint();
    if (S.step === 4 && S.selected) $('cvc').focus({ preventScroll:true });
  }
}


let timer;
function watch(delay = 350) {
  clearTimeout(timer);
  const epoch = S.epoch;
  timer = setTimeout(async () => {
    try {
      const state = await ask('poll');
      if (epoch !== S.epoch) return;
      await handleState(state);
    } catch (error) {
      if (epoch === S.epoch) {
        S.busy = '';
        if (error.code === 'ACCOUNT_CHANGED') { clearIdentity(); goto(2); }
        refresh(); failure(error);
      }
    }
  }, delay);
}
async function handleState(state) {
  const mode = S.busy;
  updateEngineError(state.error);
  if (state.warning) toast(state.warning);
  switch (state.status) {
    case 'installing':
      status(state.message || '正在下载 Camoufox…','loading',safe(() => stop(1)),'取消');
      watch(700);
      return;
    case 'installed':
      S.busy = '';
      await boot();
      if (S.camoufox.ready) toast('Camoufox 已就绪');
      return;
    case 'install_error':
      S.busy = '';
      refresh(); failure(state.error);
      return;
    case 'testing':
      if (state.message && state.message !== S.testMessage) {
        S.testMessage = state.message;
        status(state.message,'loading',safe(() => stop(1)),'取消');
      }
      watch();
      return;
    case 'network_ok':
      S.busy = '';
      if (state.mode !== S.networkMode) {
        await stop(1);
        status('网络已变化，请重新选择环境。','error');
        return;
      }
      S.tested = true;
      $('connected').classList.toggle('local', state.mode === 'local');
      if (state.mode === 'local') {
        setNode(S.savedNode || {});
        S.networkOverrides = {};
        set('nodeRaw'); txt('nodePaste','粘贴并识别');
        txt('connected','本机环境');
        $('connected').title = '沿用当前系统网络设置';
        goto(2);
        $('token').focus({preventScroll:true});
        return;
      }
      if (state.forgotten) {
        S.useSaved = false;
        S.savedNode = null;
        $('password').placeholder = '请输入节点密码';
      }
      if (state.remembered) {
        const { password, ...safeNode } = networkData();
        S.savedNode = { ...safeNode, hasPassword:true };
        setNode(S.savedNode);
      }
      set('password'); set('nodeRaw');
      const route = state.route;
      txt('connected','代理环境已连接');
      $('connected').title = '测试出口 IP ' + state.exitIp + (route ? ' · ' + route.protocol.toUpperCase() +
        (route.relayMode === 'system' ? ' · 系统中继' : ' · 直连节点') +
        (route.dnsMode === 'local' ? ' · 本机解析' : ' · 节点解析') : '');
      goto(2);
      $('token').focus({preventScroll:true});
      return;
    case 'network_error':
      S.busy = ''; S.tested = false;
      refresh(); status(state.error.message,'error');
      return;
    case 'error':
    case 'account_changed':
    case 'idle': {
      const message = state.error?.message || (state.status === 'idle' ? '独立窗口已关闭，请重新验证账号。' : '当前账号已变化，请重新验证。');
      if (state.active) await ask('stop');
      S.busy = '';
      clearIdentity();
      if (!state.tested) S.tested = false;
      goto(S.tested ? 2 : 1);
      status(message,'error');
      return;
    }
    case 'checking_proxy':
    case 'checking_account':
    case 'starting':
    case 'verifying':
      if (state.message && state.message !== $('messageText').textContent) {
        status(state.message,'loading',safe(() => stop(2)),'取消');
      }
      watch();
      return;
    case 'awaiting_account':
      if (S.awaiting !== 'account' || S.busy) {
        S.busy = ''; S.active = true; S.awaiting = 'account';
        txt('waitTitle',state.message || '暂未确认登录账号');
        refresh();
        status('重新检查会使用当前窗口，无需再次粘贴 Token。');
        post('activate');
      }
      watch(1800);
      return;
    case 'awaiting_verification':
      S.busy = ''; S.active = true; S.awaiting = 'verification';
      txt('waitTitle','官网需要验证');
      refresh();
      status(S.step === 4
        ? '请在独立窗口中完成网站验证，然后重新核对账号和付款资料。'
        : '请在本次浏览器窗口中完成官网验证，再返回这里。','',safe(() => ask('focus')),'查看窗口');
      watch(1800);
      return;
    case 'authenticated':
      S.active = true;
      if ((mode === 'login' || mode === 'recheck') && !S.account) {
        S.busy = ''; S.awaiting = ''; S.account = state.account; S.last = state.last;
        const fromSettings = state.account.source === 'settings';
        S.plan = fromSettings ? '' : defaultPlan(state.account.plan,state.last?.plan);
        txt('accountEmail',state.account.email);
        $('accountEmail').title = state.account.email;
        txt('avatar',state.account.email.charAt(0).toUpperCase());
        txt('currentPlan',fromSettings ? '邮箱来自官网「设置 → 账户」，当前套餐未确认' :
          state.account.plan ? '当前套餐　' + planName(state.account.plan) : '当前套餐未确认，请以官网为准');
        // Keep the newly opened browser in front. The verified account
        // remains available here when the user returns to Session.
        refresh(); hint();
      } else if (mode === 'recheck') {
        S.busy = ''; S.awaiting = ''; refresh(); hint();
      }
      watch(1700);
      return;
    case 'checkout_ready':
    case 'checkout_attention':
    case 'checkout_open':
    case 'payment_action_required':
      S.busy = ''; S.awaiting = ''; S.active = true;
      if (S.outcome !== state.status || mode) {
        S.outcome = state.status;
        set('cvc');
        if (state.status === 'checkout_attention') {
          status((state.error?.message || '请在官网核对银行卡表单。') + (state.manual ? '' : ' 重新预填需再次输入安全码。'),'error',safe(() => ask('focus')),'查看窗口');
        } else {
          if (state.status === 'payment_action_required') S.outcome = 'checkout_open';
          set('cardNumber');
          if (!S.selected) {
            set('expiry');
            $('cardNumber').placeholder = '已清空卡号';
            $('expiry').placeholder = '已清空';
          }
          status(state.status === 'checkout_ready' ? '新银行卡资料已预填。请在官网核对金额并确认付款。' : '已打开新银行卡表单，请在官网填写并核对资料。','ok');
        }
        refresh();
      }
      watch(1800);
      return;
    default:
      if (state.status === 'preparing_checkout') status(state.message || '正在准备结账页…','loading');
      if (state.status === 'closing' && !S.busy) status('本次会话即将关闭…','loading');
      watch();
  }
}
async function runJob(mode, op, data = {}) {
  if (S.busy) return;
  const epoch = ++S.epoch;
  clearTimeout(timer);
  S.busy = mode;
  const testing = mode === 'test' || op === 'useLocalNetwork';
  if (testing) { S.tested = false; S.testMessage = ''; }
  if (mode === 'fill') S.outcome = '';
  refresh();
  status(mode === 'install' ? '正在准备安装 Camoufox…' : op === 'useLocalNetwork' ? '正在使用本机环境…' : testing ? '正在通过 Camoufox 测试节点…' : mode === 'fill' ? '正在打开所选个人套餐…' :
    mode === 'login' ? '正在打开 Camoufox 并核对官网账号…' : '正在验证官网账号…',
    'loading', mode === 'fill' ? null : safe(() => stop(testing || mode === 'install' ? 1 : 2)), '取消');
  try {
    const task = ask(op,data);
    data = null;
    if (mode === 'login') {
      ++tokenRevision;
      set('token');
      updateTokenFormat(true);
    }
    const state = await task;
    if (S.epoch !== epoch) return;
    if (mode === 'fill') set('cvc');
    if (mode === 'login') S.active = true;
    await handleState(state);
  } catch (error) {
    if (S.epoch !== epoch) return;
    S.busy = '';
    updateEngineError(error);
    if (mode === 'fill' && S.active) watch(1800);
    refresh(); failure(error);
  }
}
function fill() {
  const issue = paymentIssue();
  if (issue) return focusIssue(issue);
  return runJob('fill','fill',{
    cardId:S.selected?.id, card:cardData(), remember:$('rememberCard').checked,
  });
}
click('manual',() => confirmAction('在官网手动填写','打开所选套餐的结账页，自动切到「银行卡」的新卡表单。不会发送这里的卡号或账单信息。','打开新卡表单',() => runJob('fill','fill',{manual:true})));
async function stop(target) {
  ++S.epoch; clearTimeout(timer);
  S.busy = 'stop'; refresh(); status('正在关闭独立窗口并清理本次会话…','loading');
  try {
    await ask(target === 1 ? 'resetNetwork' : 'stop');
    if (target === 1) S.tested = false;
    clearIdentity();
    S.busy = '';
    goto(target);
  } catch (error) {
    S.busy = ''; refresh();
    status(error.message,'error', safe(() => stop(target)),'重新清理');
  }
}
function goBack(target) {
  if (S.busy) return;
  if (target !== 1 && (S.awaiting || checkoutDone())) target = 2;
  if (target === 1 || S.awaiting || checkoutDone()) {
    if (S.active) return confirmAction('结束本次会话？','将关闭本次独立窗口并清空临时资料。请先确认官网操作已完成。','结束会话',() => stop(target));
    return stop(target);
  }
  if (target < S.step) {
    set('cvc');
    S.outcome = '';
    goto(target);
  }
}
click('back',() => goBack(S.awaiting ? 2 : S.step - 1));
click('viewAccountWindow',() => ask('focus'));
click('changeNode',() => goBack(1));
click('changeAccount',() => confirmAction('切换账号？','会关闭本次窗口并清空临时付款资料。继续使用当前网络。','切换账号',() => stop(2)));
all('#steps button').forEach(el => el.onclick = safe(() => goBack(Number(el.dataset.step))));
click('next',async () => {
  if (S.busy) return;
  if (S.awaiting) return runJob('recheck','recheck');
  if (S.step === 1) {
    if (S.networkMode === 'local') return runJob('load','useLocalNetwork');
    if (val('nodeRaw')) { await parseNode(val('nodeRaw')); return; }
    return runJob('test','test',{mode:S.networkMode,config:networkData(),useSaved:S.useSaved,remember:$('rememberNode').checked});
  }
  if (S.step === 2) {
    if (S.account) return goto(3);
    const { token,data,error } = inspectDraft();
    if (error) { $('token').focus(); return failure(error); }
    // A pasted address may stop a mismatched login. It cannot supply the
    // account displayed by the app, unlock a card or substitute for the official session check.
    const email = data?.user?.email;
    const expectedEmail = typeof email === 'string' && email.length <= 254 &&
      /^[^\s@*•…]+@[^\s@*•…]+\.[^\s@*•…]+$/.test(email.trim()) ? email.trim() : undefined;
    return runJob('login','login',{token,expectedEmail});
  }
  if (S.step === 3) return pricingNext();
  if (checkoutDone()) return ask('focus');
  return fill();
});

async function overview() {
  const info = await ask('overview');
  S.cards = info.cards;
  S.last = info.last;
  const email = S.account?.email.trim().toLowerCase();
  S.visits = info.history.filter(item => email && item.email.trim().toLowerCase() === email);
  return info;
}
function reusableCard(item) {
  if (S.step !== 4 || S.busy || S.awaiting || checkoutDone() || !item.cardId ||
      S.account?.email.trim().toLowerCase() !== item.email.trim().toLowerCase()) return null;
  return [...S.cards,...S.legacy].find(card => card.id === item.cardId && !isExpired(card.expiry));
}
async function history() {
  await loadAccountMatches();
  const records = await ask('records');
  const rows = records.map(item => {
    const row = create('div',null,'historyRow');
    const text = create('div');
    const date = new Date(item.at * 1000).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
    const confirmed = item.source === 'subscription';
    text.append(create('strong',item.email),create('small',[date,item.plan ? planName(item.plan) : '',cardTitle(item)].filter(Boolean).join(' · ')),
      create('small',copyAddress(item.billing).split('\n').join(' · ')));
    const actions = create('div',null,'historyActions');
    actions.append(create('span',confirmed ? '旧版已订阅' : '成功预填','badge ' + (confirmed ? 'green' : 'blue')));
    if (reusableCard(item)) actions.append(button('带入资料',() => {
      const card = reusableCard(item);
      if (!card) return toast('这条记录已不可用，请重新选择卡片。');
      dismiss();
      selectCard(card);
    },'reuse'));
    row.append(text,actions);
    return row;
  });
  const tools = create('div',null,'recordTools');
  if (records.some(item => item.source === 'prefill')) {
    tools.append(button('清空预填记录',() => confirmAction('清空预填记录？','只清除本机预填记录和对应的账号关联。保留卡片、地址和旧版订阅记录。','清空记录',async () => {
      await ask('clearHistory');
      S.last = null; S.visits = [];
      if (S.step === 4) {
        $('rememberCard').checked = false;
        showUsage();
      }
      await history();
    },true),'danger'));
  }
  const resultText = create('p');
  resultText.setAttribute('role','status');
  resultText.hidden = true;
  const save = button('导出 JSON',async () => {
    resultText.hidden = true;
    $('sheetError')?.remove();
    save.disabled = true;
    try {
      const result = await ask('exportHistory');
      if (!result.cancelled) {
        resultText.textContent = '已导出 ' + result.profiles + ' 组资料，共 ' + result.count + ' 条记录';
        resultText.hidden = false;
      }
    } finally { save.disabled = false; }
  },'export');
  tools.append(save);
  dialog('账号关联记录',...(rows.length ? [
    create('p','预填成功不代表付款成功。导出包含以下账号和账单地址，卡号仅保留尾号。'),
    tools,resultText,...rows,
  ] : [create('p','暂无记录。勾选保存并成功预填后，下次会按账号带入卡片和账单地址。')]));
}
async function manageCards() {
  const info = await overview();
  const items = info.cards.map(card => {
    const row = create('div',null,'historyRow');
    const description = create('div');
    description.append(create('strong',cardTitle(card)),create('small',card.billing.name + ' · ' + card.expiry));
    row.append(description,button('移除',() => confirmAction('移除这张卡？','卡片、对应账单地址和预填记录都将从本地 JSON移除。','移除', async () => {
      await ask('removeCard',{id:card.id});
      await overview();
      if (S.selected?.id === card.id) selectCard(null);
      await manageCards();
    },true),'danger'));
    return row;
  });
  dialog('已存卡片',...(items.length ? items : [create('p','尚未保存卡片。填写新卡时可选择保存到本地 JSON。')]),button('返回设置',settings));
}
async function showReleases() {
  await ask('openReleases');
  toast('已在默认浏览器打开 GitHub 版本页面。');
}
function settings() {
  const cpu = S.camoufox.arch === 'x86_64' ? ' · Intel' : S.camoufox.arch === 'arm64' ? ' · Apple 芯片' : '';
  const items = [
    create('div', 'Session · 个人订阅' + ($('preview').hidden ? ' ' + S.version : ' · 开发预览') + cpu),
    create('p','Camoufox ' + S.camoufox.version + (S.camoufox.ready ? ' 已就绪。' : ' 尚未就绪。') + '启用浏览器自带的指纹保护，关闭 WebRTC。结束会话后清理临时浏览数据。'),
    create('p','本机环境沿用系统网络设置。代理环境只通过指定节点连接，失败时不会自动切换到本机环境。'),
    create('p','勾选保存后，节点密码、完整卡号和账单等资料会明文存入 ~/.config/chatgpt-session-launcher/personal-v2/profiles.json。登录凭证和安全码不会写入。'),
    button('管理已存卡片',manageCards,'picker'),
    button('在 GitHub 查看新版本',showReleases,'picker'),
  ];
  if (S.savedNode) items.push(button('忘记已保存节点', () => confirmAction('忘记已保存节点？','删除本地 JSON 中的节点信息，不影响正在使用的连接。','忘记节点',async () => {
    await ask('forgetNode');
    if (S.useSaved) setNode();
    S.savedNode = null;
    refresh(); hint(); toast('已忘记节点');
  },true),'picker'));
  if (S.step === 1 && S.networkMode !== 'local') items.push(button('网络高级设置',() => {
    dismiss(); if ($('advancedFields').hidden) $('advanced').click();
  },'picker'));
  if (S.active) items.push(button('结束本次会话',() => confirmAction('结束本次会话？','将关闭独立窗口并清理临时资料。','结束会话',() => stop(2)), 'danger'));
  dialog('设置',...items);
}
click('history',history);
click('settings',settings);
window.sessionMenu = safe(name => {
  if (name === 'releases') return showReleases();
  if (name === 'history') return history();
  if (name === 'settings') settings();
});
window.sessionFocused = () => { if (!S.busy && S.active && !$('sheet').open) watch(100); };
window.sessionClose = () => {
  if (S.busy === 'stop') return;
  const close = () => {
    ++S.epoch; clearTimeout(timer); clearIdentity(); setNode(); set('nodeRaw');
    S.busy = 'stop'; refresh(); status('正在清理本次会话…','loading');
    post('close');
  };
  if (S.busy === 'install') {
    confirmAction('停止安装并退出？','已下载的临时文件会被清理。','停止并退出',close);
  } else if (S.active || S.busy || val('token') || val('password')) {
    confirmAction('退出 Session？','本次独立窗口会关闭。请先确认官网操作已完成，未保存的输入将被清空。','退出',close);
  } else close();
};
$('bar').addEventListener('mousedown',e => { if (e.button === 0 && !e.target.closest('button')) post('drag'); });
document.addEventListener('keydown', e => {
  if ($('sheet').open || S.busy || e.isComposing || e.key !== 'Enter' || e.target.closest('button,select')) return;
  if (e.target.matches('textarea') && !e.metaKey && !e.ctrlKey) return;
  e.preventDefault();
  if (e.target.id === 'nodeRaw' && val('nodeRaw')) return $('nodePaste').click();
  if (!$('next').disabled) $('next').click();
});
async function boot(first = false) {
  try {
    const result = await ask('boot');
    S.camoufox = result.camoufox;
    S.storage = result.storage;
    S.ready = true;
    S.version = result.version ?? '';
    show('preview',!!result.preview);
    S.savedNode = result.node;
    if (first && result.node) setNode(result.node);
    refresh(); hint();
    if (!S.storage) toast('本地 JSON 无法读取，本次无法保存资料');
  } catch (error) {
    status(error.message,'error',() => boot(first),'重新连接');
  }
}
click('engineCheck',() => boot());
click('installEngine',() => {
  if (S.busy || S.step !== 1 || S.camoufox.ready) return;
  confirmAction('安装 Camoufox？','从 GitHub 下载约 1.3 GB 的官方内核，校验后解压到本机缓存。安装时需要 4.5 GB 可用空间，安装后约占 2.5 GB。下载使用系统网络，与节点设置无关。','下载并安装',() => runJob('install','installCamoufox'));
});
clearCard();
goto(1);
await boot(true);
