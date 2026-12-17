import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from './errors.js';
import { proTiers } from './checkout-config.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';

const stripeOrigins = ['https://js.stripe.com', 'https://checkout.stripe.com', 'https://cdn.platform.openai.com'];
const hostedOrigins = ['https://pay.openai.com', 'https://checkout.stripe.com'];
const currentPlanName = /^(?:Your current plan|Current plan|(?:您|你)(?:当前的|的当前)(?:套餐|方案)|当前(?:套餐|方案))$/i;
const managePlanName = /^(?:Manage (?:your )?(?:subscription|plan)|管理(?:我的|当前)?(?:订阅|套餐|方案))$/i;
const allPlansName = /^(View all plans|See all plans|查看所有套餐|查看全部套餐)$/i;
const tierLabel = tier => `(?:US\\$|USD\\s*|\\$)?\\s*${tier}(?:\\.00)?(?:\\s*USD)?(?:\\s*/\\s*(?:mo(?:nth)?|月))?`;
const proTierTitle = tier => `Pro\\s+${tierLabel(tier)}`;
const anyTier = `(?:${proTiers.join('|')})`;
const freeTitle = '(?:Free(?: plan)?|免费版?)';
// The official card puts the recommendation badge inside the accessible heading.
const titlePattern = name => new RegExp(`^(?:ChatGPT\\s+)?(?:${name})(?:\\s*(?:推荐|Recommended))?$`, 'i');
const planTitle = titlePattern(`${freeTitle}|Go|Plus|Pro|Business|Enterprise|Edu|${proTierTitle(anyTier)}`);
const tierMenuName = /^(?:(?:View|See|Choose|Select) (?:all |a )?(?:Pro )?(?:tiers?|options)|(?:查看|展开|选择)(?:全部|所有)?\s*(?:Pro\s*)?(?:档位|档次|版本))$/i;
const confirmationName = /^(Subscribe(?:\s.*)?|Pay(?:\s.*)?|Confirm (?:subscription|payment|and subscribe)|Start (?:subscription|free trial)|Upgrade to (?:ChatGPT\s+)?(?:Go|Plus|Pro(?:\s+(?:100|200|500))?)|升级(?:至|到)\s*(?:ChatGPT\s*)?(?:Go|Plus|Pro(?:\s*(?:100|200|500))?)|订阅(?:.*)?|确认订阅|确认支付|开始免费试用|支付(?:.*)?)$/i;
const cardPaymentName = /^(?:(?:New|Add(?: new)?|Use(?: a)? new)\s+)?(?:Card|Credit card|Credit or debit card|Debit or credit card)(?:\s+payment)?$|^(?:使用|添加|新增|新)?(?:银行卡|信用卡|信用卡或借记卡|借记卡或信用卡|信用卡\/借记卡|借记卡\/信用卡)(?:付款|支付)?$/i;
const manualAddressName = /^(?:Enter (?:the |your )?(?:billing )?address manually|手动(?:输入|填写)(?:账单)?地址)$/i;

const fields = {
  country: ['select[id="billingAddress-countryInput"], select[name="billingAddressCountry"]', 'select[name="country"][autocomplete~="billing"]', 'select[autocomplete~="country"]'],
  name: ['input[id="billingAddress-nameInput"], input[name="billingName"]', 'input[autocomplete~="billing"][autocomplete~="name"]', 'input[autocomplete~="name"]', 'input[autocomplete~="cc-name"]'],
  email: ['input[name="email"][type="email"]', 'input[autocomplete~="email"]'],
  line1: ['input[name="billingAddressLine1"], input[name="addressLine1"]', 'input[autocomplete~="address-line1"]'],
  line2: ['input[name="billingAddressLine2"], input[name="addressLine2"]', 'input[autocomplete~="address-line2"]'],
  streetAddress: ['textarea[autocomplete~="street-address"]'],
  city: ['input[name="billingAddressCity"], input[name="locality"]', 'input[autocomplete~="address-level2"]'],
  region: ['select[name="billingAddressState"], select[name="administrativeArea"]', 'select[autocomplete~="address-level1"]', 'input[autocomplete~="address-level1"]'],
  postalCode: ['input[name="billingPostalCode"], input[name="billingAddressPostalCode"], input[name="postalCode"], input[name="postal"]', 'input[data-elements-stable-field-name="postalCode"]', 'input[autocomplete~="postal-code"]'],
  cardNumber: ['input[autocomplete~="cc-number"]', 'input[name="cardNumber"], input[name="cardnumber"], input[name="number"]', 'input[data-elements-stable-field-name="cardNumber"]'],
  cardholder: ['input[autocomplete~="cc-name"]'],
  expiry: ['input[autocomplete~="cc-exp"]', 'input[name="cardExpiry"], input[name="exp-date"], input[name="expiry"]', 'input[data-elements-stable-field-name="cardExpiry"]'],
  expiryMonth: ['input[autocomplete~="cc-exp-month"], select[autocomplete~="cc-exp-month"]'],
  expiryYear: ['input[autocomplete~="cc-exp-year"], select[autocomplete~="cc-exp-year"]'],
  cvc: ['input[autocomplete~="cc-csc"]', 'input[name="cardCvc"], input[name="cvc"]', 'input[data-elements-stable-field-name="cardCvc"]'],
};

const usStateNames = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};
const englishRegions = new Intl.DisplayNames(['en'], { type: 'region' });
const fieldNames = {
  country: '国家或地区', name: '持卡人姓名', email: '账单邮箱', line1: '街道地址', line2: '地址补充',
  streetAddress: '街道地址', city: '城市', region: '州或省', postalCode: '邮政编码', cardNumber: '信用卡号', cardholder: '持卡人姓名',
  expiry: '有效期', expiryMonth: '有效月份', expiryYear: '有效年份', cvc: '安全码',
};

function attention(message) {
  return new AppError('CHECKOUT_ATTENTION', message);
}

function allowedPage(page, origin) {
  try {
    const url = new URL(page.url());
    return url.origin === origin || hostedOrigins.includes(url.origin) && url.pathname.startsWith('/c/pay/');
  } catch { return false; }
}

function trustedFrame(frame, origin, frameOrigins) {
  for (let current = frame; current; current = current.parentFrame()) {
    try {
      const frameOrigin = new URL(current.url()).origin;
      if (frameOrigin !== origin && !hostedOrigins.includes(frameOrigin) && !frameOrigins.includes(frameOrigin)) return false;
    } catch { return false; }
  }
  return true;
}

