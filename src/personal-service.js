import { randomUUID } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Store, defaultDataDir } from './store.js';
import { AppError, publicError } from './errors.js';
import { SessionManager } from './session-manager.js';
import { BrowserRuntime } from './browser-runtime.js';
import { normalizeEnvironment } from './browser-config.js';
import { parsePersonalNode, personalNode, personalRoute } from './personal-network.js';
import { verifyAccountSettings } from './personal-account.js';
import { normalizeCheckout } from './checkout-config.js';
import { normalizeCardProfile } from './card-profiles.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';

const chromeBinary = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromeInstalled = () => access(chromeBinary, constants.X_OK).then(() => true, () => false);

// Only retry failures that can depend on the path to this same node. A
// generic 403, failed authentication, certificate or country check is final.
const retryableDirectErrors = new Map([
  ['PROXY_CHECK_FAILED', '直连节点后无法验证出口。'],
  ['PROXY_CONNECTION_CLOSED', '直连节点后，访问检测网站时连接断开。'],
  ['PROXY_UNREACHABLE', '直连节点失败，请核对地址和端口。'],
  ['PROTOCOL_UNKNOWN', '直连时无法识别节点协议。'],
  ['PROXY_SOURCE_RESTRICTED', '节点拒绝来自中国大陆 IP 的直连（HTTP 403）。'],
]);

// No fingerprint engine, IP database or system-network fallback. Only a
// successful, unredirected HTTPS trace can establish the node's country.
function traceDetails(text, mode) {
  const ip = text.match(/^ip=([^\s]+)\r?$/m)?.[1];
  const country = text.match(/^loc=([A-Z]{2})\r?$/m)?.[1];
  if (!isIP(ip ?? '') || !country) return null;
  if (mode !== 'other' && country !== 'PH') throw new AppError('COUNTRY_MISMATCH', '检测到的出口不在菲律宾，请核对节点，或选择「其他地区节点」。');
  return {ip,country};
}

export function readTrace(text) {
  return traceDetails(text, 'ph')?.ip ?? null;
}

export class PersonalRuntime extends BrowserRuntime {
  constructor(options = {}) {
    super(options);
    this.resolveTarget = options.resolveTarget;
  }
  async bridge(node, { signal } = {}) {
    return super.bridge(node, {
      signal, prepareRoute: endpoint => personalRoute(node, endpoint, signal, this.resolveTarget),
    });
  }
  async probeBeforeLogin(bridge, { environment, signal }) {
    // Keep the real Chrome trace and the exact same bridge for this login,
    // but leave the visible window and its history free of probe documents.
    // Playwright owns and removes the empty-path temporary Chrome profile.
    const context = await this.launch('', bridge, { testing:true, environment });
    let closing;
    const close = () => closing ??= context.close();
    const cancel = () => { void close().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once:true });
    try {
      if (signal.aborted) throw new AppError('CANCELLED', '会话已取消。');
      return await this.probe(context, { networkMode:environment.networkMode, signal, bridge });
    } finally {
      signal.removeEventListener('abort', cancel);
      await close();
    }
  }
  async verify(context, { beforeSettings } = {}) {
    const session = await super.verify(context);
    // Only an authenticated session may fall back to Settings. A missing
    // user goes back to the manager for bounded retries, never to the UI
    // as a verified account, even if the open page shows an email.
    const noEmail = session.kind === 'authenticated' && !session.account.email.includes('@');
    if (!noEmail || beforeSettings?.() === false) return session;
    return verifyAccountSettings(context, this);
  }
  async probe(context, { networkMode, signal, bridge }) {
    if (networkMode !== 'proxy') throw new AppError('PROXY_REQUIRED', '请先配置节点。');
    let page = context.pages()[0] ?? await context.newPage();
    let failedNavigation = false;
    let attempts = 0, disconnected = 0;
    const route = bridge?.route;
    const modes = route?.autoDns ? ['proxy', 'local'] : [route?.dnsMode];
    const check = () => {
      if (signal.aborted) throw new AppError('CANCELLED', '连接测试已取消。');
      if (route?.failure) throw route.failure;
    };
    for (const url of ['https://www.cloudflare.com/cdn-cgi/trace', this.systemTraceUrl]) {
      if (route) route.probeHost = new URL(url).hostname;
      for (const mode of modes) {
        check();
        // Chrome can still be committing its error document after goto()
        // rejects, interrupting a successful retry in the same tab.
        if (failedNavigation) {
          const previous = page;
          page = await context.newPage();
          await previous.close();
          failedNavigation = false;
          check();
        }
        if (route && route.dnsMode !== mode) {
          // A previous CONNECT may still be open after a navigation timeout.
          // Don't let Chrome reuse it to verify a different mode.
          route.dnsMode = mode;
          bridge.resetConnections();
        }
        try {
          const timeout = modes.length === 1 ? 11000 : mode === 'proxy' ? 5000 : 8500;
          attempts++;
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
          check();
          if (!response?.ok() || response.url() !== url || response.request().redirectedFrom()) break;
          const trace = traceDetails(await response.text(), route?.mode);
          check();
          if (!trace) break;
          route?.commit(trace.country);
          return trace.ip;
        } catch (error) {
          if (error instanceof AppError) throw error;
          check();
          if (error?.message?.startsWith('page.goto: net::ERR_CERT_')) {
            throw new AppError('PROXY_CERTIFICATE', '网站证书验证失败，连接已停止。请检查网络环境。');
          }
          if (/^page\.goto: net::ERR_CONNECTION_(?:CLOSED|RESET)\b/.test(error?.message)) disconnected++;
          failedNavigation = true;
          if (route?.deniedProbe && route.deniedProbe.hostname === route.probeHost) break;
        }
      }
    }
    if (route?.deniedProbe) throw route.deniedProbe.error;
    if (attempts && attempts === disconnected) {
      throw new AppError('PROXY_CONNECTION_CLOSED', '节点有响应，但访问检测网站时连接断开。请稍后重试或更换节点。');
    }
    throw new AppError('PROXY_CHECK_FAILED', '未能通过节点打开检测页面，请检查节点是否有效后重试。');
  }
}

