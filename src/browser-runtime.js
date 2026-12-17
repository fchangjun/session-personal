import { chromium } from 'playwright';
import { Server, createTunnel, closeTunnel } from 'proxy-chain';
import { isIP } from 'node:net';
import { AppError } from './errors.js';
import { upstreamUrl } from './proxy-config.js';
import { sessionCookies } from './auth.js';
import { prepareCheckout, checkoutIsCurrent } from './checkout-runtime.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';
import { systemProxyRelay } from './system-proxy.js';

const defaultProbeUrls = ['https://api.ipify.org?format=json', 'https://api4.ipify.org?format=json'];

function exitProbeErrorMessage(error) {
  // Playwright appends request logs. Only classify the first line and return fixed text.
  const message = String(error?.message ?? '').split('\n', 1)[0];
  if (error?.name === 'TimeoutError' || /timeout|timed out/i.test(message)) return '检测超时';
  if (/disconnected before secure TLS connection was established/i.test(message)) return 'TLS 握手完成前连接已断开';
  if (/ECONNRESET|ERR_CONNECTION_RESET|socket hang up/i.test(message)) return '连接被对端关闭或重置';
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message)) return '连接被拒绝';
  return '未能完成出口查询请求';
}

async function detectExitIp(urls, read, { timeout, signal, stage, networkMode = 'proxy', traceUrl }) {
  const deadline = Date.now() + timeout;
  const failures = [];
  let attempts = 0;
  const checkCancelled = () => {
    if (signal?.aborted) throw new AppError('CANCELLED', '会话已取消。');
  };
  for (const [index, url] of urls.entries()) {
    checkCancelled();
    const remaining = deadline - Date.now();
    if (remaining <= 0) { failures.push('检测超时'); break; }
    // Reserve time for the fallback instead of spending the whole budget on one host.
    const attemptTimeout = Math.max(1, Math.min(12000, Math.floor(remaining / (urls.length - index))));
    try {
      attempts++;
      const response = await read(url, attemptTimeout);
      checkCancelled();
      if (!response?.ok()) {
        const status = response?.status();
        if (networkMode === 'proxy' && status === 597) {
          failures.push('上游代理认证失败（597）');
        } else {
          failures.push(response ? `检测服务返回 HTTP ${status}` : '检测服务未返回响应');
        }
        continue;
      }
      let ip;
      if (url === traceUrl) {
        if (response.url() !== traceUrl || response.request().redirectedFrom()) {
          failures.push('检测服务发生重定向');
          continue;
        }
        ip = (await response.text()).match(/^ip=([^\s]+)\r?$/m)?.[1];
      } else {
        try { ip = (await response.json())?.ip; }
        catch { failures.push('检测服务未返回有效 JSON'); continue; }
      }
      checkCancelled();
      if (typeof ip === 'string' && isIP(ip)) return ip;
      failures.push('检测服务未返回有效 IP');
    } catch (error) {
      checkCancelled();
      failures.push(exitProbeErrorMessage(error));
    }
  }
  checkCancelled();
  const reason = [...new Set(failures)].join('；');
  const prefix = networkMode === 'system' ? '本机网络出口检测失败' : '代理出口检测失败';
  const attempted = attempts > 1 ? '，主、备用检测均未成功' : '';
  throw new AppError(networkMode === 'system' ? 'NETWORK_CHECK_FAILED' : 'PROXY_CHECK_FAILED',
    `${stage}，${prefix}（${reason}${attempted}）。`);
}