async function visibleControls(locator) {
  const controls = [];
  for (const control of await locator.all()) if (await control.isVisible()) controls.push(control);
  return controls;
}

async function confirmationControls(page, { origin, frameOrigins }) {
  const controls = [];
  for (const frame of page.frames()) {
    if (trustedFrame(frame, origin, frameOrigins)) controls.push(...await visibleControls(frame.getByRole('button', { name: confirmationName })));
  }
  return controls;
}

function pricingLocation(url, origin) {
  return url.origin === origin && (url.pathname === '/' && (
    url.hash === '#pricing' ||
    !url.hash && (url.searchParams.get('cta_tab') === 'personal' || url.searchParams.has('startup_account_refresh') || url.searchParams.has('refresh_account'))
  ) || /^\/(?:[a-z]{2}(?:-[a-z0-9]{2,8})*\/)?pricing\/?$/i.test(url.pathname));
}

function planControls(scope, name) {
  return scope.getByRole('button', { name }).or(scope.getByRole('link', { name })).filter({ visible: true });
}

// Prefer accessible headings. Some pricing cards render their title as ordinary text.
function planTitles(scope, name) {
  const headings = scope.getByRole('heading', { name });
  const interactive = 'a,button,[role="radio"],[role="tab"],[role="button"],[role="link"]';
  const heading = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
  const labels = scope.getByText(name).and(scope.locator(
    `:is(span,div,p,strong,b,legend):not(${interactive},${heading}):not(:is(${interactive},${heading}) *)`,
  ));
  return headings.or(labels).filter({ visible: true });
}

const planWords = { free: '(?:free|免费版?)', go: 'go', plus: 'plus', pro: 'pro', business: 'business', enterprise: 'enterprise', edu: 'edu' };
const boundedWord = word => `(?<![A-Za-z0-9])(?:${word})(?![A-Za-z0-9])`;
const planWord = new RegExp(boundedWord(Object.values(planWords).join('|')), 'i');

function planIdsInText(text) {
  // Inline badges sometimes have no separating space in the accessible name.
  const label = text.replace(/(?:推荐|Recommended)$/i, '').trim();
  const ids = Object.entries(planWords).filter(([, word]) => new RegExp(boundedWord(word), 'i').test(label)).map(([id]) => id);
  if (ids.includes('pro')) {
    const tiers = proTiers.filter(tier => new RegExp(boundedWord(tierLabel(tier)), 'i').test(label));
    if (tiers.length) return [...ids.filter(id => id !== 'pro'), ...tiers];
  }
  return ids;
}

function headingPlanIds(label, firstPart = '') {
  const ids = planIdsInText(label);
  if (ids.length !== 1 || !['free', 'go'].includes(ids[0])) return ids;
  // "go" and "free" are also everyday words. A named plan, a title leaf, or an explicit plan qualifier distinguishes them.
  const word = ids[0] === 'free' ? freeTitle : 'Go';
  const contextual = new RegExp(`(?:\\bChatGPT\\s+${word}\\b|\\b${word}\\s+(?:plan|tier|membership)\\b|${word}\\s*(?:个人)?(?:套餐|方案)|免费版)`, 'i');
  return titlePattern(word).test(label.trim()) || titlePattern(word).test(firstPart.trim()) || contextual.test(label) ? ids : [];
}

function headingText(element) {
  const parts = [...element.childNodes].map(n => n.nodeType === 3 ? n.textContent : n.innerText).filter(t => t?.trim());
  const source = element.getAttribute('aria-label') || parts.join(' ');
  return [source, parts[0] || ''];
}

function planMatches(identifier, plan) {
  return identifier === plan || identifier === 'pro' && proTiers.includes(plan);
}

function elementLabel(element) {
  const referenced = (element.getAttribute('aria-labelledby') || '').split(/\s+/)
    .map(id => id && element.ownerDocument.getElementById(id)?.textContent).filter(Boolean).join(' ');
  const text = element.innerText || element.textContent || '';
  // Keep sibling spans apart even when their visual layout is produced entirely with CSS.
  const children = [...element.childNodes].map(node => node.nodeType === 3 ? node.textContent : node.innerText).filter(Boolean).join(' ');
  return [element.getAttribute('aria-label'), referenced, children || text].filter(Boolean).join(' ');
}

async function planCard(scope, id) {
  const family = proTiers.includes(id) ? 'pro' : id;
  const wrapper = scope.locator(`[data-testid="${id}-pricing-modal-column-wrapper"]`).filter({ visible: true });
  if (await wrapper.count() > 1) throw attention('官方套餐页面出现重复选项，请在浏览器中核对。');
  if (await wrapper.count() === 1) {
    for (const heading of await wrapper.getByRole('heading').all()) {
      const ids = headingPlanIds(...await heading.evaluate(headingText));
      if (ids.some(label => !planMatches(label, id) && !(id === 'pro' && proTiers.includes(label)))) {
        throw attention('套餐卡片的标题与标识不一致，请在官方页面核对。');
      }
    }
    return wrapper;
  }
  const exact = id === 'free' ? freeTitle : proTiers.includes(id) ? proTierTitle(id) : id;
  const labels = planTitles(scope, titlePattern(exact));
  const titles = await labels.all();
  // Scope keyword matching to semantic headings. A feature list can mention other plans.
  const headings = scope.getByRole('heading', { name: new RegExp(boundedWord(planWords[family]), 'i') }).filter({ visible: true });
  for (const heading of await headings.all()) {
    if (await heading.and(labels).count()) continue;
    const ids = headingPlanIds(...await heading.evaluate(headingText));
    if (ids.length === 1 && ids[0] === id) titles.push(heading);
  }
  if (!titles.length) return null;
  if (titles.length !== 1) throw attention('官方套餐页面出现重复选项，请在浏览器中核对。');
  const card = titles[0].locator('xpath=ancestor::*[not(self::body or self::html) and (.//button[not(@role="radio")] or .//a[@href] or .//*[@role="button" or @role="link"] or self::article or self::section)][1]');
  if (!await card.count()) return null;
  const cardTitles = planTitles(card, planTitle).or(card.getByRole('heading', { name: planWord }));
  if (await cardTitles.count() !== 1) return null;
  return card;
}

function currentPlanMarkers(card) {
  return card.getByText(currentPlanName).or(planControls(card, currentPlanName)).filter({ visible: true });
}

async function currentPlan(card) {
  return await currentPlanMarkers(card).count() > 0;
}