// Separate directory from v1. Never read or update its browser settings,
// proxy configuration, cards, or token associations during normal startup.
class PersonalStore extends Store {
  async read() { return this.node; }
  async readEnvironment() { return this.environment; }
}

export class PersonalService {
  constructor({ root = join(defaultDataDir, 'personal-v2'), runtime = new PersonalRuntime(),
    installed = chromeInstalled, legacy = new Store() } = {}) {
    this.store = new PersonalStore(root);
    this.manager = new SessionManager(this.store, runtime, {
      leaseMs: Infinity, accountRetryDelays:[650,1450,2600], probeLocalNetwork:false,
    });
    this.installed = installed;
    this.legacy = legacy;
    this.owner = randomUUID();
    this.network = null;
    this.connection = null;
  }
  async init() { await this.store.init(); }
  async shutdown() { this.connection = null; await this.manager.shutdown(); }
  async stop() {
    this.connection = null;
    const snapshot = await this.manager.stop();
    if (snapshot.active) throw new AppError('CLEANUP_INCOMPLETE', '请关闭本次 Chrome 窗口，再重试。');
    return { status: 'idle' };
  }
  async prepareNetwork() {
    if (this.connection?.status === 'testing') throw new AppError('BUSY', '节点正在测试中。');
    this.manager.assertIdle();
    this.network = this.connection = this.store.environment = this.store.node = null;
    if (!await this.installed()) throw new AppError('CHROME_MISSING', '未找到 Google Chrome，请安装到“应用程序”后重新检测。');
  }
  async useLocalNetwork(data) {
    if (!data || Array.isArray(data) || typeof data !== 'object' || Object.keys(data).length) {
      throw new AppError('INVALID_REQUEST', '本地网络无需提供节点信息。');
    }
    await this.prepareNetwork();
    this.store.environment = normalizeEnvironment({ engine:'chrome', networkMode:'system', regionMode:'system' });
    this.network = { mode:'local' };
    // Selecting the Mac's network is immediate. Only the subsequent official
    // login can establish identity. No node, exit query or country is implied.
    return this.connection = { status:'network_ok', mode:'local' };
  }
  async test({ config, mode = 'ph' }) {
    await this.prepareNetwork();
    if (!['ph','other'].includes(mode)) throw new AppError('INVALID_REQUEST', '请选择有效的节点类型。');
    const node = { ...personalNode(config), mode };
    this.store.environment = normalizeEnvironment({
      engine: 'chrome', networkMode: 'proxy', regionMode: 'system',
      width: config.width ?? 1280, height: config.height ?? 800,
    });
    const connection = this.connection = { status: 'testing' };
    // Polling keeps the command pipe available throughout detection and retry.
    this.testRoutes(node, connection).catch(error => {
      if (connection !== this.connection) return;
      this.store.node = null;
      this.connection = { status: 'network_error', error: publicError(error) };
    });
    return connection;
  }
  async testRoutes(node, connection) {
    const modes = node.relayMode === 'auto' ? ['direct', 'system'] : [node.relayMode];
    const destination = node.mode === 'ph' ? '菲律宾出口' : '节点出口';
    let directError;
    for (const relayMode of modes) {
      if (connection !== this.connection) return;
      connection.message = directError ? '直连未通过，正在自动尝试系统代理…' :
        relayMode === 'direct' ? '正在直连节点，验证' + destination + '…' : '正在通过系统代理验证' + destination + '…';
      // Never retry with an unproxied browser. Each attempt gets a new
      // configuration and the previous Chrome session must have closed.
      const attempt = this.store.node = { ...node, relayMode };
      try {
        const snapshot = await this.manager.testProxy(this.owner);
        if (connection !== this.connection) return;
        if (snapshot.active || !snapshot.exitIp) throw new AppError('PROXY_CHECK_FAILED', '未能完成节点验证，请重新测试。');
        const { protocol, dnsMode } = attempt;
        this.network = { protocol, relayMode, dnsMode };
        this.connection = { status: 'network_ok', mode:node.mode, country:attempt.exitCountry, exitIp: snapshot.exitIp, route: this.network };
        return;
      } catch (error) {
        if (connection !== this.connection) return;
        if (directError && error.code === 'SYSTEM_PROXY_UNAVAILABLE') {
          const hint = directError.code === 'PROXY_CONNECTION_CLOSED'
            ? '请更换节点，或开启 Clash「系统代理」后重试。'
            : '若使用 Clash，请开启「系统代理」后重试。';
          throw new AppError(directError.code, retryableDirectErrors.get(directError.code) +
            '未找到可用的系统代理。' + hint);
        }
        if (directError && error.code === 'RELAY_PROTOCOL_UNSUPPORTED') throw directError;
        if (node.relayMode !== 'auto' || relayMode !== 'direct' || node.protocol === 'https' ||
            !retryableDirectErrors.has(error.code)) throw error;
        directError = error;
      }
    }
  }
  snapshot() {
    if (this.connection) return this.connection;
    const { status, message, account, error, active, checkoutPlan } = this.manager.snapshot();
    if (['COUNTRY_MISMATCH', 'PROXY_CHECK_FAILED', 'PROXY_CONNECTION_CLOSED', 'PROXY_AUTH_FAILED', 'PROXY_FORBIDDEN', 'PROXY_SOURCE_RESTRICTED',
      'PROXY_CERTIFICATE', 'SYSTEM_PROXY_UNAVAILABLE',
      'CHROME_MISSING', 'PROXY_START_FAILED'].includes(error?.code)) this.network = null;
    const knownPlan = account?.plan === 'pro' || findSubscriptionPlan(account?.plan)?.group === '个人套餐';
    return { status, message, active, error, checkoutPlan,
      account: account?.email ? { email: account.email, plan: knownPlan ? account.plan : null,
        ...(account.source === 'settings' ? { source:'settings' } : {}) } : null,
      tested: !!this.network };
  }
  requireIdentity() {
    const state = this.manager.snapshot();
    if (!this.network || !state.active || !state.account?.email || !['authenticated', 'checkout_attention', 'checkout_open'].includes(state.status)) {
      throw new AppError('NOT_VERIFIED', '请先验证当前账号。');
    }
    return state.account;
  }
  async legacyCards() {
    const account = this.requireIdentity();
    const cards = await this.legacy.listPublicCards();
    // Return only the display fields. In particular, no token hashes or
    // unrelated account history may cross into the desktop view.
    const email = account.email.trim().toLowerCase();
    return cards.map(({ id, brand, last4, expiry, billing, recharges }) => {
      const confirmed = recharges.filter(entry => entry.verified === true && entry.source !== 'manual' &&
        entry.email.trim().toLowerCase() === email && Number.isFinite(Date.parse(entry.at)))
        .sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
      const subscriptions = confirmed.map(entry => ({
        at: Math.floor(Date.parse(entry.at) / 1000),
        plan: entry.plan === 'pro' || findSubscriptionPlan(entry.plan)?.group === '个人套餐' ? entry.plan : '',
      }));
      return { id:'legacy-' + id, brand, last4, expiry, billing, subscriptions, lastUsed:confirmed[0]?.at ?? null };
    });
  }
  async fill({ plan, card, legacyId, manual, remember }) {
    const account = this.requireIdentity();
    const selected = findSubscriptionPlan(plan);
    if (selected?.group !== '个人套餐' || !selected.checkout || account.plan === plan) {
      throw new AppError('INVALID_CHECKOUT', '请选择可开通的个人套餐。');
    }
    // The user may have switched accounts in Chrome while editing billing.
    // Recheck the actual tab before reading a saved card or navigating.
    const operation = this.manager.operation;
    const sequence = operation.challengeSequence;
    const current = await this.manager.runtime.verify(operation.context, {
      beforeSettings: () => this.manager.operation === operation && !operation.cancelled && operation.challengeSequence === sequence,
    });
    if (this.manager.operation !== operation || operation.cancelled || operation.challengeSequence !== sequence ||
        current.kind !== 'authenticated' ||
        current.account?.email?.trim().toLowerCase() !== account.email.trim().toLowerCase()) {
      await this.stop();
      return { status:'account_changed', tested:true, active:false,
        error:{code:'ACCOUNT_CHANGED',message:'无法确认仍为原账号，已停止预填。请重新验证账号。'} };
    }
    if (current.account.plan === plan) throw new AppError('INVALID_CHECKOUT', '当前账号已开通该套餐，请在官网核对。');
    // The checkout payload is rebuilt from a fixed allowlist. The Rust
    // desktop has no command to submit a payment or accept terms.
    let details = null, profile;
    if (manual !== true) {
      const source = legacyId ? await this.legacy.readCard(legacyId) : card;
      details = normalizeCheckout({ plan, cardNumber: source?.cardNumber, expiry: source?.expiry,
        billing: card?.billing, cvc: card?.cvc, autoPay: false });
      // Only an explicit choice may create a personal profile. The legacy
      // file remains read-only, including when the billing address changed.
      if (remember === true) {
        const { cardNumber, expiry, billing, brand, last4, id } = normalizeCardProfile(details);
        profile = { cardNumber, expiry, billing, brand, last4, id };
      }
    }
    this.manager.retryCheckout(details, this.owner, plan);
    return { ...this.snapshot(), profile };
  }
  async command(op, data = {}) {
    switch (op) {
      case 'boot': return { installed: await this.installed() };
      case 'parse': return parsePersonalNode(data.raw, data.protocol);
      case 'useLocalNetwork': return this.useLocalNetwork(data);
      case 'test': return this.test(data);
      case 'poll': return this.snapshot();
      case 'login': {
        if (!this.network) throw new AppError('PROXY_REQUIRED', '请先选择本地网络或测试节点。');
        this.connection = null;
        this.manager.start(data.token, this.owner);
        return this.snapshot();
      }
      case 'legacy': return this.legacyCards();
      case 'matchingCards':
      case 'previous': {
        const matches = (await this.legacyCards()).filter(card => card.lastUsed);
        matches.sort((a,b) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed));
        return op === 'previous' ? matches[0] ?? null : matches;
      }
      case 'fill': return this.fill(data);
      case 'recheck': this.manager.recheck(this.owner); return this.snapshot();
      case 'focus': {
        const pages = this.manager.operation?.context?.pages() ?? [];
        const page = pages.at(-1);
        if (!page) throw new AppError('BROWSER_CLOSED', '本次窗口已关闭，请重新验证账号。');
        await page.bringToFront();
        return { focused: true };
      }
      case 'resetNetwork': {
        await this.stop();
        this.network = this.store.node = this.store.environment = null;
        return { status: 'idle' };
      }
      case 'stop': return this.stop();
      default: throw new AppError('UNKNOWN_ACTION', '此操作不可用。');
    }
  }
}
