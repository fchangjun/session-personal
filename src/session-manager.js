import { setTimeout as wait } from 'node:timers/promises';
import { AppError, publicError } from './errors.js';
import { parseSessionInput } from './auth.js';
import { extractTokenPreview } from '../public/token-hints.js';
import { BrowserRuntime } from './browser-runtime.js';
import { systemEnvironment } from './system-environment.js';
import { normalizeCheckout } from './checkout-config.js';
import { findSubscriptionPlan } from '../public/subscription-plans.js';

const idle = () => ({ status: 'idle', message: '准备就绪，等待启动', exitIp: '', account: null, error: null });

export class SessionManager {
  constructor(store, runtime = new BrowserRuntime(), { leaseMs = 150000, accountRetryDelays = null, probeLocalNetwork = true } = {}) {
    this.store = store;
    this.runtime = runtime;
    this.state = idle();
    this.operation = null;
    this.leaseMs = leaseMs;
    this.accountRetryDelays = accountRetryDelays;
    this.probeLocalNetwork = probeLocalNetwork;
    this.timer = setInterval(() => {
      if (this.operation && Date.now() - this.operation.heartbeat > this.leaseMs) void this.stop();
    }, 5000);
    this.timer.unref();
  }
  snapshot() {
    const operation = this.operation;
    return { ...this.state, active: Boolean(operation) };
  }
  assertIdle() {
    if (this.shuttingDown) throw new AppError('SHUTTING_DOWN', '服务正在关闭，请重新启动工具。', 503);
    if (this.operation) throw new AppError('BUSY', '当前已有操作，请先关闭并清理本次会话。', 409);
  }
  validateOwner(owner) {
    if (typeof owner !== 'string' || !/^[a-zA-Z0-9-]{16,64}$/.test(owner)) throw new AppError('INVALID_OWNER', '请刷新工具页面后重试。');
  }
  begin(owner, testing = false) {
    this.assertIdle(); this.validateOwner(owner);
    const operation = { owner, testing, heartbeat: Date.now(), cancelled: false, closing: false, challengeSequence: 0, abort: new AbortController() };
    this.operation = operation;
    this.state = { ...idle(), status: 'starting', message: testing ? '正在测试网络连接…' : '正在启动独立浏览器…' };
    return operation;
  }
  guard(operation, sequence) {
    if (operation.cancelled || this.operation !== operation) throw new AppError('CANCELLED', '会话已取消。');
    if (sequence !== undefined && sequence !== operation.challengeSequence) {
      throw new AppError('VERIFICATION_REQUIRED', '页面遇到网站安全验证。请先在浏览器中完成验证，再核对账号与订单。');
    }
  }
  transition(operation, status, message, extra = {}) {
    this.guard(operation);
    if (status === 'awaiting_verification' && operation.checkout && !operation.accountEmail && !operation.expectedEmail) {
      // There is no identity against which to check the next login.
      operation.checkout = null;
      message += ' 尚未确认原账号，已清空付款资料。请核对账号后重新填写。';
    }
    this.state = { ...this.state, status, message, ...extra };
  }
  start(input, owner, { openPricing = false, subscriptionPlan, openProPricing = false, checkout } = {}) {
    this.assertIdle();
    const details = checkout == null ? null : normalizeCheckout(checkout);
    const requestedPlan = openPricing === true || openProPricing === true || details
      ? subscriptionPlan ?? details?.plan ?? '200' : null;
    if (requestedPlan !== null && !findSubscriptionPlan(requestedPlan) || details && details.plan !== requestedPlan) {
      throw new AppError('INVALID_CHECKOUT', '请选择有效套餐，预填套餐应与所选套餐一致。');
    }
    let token = parseSessionInput(input);
    const operation = this.begin(owner);
    // Hints may veto billing on a mismatch. They never establish identity.
    operation.expectedEmail = details ? extractTokenPreview(input).email.trim().toLowerCase() : '';
    operation.subscriptionPlan = requestedPlan;
    operation.selectPaidPlan = Boolean(requestedPlan && (details || findSubscriptionPlan(subscriptionPlan)?.checkout));
    operation.checkout = details;
    operation.task = this.run(operation, token);
    token = null;
    return this.snapshot();
  }
  async testProxy(owner) {
    const operation = this.begin(owner, true);
    operation.task = this.run(operation, null);
    await operation.task;
    if (operation.cancelled) throw new AppError('CANCELLED', '连接测试已取消。');
    if (this.state.error) throw new AppError(this.state.error.code, this.state.error.message, 502);
    return this.snapshot();
  }
  async run(operation, token) {
    let failed = false;
    try {
      let environment = await this.store.readEnvironment(); this.guard(operation);
      this.state = { ...this.state, environment };
      const useProxy = environment.networkMode !== 'system';
      if (useProxy) {
        const config = await this.store.read(); this.guard(operation);
        if (!config) throw new AppError('PROXY_REQUIRED', '请先保存代理配置，或选择使用本机网络。');
        operation.bridge = await this.runtime.bridge(config, { signal: operation.abort.signal }); this.guard(operation);
      }
      if (environment.regionMode === 'system') {
        environment = await systemEnvironment(environment); this.guard(operation);
        this.state = { ...this.state, environment };
      }
      // Local desktop sessions go straight to the site. Proxy sessions and
      // explicit connectivity tests always check their route first.
      const checkExit = useProxy || operation.testing || this.probeLocalNetwork;
      let exitIp = '';
      if (checkExit && !operation.testing && this.runtime.probeBeforeLogin) {
        this.transition(operation, 'checking_proxy', '正在后台复查节点出口…');
        exitIp = await this.runtime.probeBeforeLogin(operation.bridge, { environment, signal:operation.abort.signal });
        this.guard(operation);
      }
      operation.directory = await this.store.createSession(environment.engine); this.guard(operation);
      this.transition(operation, 'starting', operation.testing ? '正在启动浏览器验证连接…' : '正在按所选环境启动独立浏览器…');
      operation.context = await this.runtime.launch(operation.directory, operation.bridge, { testing: operation.testing, environment });
      operation.context.on('close', () => { if (!operation.closing) void this.stop(); });
      this.guard(operation);
      const initialSequence = operation.challengeSequence;
      if (!operation.testing) {
        operation.unwatch = this.runtime.watch?.(operation.context, () => {
          if (this.operation !== operation || operation.closing || operation.cancelled || this.state.status === 'error') return;
          operation.challengeSequence++;
          const interrupted = ['checkout_open', 'checkout_ready', 'checkout_attention'].includes(this.state.status);
          if (interrupted) {
            operation.interruptedCheckout = { status: this.state.status, message: this.state.message, error: this.state.error };
          }
          if (this.state.status === 'authenticated' || interrupted) {
            this.transition(operation, 'awaiting_verification', '当前页面遇到网站安全验证，尚未确认页面可用。请在浏览器中处理后点击“重新检查登录”。');
          }
        });
      }
      if (checkExit && !exitIp) {
        this.transition(operation, 'checking_proxy', useProxy ? '正在通过浏览器检查代理出口…' : '正在通过浏览器检查本机网络出口…');
        exitIp = await this.runtime.probe(operation.context, {
          networkMode: environment.networkMode, signal: operation.abort.signal, bridge: operation.bridge,
        });
      }
      this.guard(operation);
      this.transition(operation, 'verifying', operation.testing ? '网络连接正常' : '正在恢复并验证登录…', { exitIp });
      if (operation.testing) return;
      await this.runtime.inject(operation.context, token);
      token = null;
      this.guard(operation);
      // Verify on ChatGPT before an organization plan redirects to a sales page.
      // Personal paid plans stay on the ChatGPT root document, so load their pricing view directly once.
      const initialPath = operation.selectPaidPlan ? findSubscriptionPlan(operation.subscriptionPlan)?.path : undefined;
      await this.runtime.navigate(operation.context, { path: initialPath }); this.guard(operation);
      await this.check(operation, initialSequence);
    } catch (error) {
      failed = true;
      if (!operation.cancelled) this.state = { ...this.state, status: 'error', message: publicError(error).message, error: publicError(error), account: null };
    } finally {
      token = null;
      if (failed || operation.testing || operation.cancelled) await this.cleanup(operation);
    }
  }
  async readAccount(operation, sequence) {
    // Only the personal app's initial, login-only flow can wait for the site
    // to finish signing in. Never repeat a login or checkout.
    if (!this.accountRetryDelays || operation.accountEmail !== undefined ||
        operation.subscriptionPlan || operation.checkout) {
      return this.runtime.verify(operation.context);
    }
    const deadline = Date.now() + 8000;
    for (let index = 0; ; index++) {
      this.guard(operation);
      if (sequence !== operation.challengeSequence) return {kind:'attention'};
      let result;
      try {
        result = await this.runtime.verify(operation.context, {
          beforeSettings: () => {
            this.guard(operation);
            if (sequence !== operation.challengeSequence) return false;
            // A slow first response may have spent the entire retry budget.
            if (index === 0 && Date.now() + this.accountRetryDelays[0] < deadline) return false;
            this.transition(operation, 'checking_account', '正在官网「设置 → 账户」核对登录邮箱…');
            return true;
          },
        });
      } catch (error) {
        // A page navigation can destroy the JS context while the site loads.
        if (error.code !== 'VERIFICATION_FAILED') throw error;
        result = {kind:'navigating'};
      }
      this.guard(operation);
      if (sequence !== operation.challengeSequence) return {kind:'attention'};
      const missing = result.kind === 'invalid' && ['no-user','incomplete'].includes(result.reason);
      const noEmail = result.kind === 'authenticated' && !result.account?.email?.includes('@');
      if (!missing && !noEmail && result.kind !== 'navigating') return result;
      const delay = this.accountRetryDelays[index];
      if (delay === undefined || Date.now() + delay > deadline) {
        return {kind:'account-pending',reason:noEmail ? 'no-email' : result.reason};
      }
      this.transition(operation,'checking_account','Chrome 已打开，正在等待官网返回账号信息…');
      await wait(delay,undefined,{signal:operation.abort.signal});
    }
  }
  async check(operation, challengeSequence = operation.challengeSequence) {
    const result = await this.readAccount(operation, challengeSequence);
    this.guard(operation);
    if (result.kind === 'authenticated') {
      const email = result.account?.email?.trim().toLowerCase() || '';
      const resumed = operation.accountEmail !== undefined;
      if ((resumed && (!email || email !== operation.accountEmail) && operation.subscriptionPlan) ||
          (operation.checkout && (!email || (operation.expectedEmail && email !== operation.expectedEmail)))) {
        // Never resume a prepared order or bind an old credential to a new identity.
        operation.checkout = null;
        operation.interruptedCheckout = null;
        operation.checkoutTarget = null;
        this.transition(operation, 'account_changed', '无法确认是同一账号，已取消填卡。请关闭本次会话，重新登录后选择付款方式。', { account: result.account });
        return;
      }
      // Bind the first identity even when a challenge races its response.
      operation.accountEmail = email;
      if (operation.challengeSequence !== challengeSequence) {
        this.transition(operation, 'awaiting_verification', '检查期间页面遇到网站安全验证。请在浏览器中处理后重新核对账号。');
        return;
      }
      this.transition(operation, 'authenticated', '登录已确认，可在浏览器中继续操作', { account: result.account, error: null });
      if (operation.interruptedCheckout) {
        const previous = operation.interruptedCheckout;
        operation.interruptedCheckout = null;
        if (previous.status === 'checkout_attention' ||
            this.runtime.checkoutIsCurrent?.(operation.checkoutTarget, operation.subscriptionPlan)) {
          this.transition(operation, previous.status, previous.message, { error: previous.error ?? null });
        } else {
          this.transition(operation, 'payment_action_required', '原结账页已变化，请在浏览器中核对订单，避免重复付款。');
        }
        return;
      }
      if (operation.resumeOnCurrentPricingPage || operation.selectPaidPlan && !operation.planOpened) await this.prepareCheckout(operation);
      else if (operation.subscriptionPlan && !operation.planOpened) {
        this.transition(operation, 'opening_plan', '登录已确认，正在打开所选套餐页面…');
        await this.runtime.openPlan(operation.context, operation.subscriptionPlan);
        this.guard(operation);
        if (operation.challengeSequence !== challengeSequence) {
          this.transition(operation, 'awaiting_verification', '套餐页面需要网站验证，请在浏览器中处理后重新检查登录。');
          return;
        }
        operation.planOpened = true;
        const plan = findSubscriptionPlan(operation.subscriptionPlan);
        this.transition(operation, 'authenticated', `登录已确认。${plan.help || `已打开 ${plan.name} 套餐页面，请在官方页面继续。`}`);
      }
    } else if (result.kind === 'account-pending') {
      const message = result.reason === 'signin-required' ? '官网要求重新登录' :
        result.reason === 'settings-unavailable' ? '未能从官网账户页核对邮箱' :
        result.reason === 'no-user' ? '官网暂未返回登录账号' :
        result.reason === 'no-email' ? '官网暂未返回账号邮箱' :
        result.reason === 'incomplete' ? '官网返回的会话数据暂不完整' : '官网页面仍在跳转';
      this.transition(operation, 'awaiting_account', message, { account:null, error:null });
    } else if (result.kind === 'attention') {
      this.transition(operation, 'awaiting_verification', '网站要求验证或暂时限制访问。请在浏览器中处理后点击“重新检查”。');
    } else if (result.kind === 'invalid') {
      const message = result.reason === 'unauthorized' ? '官网未接受登录凭证（HTTP 401）。请确认本人账号已登录，再重新获取 sessionToken。' :
        result.reason === 'no-user' ? '官网未返回登录账号。请确认粘贴的是 sessionToken，或包含它的完整会话 JSON。' :
        result.reason === 'incomplete' ? '官网返回了账号信息，但会话数据不完整。请在官网确认登录状态后再试。' :
        '官网未确认登录。请核对本人账号的登录状态和凭证。';
      throw new AppError('SESSION_INVALID', message);
    } else throw new AppError('SESSION_NETWORK_ERROR', '浏览器未能完成会话验证请求，可能在连接或读取响应时中断。');
  }
  async prepareCheckout(operation) {
    const sequence = operation.challengeSequence;
    let details = operation.checkout;
    const reuseInitialPricingPage = !operation.initialNavigationConsumed || Boolean(operation.resumeOnCurrentPricingPage);
    operation.initialNavigationConsumed = true;
    operation.resumeOnCurrentPricingPage = false;
    let awaitingVerification = false;
    try {
      const planName = findSubscriptionPlan(operation.subscriptionPlan).name;
      const stages = {
        opening: `正在选择 ${planName} 并打开结账页…`,
        filling: '正在填写银行卡资料…',
        billing: '正在等待并填写账单地址…',
        review: '正在核对已填资料，等待确认按钮就绪…',
      };
      this.transition(operation, 'preparing_checkout', stages.opening, { error: null, checkoutPlan: null });
      operation.checkoutTarget ??= {};
      const result = await this.runtime.prepareCheckout(operation.context, details, {
        plan: operation.subscriptionPlan,
        target: operation.checkoutTarget,
        accountEmail: this.state.account?.email ?? '',
        reuseInitialPricingPage,
        guard: () => this.guard(operation, sequence),
        onStage: stage => this.transition(operation, 'preparing_checkout', stages[stage] ?? stages.review),
      });
      this.guard(operation, sequence);
      operation.planOpened = true;
      const message = details
        ? `${planName} 资料已填入。请在官方结账页核对套餐、金额与账单信息，然后确认订阅。`
        : `已进入 ${planName} 结账页。请在官网填写并确认订阅。`;
      this.transition(operation, details ? 'checkout_ready' : 'checkout_open', message, { checkoutPlan: result.plan, error: null });
    } catch (error) {
      if (!operation.cancelled) {
        if (operation.challengeSequence !== sequence) {
          awaitingVerification = true;
          operation.resumeOnCurrentPricingPage = true;
          const message = details
            ? '当前页面遇到网站安全验证。请在浏览器中完成验证后，点击下方按钮继续自动填写银行卡与账单地址（无需重新输入）。'
            : '当前页面遇到网站安全验证。请在浏览器中完成验证后，点击下方按钮继续进入所选套餐结账页。';
          this.transition(operation, 'awaiting_verification', message, { error: null });
          void operation.context?.pages?.()?.at(-1)?.bringToFront?.()?.catch?.(() => {});
        } else {
          const safe = publicError(error);
          this.transition(operation, 'checkout_attention', safe.message, { error: safe });
        }
      }
    } finally {
      if (!awaitingVerification || operation.cancelled) operation.checkout = null;
      details = null;
    }
  }
  retryCheckout(input, owner, plan = input?.plan) {
    const operation = this.operation;
    if (!operation || owner !== operation.owner || !['authenticated', 'checkout_open', 'checkout_attention'].includes(this.state.status)) {
      throw new AppError('CHECKOUT_NOT_READY', '请在当前会话完成登录或等待预填结束。', 409);
    }
    const details = input == null ? null : normalizeCheckout(input);
    if (!findSubscriptionPlan(plan)?.checkout || details && details.plan !== plan) {
      throw new AppError('INVALID_CHECKOUT', '请选择有效的个人付费套餐，预填套餐应与所选套餐一致。');
    }
    if (details && (!operation.accountEmail || this.state.account?.email?.trim().toLowerCase() !== operation.accountEmail)) {
      throw new AppError('ACCOUNT_EMAIL_MISSING', '无法核对原账号，请关闭会话并重新登录后再填卡。', 409);
    }
    operation.subscriptionPlan = plan;
    operation.checkout = details;
    operation.task = this.prepareCheckout(operation);
    return this.snapshot();
  }
  recheck(owner) {
    const operation = this.operation;
    if (!operation || owner !== operation.owner || !['awaiting_verification','awaiting_account'].includes(this.state.status)) throw new AppError('NOT_WAITING', '当前没有等待重新检查的会话。', 409);
    this.transition(operation, 'verifying', '正在重新检查登录状态…');
    operation.task = (async () => {
      try { await this.check(operation); }
      catch (error) {
        if (!operation.cancelled) this.state = { ...this.state, status: 'error', message: publicError(error).message, error: publicError(error), account: null };
        await this.cleanup(operation);
      }
    })();
    return this.snapshot();
  }
  heartbeat(owner) {
    if (this.operation?.owner === owner) this.operation.heartbeat = Date.now();
  }
  async release(owner) {
    if (this.operation?.owner === owner) await this.stop();
  }
  #closeContext(operation) {
    const context = operation.context;
    if (!context) return Promise.resolve();
    // Closing interrupts navigation, which also invokes cleanup from run().
    // A second close() may return before the first has flushed the profile.
    operation.contextClosePromise ??= Promise.resolve().then(() => context.close()).catch(error => {
      operation.contextClosePromise = null; // Keep the handle available for a retry.
      throw error;
    });
    return operation.contextClosePromise;
  }
  async stop() {
    const operation = this.operation;
    if (!operation) return this.snapshot();
    operation.cancelled = true;
    operation.abort.abort();
    operation.closing = true;
    this.state = { ...this.state, status: 'closing', message: '正在关闭浏览器并清理数据…', account: null, error: null };
    // Closing early interrupts pending navigation/verification. Resources acquired later
    // are caught by guard() and the run() finally block before releasing the lock.
    if (operation.context) await this.#closeContext(operation).catch(() => {});
    await operation.task;
    await this.cleanup(operation);
    return this.snapshot();
  }
  async cleanup(operation) {
    if (operation.cleanupPromise) return operation.cleanupPromise;
    operation.checkout = null;
    operation.checkoutTarget = null;
    operation.closing = true;
    operation.cleanupPromise = (async () => {
      let clean = true;
      operation.unwatch?.(); operation.unwatch = null;
      try { await this.#closeContext(operation); operation.context = null; } catch { clean = false; }
      try { await operation.bridge?.close(); operation.bridge = null; } catch { clean = false; }
      if (clean && operation.directory) {
        try { await this.store.removeSession(operation.directory); operation.directory = null; } catch { clean = false; }
      }
      if (this.operation === operation) {
        if (!clean) {
          this.state = { ...idle(), status: 'error', error: { code: 'CLEANUP_INCOMPLETE', message: '部分资源未能清理，请先关闭遗留浏览器，再点击“关闭并清理”重试。' }, message: '部分资源未能清理，请先关闭遗留浏览器，再点击“关闭并清理”重试。' };
          // Keep the operation lock and resource handles until a later cleanup succeeds.
          operation.cleanupPromise = null;
        } else {
          this.operation = null;
          if (operation.cancelled) this.state = { ...idle(), message: '浏览器已关闭，本次登录数据已清理' };
          else if (operation.testing && !this.state.error) this.state = { ...idle(), exitIp: this.state.exitIp, environment: this.state.environment, message: this.state.environment?.networkMode === 'system' ? '本机网络连接正常，可以开始登录' : '代理连接正常，可以开始登录' };
        }
      }
    })();
    return operation.cleanupPromise;
  }
  async shutdown() { this.shuttingDown = true; clearInterval(this.timer); await this.stop(); }
}