async function clickPricingControl(page, control, options, { entry = false, plan, navigateHref = false } = {}) {
  options.guard();
  if (!pricingLocation(new URL(page.url()), options.origin)) throw attention('套餐页面地址已变化，请在官方页面继续。');
  const handle = await control.elementHandle({ timeout: options.timeout });
  try {
    const action = await handle.evaluate(node => {
      const link = node.closest('a[href]');
      return {
        href: link?.href ?? null,
        download: link?.hasAttribute('download'),
        submits: Boolean(node.form && ['submit', 'image'].includes(node.type)),
      };
    });
    if (action.submits || action.download) throw attention('无法确认这是套餐选择入口，请在官方页面继续。');
    if (action.href) {
      const destination = new URL(action.href);
      const samePricing = !entry && pricingLocation(destination, options.origin);
      const trustedCheckout = entry && checkoutEntryLink(destination, options.origin);
      if ((!samePricing && !trustedCheckout) || destination.username || destination.password || conflictsWithPlan(destination, plan)) {
        throw attention('套餐链接未指向可核对的官方入口，请在浏览器中继续。');
      }
      if (navigateHref && checkoutPlanIds(destination).includes(plan)) {
        options.guard();
        // Follow this visible link's actual destination, without running an unrecognized element's click handler.
        await page.goto(action.href, { waitUntil: 'domcontentloaded', timeout: options.timeout });
        return;
      }
    }
    if (navigateHref) throw attention('套餐链接目标已经变化，请在官方页面核对。');
    options.guard();
    await handle.click({ timeout: options.timeout });
  } finally { await handle.dispose(); }
}

function checkoutLocation(url, origin) {
  return url.origin === origin && /^\/checkout(?:\/|$)/.test(url.pathname) ||
    hostedOrigins.includes(url.origin) && url.pathname.startsWith('/c/pay/');
}

function normalizedPlanId(value) {
  const id = value.trim().toLowerCase().replace(/^chatgpt[ _-]+/, '').replace(/^pro[ _-]+(?=\d)/, '');
  return id === 'pro' || findSubscriptionPlan(id) ? id : 'unknown';
}

function checkoutPlanIds(url) {
  const ids = ['plan', 'plan_id', 'plan_type', 'plan_name'].flatMap(key => url.searchParams.getAll(key).map(normalizedPlanId));
  const pathPlan = url.pathname.match(/^\/checkout\/([^/]+)\/?$/i);
  if (pathPlan) {
    const id = normalizedPlanId(pathPlan[1]);
    // A checkout session ID can be opaque. Only a known plan slug identifies a plan here.
    if (id !== 'unknown') ids.push(id);
  }
  for (const tier of url.searchParams.getAll('pro_tier').concat(ids.includes('pro') ? url.searchParams.getAll('tier') : [])) {
    ids.push(proTiers.includes(tier) ? tier : 'unknown');
  }
  return [...new Set(ids)];
}

function checkoutEntryLink(url, origin) {
  if (url.username || url.password || !checkoutLocation(url, origin)) return false;
  const terminalAction = /(?:^|[\/_-])(?:confirm|submit|charge|manage|cancel|payment-method|update)(?:[\/_-]|$)/i;
  return !terminalAction.test(url.pathname) && !['action', 'intent'].some(key => url.searchParams.getAll(key).some(value => terminalAction.test(value)));
}

function conflictsWithPlan(url, plan) {
  return plan && checkoutPlanIds(url).some(identifier => !planMatches(identifier, plan));
}

async function checkVisibleSubscription(scope) {
  const markers = currentPlanMarkers(scope);
  const markerCount = await markers.count();
  const hasManagement = await planControls(scope, managePlanName).count() > 0;
  if (!markerCount && !hasManagement) return;
  const free = markerCount && await planCard(scope, 'free');
  const isFree = free && await currentPlanMarkers(free).count() === markerCount;
  if (isFree && !hasManagement) return 'free';
  for (const name of ['go', 'plus', 'pro', ...proTiers, 'business', 'enterprise', 'edu']) {
    const card = await planCard(scope, name);
    if (card && (await currentPlan(card) || hasManagement && await planControls(card, managePlanName).count())) {
      const title = proTiers.includes(name) ? `Pro ${name}` : name[0].toUpperCase() + name.slice(1);
      throw attention(`当前账号已订阅 ${title}，请在官方页面处理套餐变更。`);
    }
  }
  if (isFree) return 'free';
  if (!markerCount) return;
  throw attention('无法核对账号当前套餐，请在官方页面处理套餐变更。');
}

function tierSwitch(card, tier) {
  const name = new RegExp(`^(?:Pro\\s+)?${tierLabel(tier)}$`, 'i');
  return card.getByRole('radio', { name })
    .or(card.getByRole('tab', { name }).and(card.locator('[aria-selected]')))
    .or(card.getByRole('button', { name }).and(card.locator('[aria-pressed]'))).filter({ visible: true });
}

async function tierSelected(control) {
  return control.evaluate(element => element.checked === true ||
    ['aria-checked', 'aria-selected', 'aria-pressed'].some(attribute => element.getAttribute(attribute) === 'true'));
}

async function checkProTiers(page, card, requestedTier, options) {
  if (!card) return;
  // The Pro card can reveal a current subscription only when that visible tier is selected.
  let originalTier;
  for (const tier of proTiers) {
    const control = tierSwitch(card, tier);
    const count = await control.count();
    if (!count) continue;
    if (count > 1) throw attention('官方 Pro 档位不唯一，请在浏览器中核对。');
    if (!originalTier && await tierSelected(control)) originalTier = tier;
    await clickPricingControl(page, control, options);
    if (await currentPlan(card)) throw attention(`当前账号已订阅 Pro ${tier}，请在官方页面处理套餐变更。`);
  }
  const tier = requestedTier || originalTier;
  if (!tier) return;
  const control = tierSwitch(card, tier);
  if (await control.count() !== 1) throw attention(`未能确认所选 Pro ${tier} 档位，请在浏览器中核对。`);
  if (!await tierSelected(control)) await clickPricingControl(page, control, options);
  if (!await tierSelected(control)) throw attention('官方页面尚未确认所选 Pro 档位，请在浏览器中核对。');
}

// Only navigational actions are eligible. Payment confirmations and account-management controls are never candidates.
const offerName = `(?:ChatGPT\\s*)?(?:Go|Plus|Pro(?:\\s+${tierLabel(anyTier)})?)`;
const entryName = new RegExp(`^(?:(?:Get|Try|Choose|Select|Upgrade to|Get started with)\\s+(?:the\\s+)?${offerName}(?:\\s+plan)?|(?:立即)?(?:升级(?:至|到|为)?|获取|选择|试用|订阅|开始使用)\\s*${offerName}(?:\\s*(?:版本|套餐|方案))?|立即体验|开始使用|继续|下一步|Get started|Try now|Continue|Choose plan|Select plan)$`, 'i');

