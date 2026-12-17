import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeCheckout } from '../src/checkout-config.js';
import { normalizeEnvironment } from '../src/browser-config.js';
import { Store } from '../src/store.js';
import { BrowserRuntime } from '../src/browser-runtime.js';
import { SessionManager } from '../src/session-manager.js';
import { chromeFixtureTimeout, temporaryDirectory, listen, trackSockets, eventually } from './helpers.js';

// Test card and billing data are sent only to loopback fixtures.
const details = {
  plan: '200', cardNumber: '4242 4242 4242 4242', expiry: '12/32', cvc: '123',
  billing: { name: 'Fixture Cardholder', email: 'billing@example.test', country: 'US', line1: '10 Example Street', line2: 'Suite 2', city: 'Portland', region: 'OR', postalCode: '97204' },
};
const owner = 'checkout-owner-000001';

const plusFixture = { ...details, plan: 'plus', billing: {
  ...details.billing, name: 'Avery Example', line1: '16 Example Road', line2: 'Room 2',
} };
const fixtureEmail = 'fixture@example.test';

async function allowOnlyLoopback(context, state) {
  await context.route('**/*', route => {
    if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
    state.externalRequests++;
    return route.abort();
  });
}

// These scripts decorate the existing payment-frame fixtures and report only a validation boolean to the merchant.
function acceptanceFrame(kind, merchantOrigin) {
  const billing = plusFixture.billing;
  const fields = kind === 'card'
    ? { number: ['测试卡号', plusFixture.cardNumber.replace(/ /g, '')], expiry: ['有效期', plusFixture.expiry], cvc: ['安全码', plusFixture.cvc] }
    : { name: ['持卡人姓名', billing.name], country: ['国家或地区', billing.country], addressLine1: ['街道地址', billing.line1],
      addressLine2: ['地址补充', billing.line2], locality: ['城市', billing.city], administrativeArea: ['州', billing.region], postalCode: ['邮政编码', billing.postalCode] };
  return `<style>
    *{box-sizing:border-box}body{margin:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;color:#182a37}
    form{display:grid;grid-template-columns:${kind === 'card' ? '2fr 1fr 1fr' : '1fr 1fr'};gap:9px 12px}
    label{display:grid;gap:4px;color:#405666;font-size:12px}input,select{width:100%;height:32px;border:1px solid #ccd6db;
      border-radius:5px;background:#fff;color:#142b39;padding:4px 9px;font:14px -apple-system,BlinkMacSystemFont,sans-serif}
    [aria-hidden=true]{display:none}
  </style><script>
    const fields = ${JSON.stringify(fields)};
    const form = document.querySelector('form');
    for (const [name, [label]] of Object.entries(fields)) {
      const input = form.elements.namedItem(name);
      if (name === 'number' || name === 'cvc') input.type = 'password';
      const wrapper = document.createElement('label');
      wrapper.textContent = label;
      input.before(wrapper); wrapper.append(input);
    }
    function report() {
      const complete = Object.entries(fields).every(([name, [, value]]) => form.elements.namedItem(name).value === value);
      parent.postMessage({ kind: '${kind}', complete }, '${merchantOrigin}');
    }
    form.addEventListener('input', report); form.addEventListener('change', report); report();
  </script>`;
}