export class BrowserRuntime {
  // Overrides are dependency injection for offline tests, never accepted from HTTP requests.
  constructor({ origin = 'https://chatgpt.com', probeUrl, probeUrls, headless = false, timeout = 45000, ignoreHTTPSErrors = false, checkoutFrameOrigins, relayResolver = systemProxyRelay } = {}) {
    Object.assign(this, { origin, headless, timeout, ignoreHTTPSErrors, checkoutFrameOrigins, relayResolver });
    this.probeUrls = probeUrls ?? (probeUrl ? [probeUrl] : [...defaultProbeUrls]);
    this.systemTraceUrl = new URL('/cdn-cgi/trace', origin).href;
    this.systemProbeUrls = probeUrls || probeUrl ? this.probeUrls : [this.systemTraceUrl, ...this.probeUrls];
  }
  async bridge(config, { signal, prepareRoute } = {}) {
    let tunnel;
    let routedConfig = config;
    if (config.relayMode === 'system') {
      if (config.protocol === 'https') throw new AppError('RELAY_PROTOCOL_UNSUPPORTED', '系统中继目前支持 SOCKS5 或 HTTP 代理。');
      const relay = await this.relayResolver({ signal });
      const host = config.host.includes(':') ? `[${config.host}]` : config.host;
      try {
        tunnel = await createTunnel(relay, `${host}:${config.port}`, { hostname: '127.0.0.1', verbose: false });
        const local = new URL(`http://${tunnel}`);
        routedConfig = { ...config, host: local.hostname, port: Number(local.port) };
      } catch { throw new AppError('PROXY_START_FAILED', '无法通过系统代理建立中继，请检查当前网络。'); }
    }
    let server, route;
    try {
      if (signal?.aborted) throw new AppError('CANCELLED', '连接测试已取消。');
      if (prepareRoute) route = await prepareRoute(routedConfig);
      const upstreamProxyUrl = route ? null : upstreamUrl(routedConfig);
      server = new Server({
        host: '127.0.0.1', port: 0, verbose: false,
        prepareRequestFunction: route?.prepare ?? (() => ({ upstreamProxyUrl })),
      });
      server.on('requestFailed', () => {});
      if (route?.onTunnelFailure) server.on('tunnelConnectFailed', route.onTunnelFailure);
      await server.listen();
    } catch (error) {
      if (tunnel) await closeTunnel(tunnel, true);
      if (error instanceof AppError) throw error;
      throw new AppError('PROXY_START_FAILED', '本机代理转接未能启动，请重试。');
    }
    return {
      url: `http://127.0.0.1:${server.port}`,
      route,
      resetConnections: () => server.closeConnections(),
      close: async () => { try { await server.close(true); } finally { if (tunnel) await closeTunnel(tunnel, true); } },
    };
  }
  async launch(directory, bridge, { testing = false, environment } = {}) {
    try {
      const context = await chromium.launchPersistentContext(directory, {
        headless: testing || this.headless,
        channel: 'chrome',
        ...(bridge ? { proxy: { server: bridge.url } } : {}),
        viewport: environment ? { width: environment.width, height: environment.height } : null,
        ...(environment ? { locale: environment.locale, timezoneId: environment.timezoneId } : {}),
        args: environment?.blockWebRTC ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : [],
        chromiumSandbox: true,
        ignoreHTTPSErrors: this.ignoreHTTPSErrors,
        timeout: this.timeout,
      });
      context.setDefaultTimeout(this.timeout);
      context.setDefaultNavigationTimeout(this.timeout);
      return context;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (/Executable doesn't exist/.test(error.message ?? '')) {
        throw new AppError('CHROME_MISSING', '未找到 Google Chrome，请安装到“应用程序”后重新检测。');
      }
      throw new AppError('BROWSER_START_FAILED', '浏览器启动失败，请确认 Google Chrome 已完整安装，关闭本次会话后重试。');
    }
  }
  async probe(context, { networkMode = 'proxy', signal } = {}) {
    const page = context.pages()[0] ?? await context.newPage();
    const urls = networkMode === 'system' ? this.systemProbeUrls : this.probeUrls;
    return detectExitIp(urls, (url, timeout) => page.goto(url, { waitUntil: 'domcontentloaded', timeout }),
      { timeout: this.timeout, signal, stage: '浏览器内', networkMode, traceUrl: networkMode === 'system' ? this.systemTraceUrl : undefined });
  }
  async inject(context, token) {
    await context.addCookies(sessionCookies(token, this.origin));
  }
  async navigate(context, { openProPricing = false, path: targetPath } = {}) {
    const page = context.pages()[0] ?? await context.newPage();
    const path = targetPath ?? (openProPricing ? '/?cta_tab=personal&highlight_plan=pro#pricing' : '/');
    try { await page.goto(new URL(path, this.origin).href, { waitUntil: 'domcontentloaded' }); } catch {
      if (await this.hasChallenge(page)) return;
      throw new AppError('SITE_UNREACHABLE', '无法打开 ChatGPT，可能是当前网络连接中断或网站暂时不可用。');
    }
  }
  async openPlan(context, planId) {
    const plan = findSubscriptionPlan(planId);
    if (!plan) throw new AppError('INVALID_CHECKOUT', '请选择有效套餐。');
    const page = context.pages()[0] ?? await context.newPage();
    try {
      await page.goto(new URL(plan.path, this.origin).href, { waitUntil: 'domcontentloaded' });
      await page.bringToFront();
    } catch {
      if (await this.hasChallenge(page)) return;
      throw new AppError('SITE_UNREACHABLE', '套餐页面未能打开，请检查网络后重试。');
    }
  }
  async prepareCheckout(context, details, options) {
    return prepareCheckout(context, details, {
      ...options, origin: this.origin, timeout: this.timeout, frameOrigins: this.checkoutFrameOrigins,
    });
  }
  checkoutIsCurrent(target, plan) {
    return checkoutIsCurrent(target, plan, this.origin);
  }
  async hasChallenge(page) {
    try {
      if (/just a moment|checking your browser|verify you are human|请稍候/i.test(await page.title()) ||
          await page.locator('#challenge-running, #challenge-stage').count() > 0) return true;
      return await page.locator('iframe[src*="challenges.cloudflare.com"]').evaluateAll(frames =>
        frames.some(frame => {
          if (frame.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
          const rect = frame.getBoundingClientRect();
          if (rect.width < 10 || rect.height < 10) return false;
          for (let current = frame; current; current = current.parentElement) {
            const style = getComputedStyle(current);
            if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
          }
          return true;
        }));
    } catch { return false; }
  }
  watch(context, onChallenge) {
    const onResponse = async response => {
      try {
        if (new URL(response.url()).origin !== this.origin) return;
        if ((await response.headerValue('cf-mitigated')) !== 'challenge') return;
        const req = response.request();
        const frame = req.frame();
        if (req.isNavigationRequest() && frame && frame === frame.page()?.mainFrame()) {
          onChallenge();
          return;
        }
        const page = frame?.page();
        if (page && await this.hasChallenge(page)) onChallenge();
      } catch { /* A closed or navigating page must not break session cleanup. */ }
    };
    const onFrame = async frame => {
      const page = frame.page();
      if (frame !== page.mainFrame() || !page.url().startsWith(`${this.origin}/`)) return;
      if (await this.hasChallenge(page)) onChallenge();
    };
    const pages = new Set();
    const watchPage = page => { pages.add(page); page.on('framenavigated', onFrame); };
    for (const page of context.pages()) watchPage(page);
    context.on('page', watchPage);
    context.on('response', onResponse);
    return () => {
      context.off('page', watchPage); context.off('response', onResponse);
      for (const page of pages) page.off('framenavigated', onFrame);
    };
  }
  async verify(context) {
    const openPages = context.pages().filter(p => !p.isClosed());
    const sitePages = openPages.filter(p => p.url().startsWith(`${this.origin}/`));
    const hostedPages = openPages.filter(p => {
      try {
        const u = new URL(p.url());
        return ['https://pay.openai.com', 'https://checkout.stripe.com'].includes(u.origin) && u.pathname.startsWith('/c/pay/');
      } catch { return false; }
    });
    // A healthy first tab must not hide an upgrade/challenge page in another tab.
    for (const candidate of [...sitePages, ...hostedPages]) {
      if (await this.hasChallenge(candidate)) return { kind: 'attention' };
    }
    let page = sitePages[0] ?? openPages[0];
    if (!page || page.isClosed()) throw new AppError('BROWSER_CLOSED', '浏览器已关闭。');
    if (await this.hasChallenge(page)) return { kind: 'attention' };
    let helperPage = null;
    let keepHelper = false;
    const timeout = Math.min(this.timeout, 15000);
    if (new URL(page.url()).origin !== this.origin) {
      if (!hostedPages.includes(page)) return { kind: 'attention' };
      helperPage = await context.newPage();
      try {
        await helperPage.goto(new URL('/', this.origin).href, { waitUntil: 'domcontentloaded', timeout });
      } catch {
        if (await this.hasChallenge(helperPage)) { keepHelper = true; return { kind: 'attention' }; }
        await helperPage.close().catch(() => {});
        throw new AppError('VERIFICATION_FAILED', '会话验证未完成，浏览器可能已关闭或页面正在跳转。');
      }
      if (await this.hasChallenge(helperPage) || new URL(helperPage.url()).origin !== this.origin) {
        keepHelper = true;
        return { kind: 'attention' };
      }
      page = helperPage;
    }
    let result;
    try {
      result = await page.evaluate(async ({ timeout }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
          const response = await fetch('/api/auth/session', {
            credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
          });
          if (response.status === 403 || response.status === 429) return { kind: 'attention' };
          if (response.status === 401) return { kind: 'invalid', reason: 'unauthorized' };
          if (!response.ok) return { kind: 'http-error', status: response.status };
          if (response.redirected || response.headers.get('cf-mitigated') === 'challenge') return { kind: 'attention' };
          if (!response.headers.get('content-type')?.includes('json')) return { kind: 'attention' };
          const data = await response.json();
          // Classify here so no session body or upstream message crosses the browser boundary.
          if (data?.error) return { kind: 'invalid', reason: 'session-error' };
          if (!data?.user || typeof data.user !== 'object' || Array.isArray(data.user)) {
            return { kind: 'invalid', reason: 'no-user' };
          }
          if (typeof data.accessToken !== 'string' || !data.accessToken.trim()) {
            return { kind: 'invalid', reason: 'incomplete' };
          }
          // Neither the token nor the raw session response leaves this page evaluation.
          const plan = [data.account?.plan_type, data.account?.planType, data.user.plan, data.plan]
            .find(value => typeof value === 'string' && /^(?:free|go|plus|pro(?:[ _-]?(?:100|200|500))?)$/i.test(value));
          return { kind: 'authenticated', account: {
            ...(plan ? { plan: plan.toLowerCase().replace(/^pro[ _-]?(?=\d)/, '') } : {}),
            email: typeof data.user.email === 'string' ? data.user.email.slice(0, 254) : '',
            name: typeof data.user.name === 'string' ? data.user.name.slice(0, 120) : '',
          } };
        } catch (error) {
          if (controller.signal.aborted) return { kind: 'timeout' };
          if (error instanceof SyntaxError) return { kind: 'invalid-json' };
          return { kind: 'network' };
        }
        finally { clearTimeout(timer); }
      }, { timeout });
    } catch { throw new AppError('VERIFICATION_FAILED', '会话验证未完成，浏览器可能已关闭或页面正在跳转。'); }
    finally { if (helperPage && !keepHelper) await helperPage.close().catch(() => {}); }
    if (result.kind === 'http-error') throw new AppError('SESSION_NETWORK_ERROR', `会话验证接口返回 HTTP ${result.status}。`);
    if (result.kind === 'timeout') throw new AppError('SESSION_NETWORK_ERROR', `会话验证请求超时，${timeout / 1000} 秒内未读完响应。`);
    if (result.kind === 'invalid-json') throw new AppError('SESSION_NETWORK_ERROR', '会话验证接口返回了无法解析的 JSON。');
    return result;
  }
}