async function entrySignals(control) {
  const name = await control.evaluate(elementLabel);
  const { href, owner, headings, formAction, paymentForm } = await control.evaluate(node => {
    const anchor = node.closest('a[href]');
    const wrapper = node.closest('[data-testid$="-pricing-modal-column-wrapper"]');
    const floor = wrapper || node.closest('article,section,[role="dialog"]');
    let headings = [];
    for (let group = node.parentElement; group && !group.matches('main,body,html'); group = group.parentElement) {
      const visible = [...group.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')].filter(h => h.getClientRects().length);
      if (visible.length) {
        headings = visible.map(h => {
          const parts = [...h.childNodes].map(n => n.nodeType === 3 ? n.textContent : n.innerText).filter(t => t?.trim());
          return [h.getAttribute('aria-label') || parts.join(' '), parts[0] || ''];
        });
        break;
      }
      if (group === floor) break;
    }
    const form = node.closest('form, [role="form"]');
    const paymentForm = Boolean(form?.querySelector('input[autocomplete*="cc-"], input[name="cardNumber"], iframe[src*="stripe.com"]'));
    return { href: anchor?.href, owner: wrapper?.getAttribute('data-testid')?.split('-')[0], headings, formAction: Boolean(form), paymentForm };
  });
  const forbidden = /\b(?:manage|cancel|confirm|submit|payment|pay|charge|unsubscribe|place order|current plan)\b|管理|取消|确认|提交|付款|支付|下单|当前套餐/i;
  const unsafe = paymentForm || forbidden.test([name, ...headings.flat()].join(' '));
  const finalLabel = /\bsubscribe\b|完成订购|complete order|^(?:(?:立即)?订阅\s*)+$/i.test(name.trim());
  return { href, unsafe, formAction, finalLabel, ids: [...planIdsInText(name), ...headings.flatMap(parts => headingPlanIds(...parts)), ...(owner && Object.hasOwn(planWords, owner) ? [owner] : [])] };
}

async function findPlanEntry(scope, card, selected, options) {
  const named = planControls(scope, entryName);
  const renderedLinks = scope.getByRole('link').and(scope.locator('a[href*="checkout" i], a[href*="/c/pay/"]')).filter({ visible: true });
  const actions = named.or(renderedLinks);
  const candidates = [];
  for (const control of await actions.all()) {
    const inCard = card && await control.and(card.locator('a,button,[role="link"],[role="button"]')).count() === 1;
    const recognized = await control.and(named).count() === 1;
    const { href, unsafe, formAction, finalLabel, ids } = await entrySignals(control);
    if (unsafe || await control.getAttribute('aria-expanded') !== null) continue;
    const url = href && new URL(href);
    const trusted = url && checkoutEntryLink(url, options.origin);
    const linkIds = trusted ? checkoutPlanIds(url) : [];
    // 'Continue' can belong to many workflows. Only a visible trusted link naming the chosen plan can qualify.
    const generic = planControls(scope, /^(?:继续|下一步|Continue)$/i);
    const navigateHref = !recognized || await control.and(generic).count() === 1;
    if (navigateHref && (!trusted || formAction || finalLabel || !linkIds.length)) continue;
    ids.push(...linkIds);
    // A generic Pro CTA may be reused by several tier cards. Only explicit tier evidence or card membership identifies one.
    if (!inCard && !ids.includes(selected.id)) continue;
    if (ids.some(id => !planMatches(id, selected.id))) {
      // Other explicitly named Pro tiers can coexist inside the same Pro card.
      if (proTiers.includes(selected.id) && !ids.includes(selected.id) && ids.every(id => id === 'pro' || proTiers.includes(id))) continue;
      throw attention(`未显示 ${selected.name} 的一致标识，套餐标题、按钮或链接相互冲突，请在官方页面核对。`);
    }
    if (url && !trusted) throw attention('套餐链接未指向可核对的官方入口，请在浏览器中继续。');
    if (navigateHref && !linkIds.includes(selected.id)) continue;
    if (await control.isEnabled()) candidates.push({ control, exact: ids.includes(selected.id), navigateHref });
  }
  if (candidates.length > 1) throw attention(`发现多个 ${selected.name} 入口，请在官方页面核对。`);
  return candidates[0];
}

async function choosePlan(page, selected, options) {
  const tier = proTiers.includes(selected.id) ? selected.id : null;
  const deadline = Date.now() + options.timeout;
  let expanded = false;
  let tierMenuOpened = false;
  let foundCard = false;
  let waitingForTier = false;
  do {
    options.guard();
    if (!pricingLocation(new URL(page.url()), options.origin)) throw attention('套餐页面地址已变化，请在官方页面继续。');
    const dialogs = page.getByRole('dialog').filter({ visible: true });
    if (await dialogs.count() > 1) throw attention('页面出现多个弹窗，请先在官方页面核对。');
    const scope = await dialogs.count() === 1 ? dialogs : page.locator('body');
    const allPlans = planControls(scope, allPlansName);
    if (!expanded && await allPlans.count() === 1) {
      await clickPricingControl(page, allPlans, options);
      expanded = true;
      continue;
    }
    const explicitCard = await planCard(scope, selected.id);
    const card = explicitCard || (tier && await planCard(scope, 'pro'));
    foundCard ||= Boolean(card);
    if (card && await currentPlan(card)) await checkVisibleSubscription(scope);
    const entry = await findPlanEntry(scope, card, selected, options);
    const requiredTier = tier && !explicitCard && !entry?.exact ? tier : null;
    waitingForTier = requiredTier && (!card || !await tierSwitch(card, requiredTier).count());
    if (waitingForTier && card && !tierMenuOpened) {
      const menu = planControls(card, tierMenuName).or(planControls(card, entryName).and(card.locator('[aria-expanded="false"][aria-controls]')));
      if (await menu.count() === 1) {
        await checkVisibleSubscription(scope);
        await clickPricingControl(page, menu, options);
        tierMenuOpened = true;
        continue;
      }
    }
    if (entry && !waitingForTier) {
      const current = await checkVisibleSubscription(scope);
      if (current !== 'free' || requiredTier) {
        await checkProTiers(page, await planCard(scope, 'pro'), requiredTier, options);
        const checked = await findPlanEntry(scope, card, selected, options);
        if (!checked) throw attention('套餐入口在选择过程中已变化，请在官方页面核对。');
        return checked;
      }
      return entry;
    }
    await delay(100);
  } while (Date.now() < deadline);
  if (waitingForTier && foundCard) throw attention(`官方套餐页未显示 Pro ${selected.id} 档位，请在浏览器中核对。`);
  if (!foundCard) throw attention(`当前账号或地区未显示 ${selected.name}，请在官方页面查看可用套餐。`);
  throw attention(`未能确认 ${selected.name} 新订阅结账入口，请在官方页面继续。`);
}

async function checkoutPage(context, source, previousPages, options, plan) {
  const { origin, timeout, guard } = options;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    guard();
    for (const page of context.pages()) {
      if (page.isClosed() || !allowedPage(page, origin)) continue;
      if (page !== source && (previousPages.has(page) || await page.opener() !== source)) continue;
      const url = new URL(page.url());
      if (conflictsWithPlan(url, plan)) throw attention('结账页面显示了不同的套餐，请在官方页面核对。');
      if (checkoutLocation(url, origin)) return page;
      // Inline checkout needs actual payment UI; a pricing CTA can have the same name as a final confirmation.
      if (pricingLocation(url, origin) && (await confirmationControls(page, options)).length === 1) {
        if (await planTitles(page, planTitle).count()) continue;
        for (const frame of page.frames()) {
          if (trustedFrame(frame, origin, options.frameOrigins) &&
              await frame.locator('input[autocomplete~="cc-number"], input[name="cardNumber"]').filter({ visible: true }).count()) return page;
        }
      }
    }
    await delay(100);
  }
  throw attention('结账页面尚未就绪，请在浏览器中完成页面验证后重试。');
}