function acceptanceCheckout(paymentOrigin) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>ChatGPT Plus · 本地模拟验收</title>
    <style>
      *{box-sizing:border-box}body{margin:0;background:#f1f5f6;color:#172d3a;font:15px -apple-system,BlinkMacSystemFont,sans-serif}
      main{max-width:910px;margin:34px auto;background:white;border:1px solid #cedbdf;border-radius:14px;overflow:hidden}
      header{background:#163442;color:white;padding:22px 32px}header span{color:#b6d7da;font-size:13px}h1{font-size:28px;margin:7px 0 2px}
      form{padding:20px 32px 24px}h2{font-size:16px;margin:15px 0 8px}p{margin:4px 0 12px;color:#48606b}iframe{border:0;width:100%;display:block}
      input[type=email]{height:32px;width:100%;padding:6px 9px;border:1px solid #ccd6db;border-radius:5px;font:14px sans-serif}
      footer{display:flex;align-items:center;justify-content:space-between;border-top:1px solid #d9e3e6;margin-top:12px;padding-top:16px}
      output{color:#1d6359}button{background:#126b60;color:white;border:0;border-radius:6px;padding:10px 30px;font:600 15px sans-serif}button:disabled{opacity:.45}
    </style><main><header><span>本地模拟验收 · 虚构账单资料</span><h1>ChatGPT Plus</h1></header>
    <form method="post" action="/charge"><input type="hidden" name="plan" value="plus">
      <p>当前套餐为免费版，所选套餐为 Plus。</p>
      <h2><label for="email">账单邮箱</label></h2><input id="email" type="email" name="email" autocomplete="email">
      <h2>付款方式</h2><iframe title="Card" src="${paymentOrigin}/card" height="65"></iframe>
      <h2>账单地址</h2><div id="address"></div>
      <footer><output>等待填写付款资料</output><button id="confirm" type="submit" disabled>订阅</button></footer>
    </form></main>
    <script>
      const ready = { card: false, address: false };
      const button = document.getElementById('confirm');
      const email = document.getElementById('email');
      function validate() {
        button.disabled = !(ready.card && ready.address && email.value === ${JSON.stringify(fixtureEmail)});
        document.querySelector('output').textContent = button.disabled ? '等待填写付款资料' : '资料已核对，等待人工确认';
      }
      email.addEventListener('input', validate);
      let requested = false;
      addEventListener('message', event => {
        if (event.origin !== '${paymentOrigin}') return;
        const card = document.querySelector('[title="Card"]');
        const address = document.querySelector('[title="Address"]');
        if (!requested && event.source === card.contentWindow && event.data === 'card-entered') {
          requested = true;
          document.documentElement.dataset.beforeAddress = JSON.stringify({ confirmationDisabled: button.disabled, addressPresent: !!address });
          setTimeout(() => {
            const frame = document.createElement('iframe');
            frame.title = 'Address'; frame.src = '${paymentOrigin}/address'; frame.height = '245';
            document.getElementById('address').append(frame);
          }, 100);
        }
        const kind = event.source === card.contentWindow ? 'card' : event.source === address?.contentWindow ? 'address' : null;
        if (kind && event.data?.kind === kind) { ready[kind] = event.data.complete === true; validate(); }
      });
    </script></html>`;
}

async function harness(t, { currentPlan = null, mode = 'valid', entryLabel = null, entryDelay = 0, confirmationLabel = 'Subscribe', confirmationDelay = 0, savedCard = false, billingForm = true } = {}) {
  const root = await temporaryDirectory();
  const key = path.join(root, 'key.pem'), cert = path.join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  const tls = { key: await fs.readFile(key), cert: await fs.readFile(cert) };
  const state = { mode, currentPlan, checkoutVisits: 0, charged: 0, savedCardUpdates: 0, plan: null };
  const acceptance = mode === 'plus-acceptance';
  const payment = https.createServer(tls, (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/update-saved-card') { state.savedCardUpdates++; return response.end('updated'); }
    if (request.url === '/card') return response.end(`<!doctype html>
      ${savedCard ? `<div role="tablist"><button role="tab" aria-selected="true" id="saved-tab">已保存</button><button role="tab" aria-selected="false" id="new-tab">银行卡</button></div>
        <section id="saved-card"><input autocomplete="cc-number" value="saved-card" disabled><input autocomplete="cc-exp" value="05/20" aria-invalid="true"><input autocomplete="cc-csc" disabled><button id="update-saved">更新</button></section>` : ''}
      <form id="new-card" ${savedCard ? 'hidden' : ''}>
      <input aria-label="Card number" name="number" autocomplete="cc-number">
      <input aria-label="Expiry" name="expiry" autocomplete="cc-exp">
      <input aria-label="CVC" name="cvc" autocomplete="cc-csc">
      <button type="submit" hidden>hidden</button></form>
      <script>document.querySelector('#new-card [name=number]').addEventListener('input', () => parent.postMessage('card-entered', '*'));</script>
      ${savedCard ? `<script>
        document.getElementById('new-tab').onclick = () => {
          setTimeout(() => { document.getElementById('saved-card').hidden = true; }, 500);
          document.getElementById('new-card').hidden = false;
          document.getElementById('saved-tab').setAttribute('aria-selected', 'false');
          document.getElementById('new-tab').setAttribute('aria-selected', 'true');
        };
        document.getElementById('update-saved').onclick = () => fetch('/update-saved-card', { method: 'POST' });
      </script>` : ''}${acceptance ? acceptanceFrame('card', `https://127.0.0.1:${sitePort}`) : ''}`);
    response.end(`<!doctype html><form>
      <input name="name" id="billingAddress-nameInput" autocomplete="billing name">
      <select name="country" id="billingAddress-countryInput" autocomplete="billing country"><option value="CA">Canada</option><option value="US">United States</option></select>
      <input name="addressLine1" autocomplete="billing address-line1">
      <input name="addressLine2" autocomplete="billing address-line2">
      <input name="locality" autocomplete="billing address-level2">
      <input autocomplete="billing address-level1" aria-hidden="true" tabindex="-1">
      <select name="administrativeArea" autocomplete="billing address-level1"><option value="">Choose state</option><option value="OR">Oregon</option></select>
      <input name="postalCode" autocomplete="billing postal-code">
      <button type="submit" hidden>hidden</button></form>
      <script>document.querySelector('[name=postalCode]').addEventListener('input', () => parent.postMessage('billing-edited', '*'));</script>
      ${acceptance ? acceptanceFrame('address', `https://127.0.0.1:${sitePort}`) : ''}`);
  });
  const closePayment = trackSockets(payment);
  const paymentPort = await listen(payment);
  const paymentOrigin = `https://127.0.0.1:${paymentPort}`;
  let sitePort;
  const site = https.createServer(tls, async (request, response) => {
    const url = new URL(request.url, 'https://fixture.test');
    if (url.pathname === '/probe') {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ ip: '203.0.113.42' }));
    }
    if (url.pathname === '/api/auth/session') {
      response.setHeader('Content-Type', 'application/json');
      const valid = (request.headers.cookie || '').includes('__Secure-next-auth.session-token=valid-token');
      // Settings can supply a missing email only for an authenticated session.
      // An empty session must stay pending and never reach prefill.
      if (mode === 'empty-session') return response.end('{}');
      if (valid && mode === 'settings-identity') return response.end(JSON.stringify({ user:{}, accessToken:'fixture-access' }));
      return response.end(JSON.stringify(valid ? { user: { email: 'fixture@example.test' }, accessToken: 'fixture-access' } : {}));
    }
    if (mode === 'settings-identity' && url.pathname === '/settings/account') {
      if (!(request.headers.cookie || '').includes('__Secure-next-auth.session-token=valid-token')) {
        response.writeHead(401); return response.end();
      }
      state.accountReads = (state.accountReads || 0) + 1;
      response.setHeader('Content-Type','text/html; charset=utf-8');
      response.setHeader('Cache-Control','no-store');
      return response.end('<!doctype html><main><h1>Account</h1><div><div>Email</div>' +
        '<div><span>fixture@example.test</span><button aria-label="Change email: fixture@example.test"></button></div></div></main>');
    }
    if (url.pathname === '/charge') {
      state.charged++;
      if (acceptance) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const submitted = new URLSearchParams(Buffer.concat(chunks).toString());
        state.submittedPlan = submitted.get('plan');
        state.submittedFields = [...submitted.keys()].sort();
        const valid = request.method === 'POST' && state.currentPlan === 'free' && state.plan === 'plus' &&
          state.submittedPlan === 'plus' && submitted.get('email') === fixtureEmail && state.charged === 1 &&
          (request.headers.cookie || '').includes('__Secure-next-auth.session-token=valid-token');
        if (valid) state.currentPlan = 'plus';
        response.writeHead(valid ? 200 : 422, { 'Content-Type': 'text/html; charset=utf-8' });
        return response.end(valid ? '<main><h1>本地模拟订阅成功</h1><p>ChatGPT Plus · 模拟提交已收到一次。</p></main>' : '<h1>模拟提交未通过</h1>');
      }
      return response.end('charged');
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (['/team-sign-up', '/contact-sales'].includes(url.pathname)) return response.end('<!doctype html><h1>Organization plan</h1>');
    if (url.pathname === '/decoy') return response.end('<input name="number" autocomplete="cc-number"><input name="cvc" autocomplete="cc-csc">');
    if (url.pathname === '/checkout/session') {
      state.checkoutVisits++;
      state.plan = url.searchParams.get('plan');
      if (acceptance) return response.end(acceptanceCheckout(paymentOrigin));
      if (state.mode === 'slow') return;
      if (state.mode === 'foreign') {
        response.writeHead(302, { Location: `https://localhost:${sitePort}/checkout/foreign` });
        return response.end();
      }
      return response.end(`<!doctype html><h1>ChatGPT ${state.plan}</h1><form method="post" action="/charge">
        <input type="email" name="email" autocomplete="email">
        ${billingForm === true ? `<iframe title="Address" src="${paymentOrigin}/address" style="height:400px"></iframe>` : ''}
        ${billingForm === 'after-card' ? `<div id="late-address"></div><script>
          let revealed = false;
          addEventListener('message', event => {
            if (event.origin !== '${paymentOrigin}' || event.data !== 'card-entered' || revealed) return;
            revealed = true;
            setTimeout(() => {
              const frame = document.createElement('iframe');
              frame.title = 'Address'; frame.src = '${paymentOrigin}/address'; frame.style.height = '400px';
              document.getElementById('late-address').append(frame);
            }, 2200);
          });
        </script>` : ''}
        <iframe title="Card" src="${paymentOrigin}/card" style="height:250px"></iframe>
        <iframe title="Untrusted" src="https://localhost:${sitePort}/decoy"></iframe>
        ${state.mode === 'consent' ? '<label><input id="consent" type="checkbox" required>Review subscription terms</label>' : ''}
        <button id="confirm" type="submit">${confirmationLabel}</button></form>
        ${confirmationDelay ? `<script>
          addEventListener('message', event => {
            if (event.origin !== '${paymentOrigin}' || event.data !== 'billing-edited') return;
            document.getElementById('confirm').disabled = true;
            setTimeout(() => { document.getElementById('confirm').disabled = false; }, ${confirmationDelay});
          });
        </script>` : ''}`);
    }
    if (url.pathname === '/checkout/foreign') return response.end('<h1>Pro</h1><input name="number" autocomplete="cc-number"><button>Subscribe</button>');
    response.end(`<!doctype html><title>Local checkout fixture</title><div role="dialog">
      ${acceptance ? '<div><h3><span>免费版</span></h3><button type="button" disabled>你的当前套餐</button></div>' : ''}
      <button id="show-all" type="button">${acceptance ? '查看所有套餐' : 'View all plans'}</button>
      <section id="other-plans" hidden>
        ${['Go', 'Plus'].filter(name => state.mode !== 'no-go' || name !== 'Go').map(name => {
          if (acceptance && name === 'Plus') return '<div data-testid="plus-pricing-modal-column-wrapper"><div data-testid="plus-pricing-modal-column-top-half"><h3><span>Plus</span><span>推荐</span></h3><button type="button" data-plan="plus">升级至 Plus</button></div></div>';
          return `<div><h2>${name}</h2><button type="button" data-plan="${name.toLowerCase()}">${acceptance ? `升级至 ${name}` : state.currentPlan === name.toLowerCase() ? 'Your current plan' : entryLabel ?? `Get ${name}`}</button></div>`;
        }).join('')}
      </section>
      <div><h2>Pro</h2>
      ${['100', '200', '500'].map(tier => `<button type="button" role="radio" aria-checked="false" data-tier="${tier}">${tier}</button>`).join('')}
      <button id="entry" type="button">${entryLabel ?? 'Get Pro'}</button></div></div><script>
        let selected = '100';
        const current = ${JSON.stringify(state.currentPlan)};
        const entry = document.getElementById('entry');
        document.getElementById('show-all').onclick = event => {
          document.getElementById('other-plans').hidden = false;
          event.target.hidden = true;
        };
        for (const button of document.querySelectorAll('[data-plan]')) button.onclick = () => {
          location.href = '/checkout/session?plan=' + button.dataset.plan;
        };
        for (const radio of document.querySelectorAll('[role=radio]')) radio.onclick = () => {
          selected = radio.dataset.tier;
          for (const option of document.querySelectorAll('[role=radio]')) option.setAttribute('aria-checked', String(option === radio));
          entry.textContent = selected === current ? 'Your current plan' : ${JSON.stringify(entryLabel ?? 'Get Pro')};
          entry.disabled = selected === current;
        };
        entry.onclick = () => { setTimeout(() => { location.href = '/checkout/session?plan=' + selected; }, ${entryDelay}); };
      </script>`);
  });
  const closeSite = trackSockets(site);
  sitePort = await listen(site);
  const origin = `https://127.0.0.1:${sitePort}`;
  const store = new Store(path.join(root, 'data'));
  await store.init();
  store.readEnvironment = async () => normalizeEnvironment({ networkMode: 'system', regionMode: 'manual', engine: 'chrome' });
  const runtime = new BrowserRuntime({ origin, probeUrl: `${origin}/probe`, headless: true, ignoreHTTPSErrors: true, checkoutFrameOrigins: [paymentOrigin], timeout: chromeFixtureTimeout });
  if (acceptance) {
    state.externalRequests = 0;
    const launch = runtime.launch.bind(runtime);
    runtime.launch = async (...args) => {
      const context = await launch(...args);
      await allowOnlyLoopback(context, state);
      return context;
    };
  }
  const manager = new SessionManager(store, runtime);
  t.after(async () => {
    await manager.shutdown(); await closeSite(); await closePayment(); await fs.rm(root, { recursive: true, force: true });
  });
  return { manager, store, state, origin, paymentOrigin };
}

test('checkout validates card, expiry and billing without echoing sensitive inputs', () => {
  const result = normalizeCheckout(details, new Date('2026-11-12'));
  assert.equal(result.cardNumber, '4242424242424242');
  assert.equal(Object.hasOwn(result.billing, 'email'), false);
  for (const change of [{ cardNumber: '4242424242424241' }, { expiry: '01/20' }, { cvc: 'abcd' }, ...['unknown', 'free', 'business', 'enterprise', 'edu'].map(plan => ({ plan })), { billing: { ...details.billing, region: '' } }]) {
    assert.throws(() => normalizeCheckout({ ...details, ...change }, new Date('2026-11-12')), error => {
      assert.equal(error.code, 'INVALID_CHECKOUT');
      assert.equal(error.message.includes('4242'), false);
      return true;
    });
  }
});

test('chrome fills the checkout frames and releases the temporary profile', {
  timeout: 60000, skip: process.env.CHECKOUT_TEST_CHROME !== '1',
}, async t => {
  const { manager, store, state } = await harness(t);
  manager.start('valid-token', owner, { checkout: details });
  await eventually(() => ['checkout_ready', 'checkout_attention', 'error'].includes(manager.snapshot().status), 45000);
  assert.equal(manager.snapshot().status, 'checkout_ready', JSON.stringify(manager.snapshot()));
  assert.equal(manager.operation.checkout, null);
  assert.equal(state.charged, 0);
  await manager.stop();
  assert.deepEqual(await fs.readdir(store.sessions), []);
});

const personalChrome = {skip:process.env.CHECKOUT_TEST_CHROME !== '1',timeout:60000};
async function personalCheckout(t, {local = false, ...options} = {}) {
  const { PersonalRuntime, PersonalService } = await import('../src/personal-service.js');
  const { httpProxyFixture } = await import('./helpers.js');
  const {store, state, origin, paymentOrigin} = await harness(t,{currentPlan:'free',...options});
  const ports = [origin,paymentOrigin].map(value => Number(new URL(value).port));
  const proxy = local ? null : await httpProxyFixture({port:ports[0],loopbackPorts:ports});
  if (proxy) t.after(proxy.close);
  const runtime = new PersonalRuntime({origin,headless:true,ignoreHTTPSErrors:true,checkoutFrameOrigins:[paymentOrigin],timeout:chromeFixtureTimeout});
  const launch = runtime.launch.bind(runtime);
  state.externalRequests = 0;
  const launches=[];
  runtime.launch = async (...args) => {
    launches.push({bridge:!!args[1],mode:args[2].environment.networkMode,testing:args[2].testing});
    const context = await launch(...args);
    await allowOnlyLoopback(context,state);
    await context.route('https://localhost:*/decoy',route => route.abort());
    if (!local) await context.route('https://www.cloudflare.com/cdn-cgi/trace',route => route.fulfill({
      contentType:'text/plain',body:'ip=203.0.113.42\nloc=PH\n',
    }));
    return context;
  };
  const service = new PersonalService({root:path.join(store.root,'personal'),runtime});
  await service.init();
  t.after(() => service.shutdown());
  if (local) {
    await service.command('useLocalNetwork');
    assert.deepEqual(launches,[]);
  } else {
    await service.command('test',{config:proxy.config});
    await eventually(() => service.snapshot().status !== 'testing');
  }
  assert.equal(service.snapshot().status,'network_ok',JSON.stringify(service.snapshot()));
  await service.command('login',{token:'valid-token'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,options.mode === 'empty-session' ? 'awaiting_account' : 'authenticated',JSON.stringify(service.snapshot()));
  const window = service.manager.operation.context;
  assert.equal(state.checkoutVisits,0);
  return {service,state,window,origin,paymentOrigin,proxy,launches};
}

test('personal Chrome: empty session cannot proceed to checkout',personalChrome,async t=>{
  const {service,state}=await personalCheckout(t,{mode:'empty-session',local:true});
  await assert.rejects(service.command('fill',{plan:'plus',card:plusFixture}),{code:'NOT_VERIFIED'});
  assert.equal(state.accountReads ?? 0,0);
  assert.equal(state.checkoutVisits,0);
  assert.equal(state.charged,0);
  assert.equal(state.externalRequests,0);
});

test('personal Chrome: local network reaches the real account-check and prefill code without any proxy or exit-page visit',personalChrome,async t=>{
  const {service,state,window,launches}=await personalCheckout(t,{mode:'settings-identity',local:true});
  assert.deepEqual(launches,[{bridge:false,mode:'system',testing:false}]);
  assert.equal(service.store.node,null);
  assert.equal(service.snapshot().account.source,'settings');
  assert.equal(state.accountReads,1);
  await service.command('fill',{plan:'plus',card:plusFixture});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_ready');
  assert.equal(state.accountReads,2);
  assert.equal(service.manager.operation.context,window);
  assert.equal(state.checkoutVisits,1);
  assert.equal(state.charged,0);
  assert.equal(state.externalRequests,0);
  await service.stop();
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});

for (const plan of ['go','plus','100','200','500']) test(`personal Chrome: verify, select ${plan} and prefill in the same local window with no submission`,personalChrome, async t => {
  const mode = plan === 'plus' ? 'plus-acceptance' : 'valid';
  const {service,state,window,origin,paymentOrigin,proxy} = await personalCheckout(t,{mode});
  await service.command('fill',{plan,card:{...plusFixture,plan,autoPay:true},autoPay:true});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_ready',JSON.stringify(service.snapshot()));
  assert.equal(service.manager.operation.context,window);
  assert.equal(state.charged,0);
  assert.equal(state.checkoutVisits,1);
  assert.equal(state.externalRequests,0);
  assert.ok(proxy.stats.targets.includes(new URL(origin).host));
  assert.ok(proxy.stats.targets.includes(new URL(paymentOrigin).host));
  assert.equal(state.plan,plan);
  assert.equal(await window.pages()[0].locator('[name=email]').inputValue(),'fixture@example.test');
  assert.equal(await window.pages()[0].frames().find(f => f.url() === paymentOrigin + '/card').locator('[name=number]').inputValue(),'4242424242424242');
  assert.equal(service.manager.operation.checkout,null);
  await service.stop();
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});

test('personal Chrome: missing session email uses the same browser account settings twice before prefill',personalChrome,async t => {
  const {service,state,window}=await personalCheckout(t,{mode:'settings-identity'});
  assert.equal(state.accountReads,1);
  assert.deepEqual(service.snapshot().account,{email:fixtureEmail,source:'settings',plan:null});
  const [home] = window.pages();
  await service.command('fill',{plan:'plus',card:plusFixture});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_ready');
  assert.equal(state.accountReads,2);
  assert.equal(window.pages().length,1);
  assert.equal(window.pages()[0],home);
  assert.equal(await home.locator('[name=email]').inputValue(),fixtureEmail);
  assert.equal(state.checkoutVisits,1);
  assert.equal(state.charged,0);
  assert.equal(state.externalRequests,0);
  await service.stop();
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});

test('personal Chrome: manual handoff opens one checkout with empty card fields and no order',personalChrome,async t => {
  const {service,state,window,paymentOrigin}=await personalCheckout(t);
  const reply=await service.command('fill',{plan:'plus',manual:true,card:plusFixture,remember:true,autoPay:true});
  assert.equal(reply.profile,undefined);
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_open',service.snapshot().error?.message);
  const card=window.pages()[0].frameLocator('iframe[src="'+paymentOrigin+'/card"]');
  for (const key of ['number','expiry','cvc']) assert.equal(await card.locator('[name='+key+']').inputValue(),'');
  const billing=window.pages()[0].frameLocator('iframe[src="'+paymentOrigin+'/address"]');
  for (const key of ['name','addressLine1','locality']) assert.equal(await billing.locator('[name='+key+']').inputValue(),'');
  assert.equal(state.checkoutVisits,1);
  assert.equal(state.charged,0);
  assert.equal(state.externalRequests,0);
  assert.equal(service.manager.operation.checkout,null);
  await service.stop();
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});

test('personal Chrome: when billing is missing, manual recovery reuses the original checkout without submitting',personalChrome,async t => {
  const {service,state,window}=await personalCheckout(t,{billingForm:false});
  await service.command('fill',{plan:'plus',card:plusFixture});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_attention');
  assert.match(service.snapshot().error.message,/账单地址/);
  assert.equal(service.manager.operation.checkout,null);
  assert.equal(state.charged,0);
  await service.command('fill',{plan:'plus',manual:true});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'checkout_open',service.snapshot().error?.message);
  assert.equal(service.manager.operation.context,window);
  assert.equal(state.checkoutVisits,1);
  assert.equal(state.charged,0);
  assert.equal(state.externalRequests,0);
  await service.stop();
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});