export async function openPlanCheckout(context, plan, {
  origin = 'https://chatgpt.com', timeout = 30000, frameOrigins = stripeOrigins, guard = () => {}, reuseInitialPricingPage = false,
} = {}) {
  const selected = findSubscriptionPlan(plan);
  if (!selected?.checkout) throw attention('所选套餐需要在官方页面继续办理。');
  const options = { origin, timeout, frameOrigins, guard };
  try {
    const pages = context.pages().filter(page => !page.isClosed());
    if (reuseInitialPricingPage) {
      const existingCheckout = pages.find(page => {
        if (!allowedPage(page, origin)) return false;
        const pageUrl = new URL(page.url());
        return checkoutEntryLink(pageUrl, origin) && !conflictsWithPlan(pageUrl, plan);
      });
      if (existingCheckout) return existingCheckout;
    }
    const source = pages.find(page => new URL(page.url()).origin === origin) || pages.find(page => allowedPage(page, origin));
    if (!source) throw attention('请先完成 ChatGPT 登录。');
    guard();
    const targetUrl = new URL(selected.path, origin);
    const url = targetUrl.href;
    const navigation = { waitUntil: 'domcontentloaded', timeout };
    const currentUrl = new URL(source.url());
    if (reuseInitialPricingPage && checkoutEntryLink(currentUrl, origin) && !conflictsWithPlan(currentUrl, plan)) {
      return source;
    }
    let alreadyOnTarget = reuseInitialPricingPage && pricingLocation(currentUrl, origin) &&
      currentUrl.searchParams.get('highlight_plan') === targetUrl.searchParams.get('highlight_plan');
    if (alreadyOnTarget && targetUrl.hash && currentUrl.hash !== targetUrl.hash) {
      // A challenge redirect can drop #pricing without opening the pricing modal.
      alreadyOnTarget = await source.getByRole('dialog').filter({ visible: true }).count() > 0 ||
        await planTitles(source, planTitle).count() > 0;
    }
    if (!alreadyOnTarget) {
      const sameDocument = currentUrl.origin === targetUrl.origin &&
        currentUrl.pathname === targetUrl.pathname &&
        currentUrl.search === targetUrl.search;
      if (source.url() === url) await source.reload(navigation);
      else {
        await source.goto(url, navigation);
        if (sameDocument) await source.reload(navigation);
      }
    }
    const entry = await choosePlan(source, selected, options);
    const previousPages = new Set(context.pages());
    await clickPricingControl(source, entry.control, options, { entry: true, plan, navigateHref: entry.navigateHref });
    return await checkoutPage(context, source, previousPages, options, plan);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw attention(`未能打开 ${selected.name} 结账页，请在官方页面核对套餐。`);
  }
}

function syncCheckoutTarget(page, target, origin) {
  if (!page || page !== target.page || page.isClosed() || !allowedPage(page, origin)) return false;
  const current = new URL(page.url());
  if (current.username || current.password || conflictsWithPlan(current, target.plan)) return false;
  if (current.href === target.url) return true;
  if (target.formStarted || !target.url || !hostedOrigins.includes(current.origin) || !current.pathname.startsWith('/c/pay/')) return false;
  const previous = new URL(target.url);
  if (previous.origin !== origin || !/^\/checkout(?:\/|$)/.test(previous.pathname) ||
      previous.username || previous.password || conflictsWithPlan(previous, target.plan)) return false;
  // The merchant checkout may load a hosted payment page on this same tab before rendering any card fields.
  target.url = current.href;
  return true;
}

export function checkoutIsCurrent(target, plan, origin) {
  return Boolean(target && target.plan === plan && syncCheckoutTarget(target.page, target, origin));
}

function checkCheckoutPage(page, options) {
  options.guard();
  if (!syncCheckoutTarget(page, options.target, options.origin)) throw attention('付款页面地址已变化，请在官方页面继续。');
}

// The observed merchant checkout has an opaque URL and a product heading such as "ChatGPT Plus".
const checkoutProductName = new RegExp(`^ChatGPT\\s+(Free|Go|Plus|Business|Enterprise|Edu|Pro|${proTierTitle('[0-9]+')})$`, 'i');

async function verifyCheckoutProduct(page, plan) {
  const labels = await page.getByRole('heading', { name: checkoutProductName }).filter({ visible: true })
    .evaluateAll(headings => headings.map(node => (node.getAttribute('aria-label') || node.innerText).trim()));
  for (const label of labels) {
    const product = label.match(checkoutProductName)?.[1];
    if (product && !planMatches(product.match(/\d+/)?.[0] || product.toLowerCase(), plan)) {
      throw attention(`结账页显示 ${label}，与你选择的 ${findSubscriptionPlan(plan).name} 不一致，请在官网核对。`);
    }
  }
}

function isActiveVisibleField(element, { requireEditable = true } = {}) {
  if (!element || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
  if (requireEditable && element.tagName !== 'SELECT' &&
      (element.readOnly || element.getAttribute('aria-readonly') === 'true')) return false;
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  for (let current = element; current; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
    if (current !== element && /(?:hidden|clip|scroll|auto)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
      const box = current.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return false;
    }
  }
  return true;
}

async function findField(page, key, options, { optional = false } = {}) {
  let ambiguous = false;
  do {
    ambiguous = false;
    checkCheckoutPage(page, options);
    for (const selector of fields[key]) {
      const matches = [];
      for (const frame of page.frames()) {
        if (!trustedFrame(frame, options.origin, options.frameOrigins)) continue;
        const eligible = frame.locator(`:is(${selector}):not([autocomplete~="shipping" i], [aria-hidden="true"], [aria-hidden="true"] *, [inert], [inert] *)`);
        for (const handle of await eligible.elementHandles()) {
          if (await handle.isVisible() && await handle.isEnabled() &&
              await handle.evaluate(isActiveVisibleField, { requireEditable: true })) {
            matches.push({ frame, handle });
          } else {
            await handle.dispose();
          }
        }
      }
      if (matches.length === 1) return matches[0];
      for (const { handle } of matches) await handle.dispose();
      if (matches.length > 1) { ambiguous = true; break; }
    }
    if (optional && !ambiguous) return null;
    await delay(100);
  } while (Date.now() < options.deadline);
  if (ambiguous) throw attention(`发现多个${fieldNames[key]}输入框，请在官方页面核对。`);
  throw attention(`未找到可填写的${fieldNames[key]}输入框，请在官方页面检查付款表单。`);
}

function fieldMatches(key, actual, expected) {
  if (['cardNumber', 'expiry', 'cvc'].includes(key)) return actual.replace(/\D/g, '') === expected.replace(/\D/g, '');
  return actual.trim() === expected.trim();
}

async function expectedValue(handle, key, value, country) {
  const format = await handle.evaluate(element => ({
    type: element.type, placeholder: element.placeholder, maxLength: element.maxLength,
    choices: element.tagName === 'SELECT' ? Array.from(element.options, option =>
      ({ value: option.value, label: option.label, disabled: option.disabled })) : null,
  }));
  if (format.choices) {
    const aliases = [value];
    if (key === 'expiryMonth') aliases.push(String(Number(value)));
    if (key === 'expiryYear') aliases.push(value.slice(-2));
    if (key === 'country' && /^[A-Z]{2}$/i.test(value)) {
      const englishName = englishRegions.of(value.toUpperCase());
      if (englishName) aliases.push(englishName);
      if (value.toUpperCase() === 'US') aliases.push('United States of America');
    }
    if (key === 'region' && value) {
      aliases.push(`${country}-${value}`);
      if (country === 'US' && usStateNames[value.toUpperCase()]) aliases.push(usStateNames[value.toUpperCase()]);
    }
    const normalized = aliases.map(alias => alias.trim().toLowerCase());
    const matches = format.choices.filter(choice => !choice.disabled && [choice.value, choice.label].some(
      text => normalized.includes(text.trim().toLowerCase())));
    if (matches.length !== 1) throw attention(`官方表单没有唯一匹配的${fieldNames[key]}选项，请检查填写内容。`);
    return { expected: matches[0].value, select: true };
  }
  let expected = value;
  if (key === 'expiryYear' && (format.maxLength === 2 || /^YY$/i.test(format.placeholder))) expected = value.slice(-2);
  if (key === 'expiry') {
    const [month, year] = value.split('/');
    if (format.type === 'month') expected = `20${year}-${month}`;
    else if (/YYYY/i.test(format.placeholder)) expected = `${month}/20${year}`;
  }
  return { expected, select: false };
}

async function fillField(page, key, value, options, optional = false, verifyOnly = false) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await findField(page, key, options, { optional });
    if (!target) return false;
    const { frame, handle } = target;
    try {
      checkCheckoutPage(page, options);
      if (!trustedFrame(frame, options.origin, options.frameOrigins)) throw attention('付款表单地址已变化。');
      if (key === 'cardNumber') options.target.formStarted = true;
      const { expected, select } = await expectedValue(handle, key, value, options.country);
      if (!verifyOnly && !fieldMatches(key, await handle.inputValue(), expected)) {
        // A bound handle cannot retarget a secret to a different document on navigation.
        if (select) await handle.selectOption(expected, { timeout: options.timeout });
        else {
          await handle.fill(expected, { timeout: options.timeout });
          if (['cardNumber', 'expiry', 'cvc'].includes(key) &&
              await handle.evaluate(element => element.isConnected) &&
              !fieldMatches(key, await handle.inputValue(), expected)) {
            checkCheckoutPage(page, options);
            if (!trustedFrame(frame, options.origin, options.frameOrigins)) throw attention('付款表单地址已变化。');
            await handle.fill('', { timeout: options.timeout });
            if (await handle.evaluate(element => element.isConnected)) {
              await handle.type(expected, { delay: 12, timeout: options.timeout });
            }
          }
          if (await handle.evaluate(element => element.isConnected)) await handle.press('Tab', { timeout: options.timeout });
        }
      }
      if (!await handle.evaluate(element => element.isConnected)) continue;
      if (!fieldMatches(key, await handle.inputValue(), expected) || await handle.getAttribute('aria-invalid') === 'true') {
        throw attention(`官方表单尚未接受${fieldNames[key]}，请在浏览器中检查。`);
      }
      options.written.set(key, value);
      return true;
    } catch (error) {
      if (error instanceof AppError || await handle.evaluate(element => element.isConnected).catch(() => false)) throw error;
      // Frameworks may replace a field on input or blur. Resolve it again on the same trusted page.
    } finally { await handle.dispose(); }
  }
  throw attention(`官方页面正在重新加载${fieldNames[key]}，请等待后重新填写。`);
}

async function expandManualAddress(page, options) {
  const matches = [];
  for (const frame of page.frames()) {
    if (!trustedFrame(frame, options.origin, options.frameOrigins)) continue;
    for (const button of await visibleControls(frame.getByRole('button', { name: manualAddressName }))) {
      if (await button.isEnabled()) matches.push({ frame, button });
    }
  }
  if (!matches.length) return false;
  if (matches.length !== 1) throw attention('发现多个手动填写地址入口，请在官方结账页核对。');
  const { frame, button } = matches[0];
  const handle = await button.elementHandle({ timeout: options.timeout });
  try {
    checkCheckoutPage(page, options);
    if (!trustedFrame(frame, options.origin, options.frameOrigins)) throw attention('付款表单地址已变化。');
    const safe = await handle.evaluate(element =>
      !element.closest('a[href], label') && !element.hasAttribute('formaction') && (
        element.matches('button[type="button" i], input[type="button" i]') ||
        element.matches('button:not([type]):not([form])') && !element.form
      ));
    if (!safe) throw attention('请在官方结账页手动展开账单地址。');
    if (await handle.getAttribute('aria-expanded') !== 'true') await handle.click({ timeout: options.timeout });
    return true;
  } finally { await handle.dispose(); }
}

async function firstAvailableField(page, keys, options, expandAddress = false) {
  do {
    for (const key of keys) {
      const target = await findField(page, key, options, { optional: true });
      if (target) { await target.handle.dispose(); return key; }
    }
    if (expandAddress && await expandManualAddress(page, options)) expandAddress = false;
    await delay(100);
  } while (Date.now() < options.deadline);
  return null;
}

async function findCardSwitchers(frame) {
  const handles = await frame.locator('button, [role="tab"], [role="radio"], [role="button"], input[type="radio"], label').elementHandles();
  const matched = [];
  for (const handle of handles) {
    const ok = await handle.evaluate((element, patternSource) => {
      const pattern = new RegExp(patternSource, 'i');
      const savedPattern = /(?:^|\b)(?:saved|saved[ _-]?card)(?:\b|$)|已保存|••••|\*{4}/i;
      if (element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
      if (element.closest('[hidden], [inert], [aria-hidden="true"], a[href]') || element.hasAttribute('formaction')) return false;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      for (let current = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
        if (current !== element && /(?:hidden|clip|scroll|auto)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
          const box = current.getBoundingClientRect();
          if (box.width < 2 || box.height < 2) return false;
        }
      }
      const normalize = text => (text || '').trim().replace(/\s+/g, ' ');
      const visibleText = normalize(element.innerText || element.textContent);
      const ariaLabel = normalize(element.getAttribute('aria-label'));
      const labelledBy = normalize((element.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => id && element.ownerDocument.getElementById(id)?.textContent).filter(Boolean).join(' '));
      const associatedLabels = normalize([...(element.labels || [])].map(l => l.innerText || l.textContent).join(' '));
      const labels = [visibleText, ariaLabel, labelledBy, associatedLabels].filter(Boolean);
      if (labels.some(label => savedPattern.test(label))) return false;
      if (labels.some(label => pattern.test(label))) return true;
      const testId = normalize(element.getAttribute('data-testid')).toLowerCase();
      const id = normalize(element.id).toLowerCase();
      const value = normalize(element.getAttribute('value')).toLowerCase();
      if (['card', 'card-tab', 'new-card', 'new_card'].includes(testId) || id === 'card-tab') return true;
      if (element.matches('input[type="radio"], [role="tab"], [role="radio"]') && value === 'card') return true;
      return false;
    }, cardPaymentName.source);
    if (ok) matched.push(handle);
    else await handle.dispose();
  }
  if (matched.length <= 1) return matched;
  // Deduplicate wrapper/child pairs (e.g., <label> wrapping <input type="radio"> or [role="tab"] wrapping <button>).
  const keep = new Array(matched.length).fill(true);
  for (let i = 0; i < matched.length; i++) {
    if (!keep[i]) continue;
    for (let j = 0; j < matched.length; j++) {
      if (i === j || !keep[j]) continue;
      const redundant = await matched[i].evaluate((a, b) => {
        if (a === b) return 'b';
        if (a.tagName === 'LABEL' && a.control === b) return 'b';
        if (b.tagName === 'LABEL' && b.control === a) return 'a';
        if (a.contains(b)) return a.matches('[role="tab"], [role="radio"], button') ? 'b' : 'a';
        return '';
      }, matched[j]);
      if (redundant === 'a') { keep[i] = false; break; }
      if (redundant === 'b') { keep[j] = false; }
    }
  }
  const result = [];
  for (let i = 0; i < matched.length; i++) {
    if (keep[i]) result.push(matched[i]);
    else await matched[i].dispose();
  }
  return result;
}

async function hasSelectedSavedTab(page, options) {
  for (const frame of page.frames()) {
    if (!trustedFrame(frame, options.origin, options.frameOrigins)) continue;
    const activeSaved = await frame.locator('button, [role="tab"], [role="radio"], input[type="radio"], label').evaluateAll(elements =>
      elements.some(element => {
        if (element.disabled || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const target = element.tagName === 'LABEL' && element.control ? element.control : element;
        const selected = target.checked === true ||
          element.getAttribute('aria-selected') === 'true' ||
          element.getAttribute('aria-checked') === 'true' ||
          element.getAttribute('aria-pressed') === 'true' ||
          element.getAttribute('data-state') === 'active' ||
          element.classList.contains('p-Tab--selected');
        if (!selected) return false;
        const text = [element.innerText, element.textContent, element.getAttribute('aria-label'), element.getAttribute('data-testid'), element.id]
          .filter(Boolean).join(' ');
        return /(?:^|\b)(?:saved|saved[ _-]?card|saved-tab)(?:\b|$)|已保存/i.test(text);
      }));
    if (activeSaved) return true;
  }
  return false;
}

async function chooseCardPayment(page, options) {
  let clicks = 0;
  let lastClickAt = 0;
  do {
    options.guard();
    const savedActive = await hasSelectedSavedTab(page, options);
    if (!savedActive) {
      const number = await findField(page, 'cardNumber', options, { optional: true });
      if (number) { await number.handle.dispose(); return; }
    }
    const tabs = [];
    try {
      for (const frame of page.frames()) {
        if (!trustedFrame(frame, options.origin, options.frameOrigins)) continue;
        tabs.push(...await findCardSwitchers(frame));
      }
      if (tabs.length > 1) throw attention('发现多个银行卡付款入口，请在官方结账页选择要填写的新卡表单。');
      if (tabs.length === 1) {
        const tab = tabs[0];
        checkCheckoutPage(page, options);
        const state = await tab.evaluate(element => {
          const target = element.tagName === 'LABEL' && element.control ? element.control : element;
          return {
            selected: target.checked === true ||
              element.getAttribute('aria-selected') === 'true' ||
              element.getAttribute('aria-checked') === 'true' ||
              element.getAttribute('aria-pressed') === 'true' ||
              element.getAttribute('data-state') === 'active' ||
              element.classList.contains('p-Tab--selected'),
            submit: Boolean(target.form && ['submit', 'image'].includes((target.type || '').toLowerCase())),
          };
        });
        if (state.submit) throw attention('请在官方结账页选择银行卡付款方式。');
        if (!state.selected && clicks < 3 && Date.now() - lastClickAt >= 1200) {
          await tab.click({ timeout: options.timeout });
          clicks++;
          lastClickAt = Date.now();
        }
      }
    } finally {
      for (const tab of tabs) await tab.dispose().catch(() => {});
    }
    await delay(100);
  } while (Date.now() < options.deadline);
  throw attention('未能打开可填写的新银行卡表单，请在官方结账页核对付款方式。');
}

async function waitForBillingForm(page, options) {
  // Billing fields may be revealed only after the card details are entered.
  // Give that transition its own timeout and never treat a hidden address as filled.
  try {
    const heading = page.getByRole('heading', { name: /^(?:Billing address|账单地址)$/i }).filter({ visible: true });
    if (await heading.count() === 1) await heading.scrollIntoViewIfNeeded({ timeout: 2000 });
  } catch { /* Best-effort scroll for lazy-mounted address frames. */ }
  const deadline = Date.now() + options.timeout;
  const waiting = { ...options, deadline };
  return !!await firstAvailableField(page, ['country', 'line1', 'streetAddress'], waiting, true);
}

async function fillExpiry(page, expiry, options) {
  const field = await firstAvailableField(page, ['expiry', 'expiryMonth'], options);
  if (!field) throw attention('未找到银行卡有效期，请在官方页面核对。');
  if (field === 'expiry') return fillField(page, field, expiry, options);
  const [month, year] = expiry.split('/');
  await fillField(page, 'expiryMonth', month, options);
  await fillField(page, 'expiryYear', `20${year}`, options);
}

async function fillBilling(page, billing, accountEmail, options) {
  await fillField(page, 'country', billing.country, options);
  const streetField = await firstAvailableField(page, ['line1', 'streetAddress'], options, true);
  if (!streetField) throw attention('未找到可填写的街道地址，请在官方页面检查付款表单。');
  await fillField(page, 'name', billing.name, options);
  if (accountEmail) await fillField(page, 'email', accountEmail, options, true);
  if (streetField === 'streetAddress') {
    await fillField(page, streetField, [billing.line1, billing.line2].filter(Boolean).join('\n'), options);
  } else {
    await fillField(page, 'line1', billing.line1, options);
    await fillField(page, 'line2', billing.line2, options, !billing.line2);
  }
  await fillField(page, 'city', billing.city, options);
  await fillField(page, 'region', billing.region, options, !billing.region);
  await fillField(page, 'postalCode', billing.postalCode, options, !billing.postalCode);
}

async function waitForConfirmation(page, options) {
  const deadline = Date.now() + options.timeout;
  do {
    checkCheckoutPage(page, options);
    const confirmations = await confirmationControls(page, options);
    if (confirmations.length > 1) throw attention('资料已填入，请在官方结账页核对最终确认步骤。');
    if (confirmations.length === 1 && await confirmations[0].isEnabled()) return confirmations[0];
    await delay(100);
  } while (Date.now() < deadline);
  throw attention('资料已填入，官方结账页仍有待处理项目，请在浏览器中核对提示。');
}

export async function prepareCheckout(context, details, {
  origin = 'https://chatgpt.com', timeout = 30000, frameOrigins = stripeOrigins, guard = () => {}, onStage = () => {}, target = {}, accountEmail = '', plan = details?.plan, reuseInitialPricingPage = false,
} = {}) {
  const options = { origin, timeout, frameOrigins, guard, target, reuseInitialPricingPage, accountEmail };
  try {
    let page = target.page;
    if (target.plan !== plan || !syncCheckoutTarget(page, target, origin)) {
      target.page = null;
      onStage('opening');
      page = await openPlanCheckout(context, plan, options);
      target.page = page;
      target.plan = plan;
      target.url = page.url();
      target.formStarted = false;
    }
    checkCheckoutPage(page, options);
    if (!details) {
      await verifyCheckoutProduct(page, plan);
      checkCheckoutPage(page, options);
      await page.bringToFront();
      return { plan };
    }
    onStage('filling');
    options.country = details.billing.country;
    options.written = new Map();
    options.deadline = Date.now() + timeout;
    await chooseCardPayment(page, options);
    await verifyCheckoutProduct(page, plan);
    await fillField(page, 'cardNumber', details.cardNumber, options);
    await fillField(page, 'cardholder', details.billing.name, options, true);
    await fillExpiry(page, details.expiry, options);
    await fillField(page, 'cvc', details.cvc, options);
    await page.bringToFront();
    onStage('billing');
    if (!await waitForBillingForm(page, options)) {
      throw attention('信用卡资料已填入，但账单地址区域尚未出现，地址尚未填写。请等待官方页面加载完成后重新填写。');
    }
    options.deadline = Date.now() + timeout;
    await fillBilling(page, details.billing, accountEmail, options);
    onStage('review');
    // Country/region changes can remount and clear a field that passed its first check.
    options.deadline = Date.now() + timeout;
    for (const [key, value] of options.written) await fillField(page, key, value, options);
    const confirmation = await waitForConfirmation(page, options);
    options.deadline = Date.now() + timeout;
    for (const [key, value] of options.written) await fillField(page, key, value, options, false, true);
    for (const frame of page.frames()) {
      if (!trustedFrame(frame, origin, frameOrigins)) continue;
      const invalid = await frame.locator('input,select,textarea').evaluateAll(elements => elements.some(element => {
        if (!element || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
        if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        for (let current = element; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
          if (current !== element && /(?:hidden|clip|scroll|auto)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
            const box = current.getBoundingClientRect();
            if (box.width < 2 || box.height < 2) return false;
          }
        }
        return element.getAttribute('aria-invalid') === 'true' || element.willValidate && !element.validity.valid;
      }));
      if (invalid) throw attention('资料已填入，官方表单还有待核对或确认的项目，请在浏览器中处理。');
    }
    checkCheckoutPage(page, options);
    await verifyCheckoutProduct(page, plan);
    if (await confirmation.count() !== 1 || !await confirmation.isVisible() || !await confirmation.isEnabled()) {
      throw attention('官方结账页已更新，请重新核对确认按钮。');
    }
    await confirmation.scrollIntoViewIfNeeded({ timeout });
    // The user reviews and confirms the order on the official checkout page.
    return { plan };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw attention('结账预填未完成，请在浏览器中检查页面状态后重新填写。');
  }
}
