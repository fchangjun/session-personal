import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PersonalService, PersonalRuntime, readTrace } from '../src/personal-service.js';
import { temporaryDirectory, eventually, websiteFixture, httpProxyFixture, socksProxyFixture } from './helpers.js';
import { completeCard, completeNode, defaultPlan, isExpired, plans, copyAddress } from '../desktop/rust/ui/model.js';
import { parseCardText } from '../public/card-parser.js';

const chrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const node = { host:'192.0.2.1', port:8080, protocol:'socks5', username:'sample', password:'fixture-password',width:1280,height:800 };
const billing = { name:'Example User',country:'PH',line1:'Example Lane',city:'Sample',region:'Metro Manila',postalCode:'1100' };
const card = {cardNumber:'4242424242424242',expiry:'12/35',cvc:'123',billing};

test('Personal · only complete input is usable and quote data never invents missing local prices',() => {
  assert.equal(completeNode(node,false),true);
  for (const key of ['username','host','password','port']) assert.equal(completeNode({...node,[key]:''},false),false);
  assert.equal(completeNode({...node,password:''},true),true);
  assert.equal(completeCard(card,null),true);
  assert.equal(completeCard({...card,cvc:''},{}),false);
  assert.equal(completeCard({...card,cardNumber:'',expiry:''},{}),true);
  assert.equal(completeCard({...card,billing:{...billing,country:'US',region:''}},null),false);
  assert.equal(isExpired('01/20',new Date(2026,10,1)),true);
  assert.equal(isExpired('01/2020',new Date(2026,10,1)),true);
  assert.equal(isExpired('11/2026',new Date(2026,10,30)),false);
  assert.equal(isExpired('13/30'),true);
  assert.equal(completeCard({...card,expiry:'01/2020'},null),false);
  assert.equal(isExpired('11/26',new Date(2026,10,30)),false);
  assert.deepEqual(plans.map(p=>p.id),['free','go','plus','100','200','500']);
  assert.equal(plans[1].ph,undefined);
  assert.equal(defaultPlan('plus','plus'),'');
  assert.equal(defaultPlan('free','go'),'go');
  assert.equal(defaultPlan('free','business'),'plus');
  assert.equal(copyAddress({...card,...billing}),'Example User\nPhilippines\nExample Lane\nSample\nMetro Manila\n1100');
});

test('Personal · pasted expiry and security code stay separate from the card number', () => {
  for (const raw of [
    '4242424242424242 12/35 123',
    '4242 4242 4242 4242 12/2035 123',
    '4242424242424242\n12/35\n123',
    '4242-4242-4242-4242|12|35|123',
    '4242424242424242 12 35 123',
    '4242424242424242 123 12/35',
    '卡号：4242 4242 4242 4242\n有效期：12/35\n安全码：123',
  ]) {
    const parsed = parseCardText(raw);
    assert.equal(parsed.cardNumber,'4242 4242 4242 4242');
    assert.equal(parsed.expiry,'12/35');
    assert.equal(parsed.cvc,'123');
  }
  for (const raw of ['378282246310005 12/35 1234','3782 822463 10005 12 2035 1234']) {
    const parsed = parseCardText(raw);
    assert.equal(parsed.cardNumber,'3782 822463 10005');
    assert.equal(parsed.expiry,'12/35');
    assert.equal(parsed.cvc,'1234');
  }
  assert.equal(parseCardText('4242424242424242 | 12/35 | 123\n5555555555554444 | 02/34 | 456'),null);
});

test('Personal · a malformed or non-PH trace cannot establish a valid Philippine connection',async () => {
  assert.equal(readTrace('ip=203.0.113.9\r\nloc=PH\r\n'),'203.0.113.9');
  assert.equal(readTrace('loc=PH\nip=2001:db8::9\n'),'2001:db8::9');
  for (const fake of ['ip=bad\nloc=PH','ip=203.0.113.9\n','<div>loc=PH</div>']) assert.equal(readTrace(fake),null);
  assert.throws(()=>readTrace('ip=203.0.113.9\nloc=US\n'),{code:'COUNTRY_MISMATCH'});
  const runtime = new PersonalRuntime();
  const signal = new AbortController().signal;
  const calls = [];
  const page = {async goto(url) {
    calls.push(url);
    return {ok:()=>true,url:()=>url,request:()=>({redirectedFrom:()=>({})}),text:async ()=>'ip=203.0.113.9\nloc=PH\n'};
  }};
  await assert.rejects(runtime.probe({pages:()=>[page]},{networkMode:'system',signal}),{code:'PROXY_REQUIRED'});
  assert.equal(calls.length,0);
  await assert.rejects(runtime.probe({pages:()=>[page]},{networkMode:'proxy',signal}),{code:'PROXY_CHECK_FAILED'});
  assert.equal(calls.length,2);
});

async function serviceFixture(t,{ installed = true }={}) {
  const root = await temporaryDirectory();
  const vars = {email:'lin@example.test',plan:'free',prepared:[]};
  const runtime = {
    bridge:async () => ({ close:async()=>{} }),
    async launch() {
      const context = new EventEmitter();
      context.close = async()=>{};
      return context;
    },
    async probe() { return '203.0.113.9'; },
    async inject() {},
    async navigate(){},
    async verify(){return {kind:'authenticated',account:{email:vars.email,plan:vars.plan}};},
    async prepareCheckout(_context,details,{plan}) {
      vars.prepared.push({details,plan}); return {plan};
    },
  };
  const service = new PersonalService({root,runtime,installed:async()=>installed,legacy:{
    async listPublicCards(){return [{id:'test',billing,expiry:card.expiry,brand:'Visa',last4:'4242',
      recharges:[{email:vars.email,verified:true,at:'2026-09-10',tokenHash:'private-test'}]}];},
    async readCard(){return card;},
  }});
  await service.init();
  t.after(async()=>{await service.shutdown(); await fs.rm(root,{recursive:true,force:true});});
  return {service,vars,root,runtime};
}
async function verified(service, config = node) {
  await service.command('test',{config});
  await eventually(()=>service.snapshot().status!=='testing');
  assert.equal(service.snapshot().status,'network_ok');
  await service.command('login',{token:'valid-token'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'authenticated');
}

test('Personal · an empty first response can settle in the same window without another login',async t => {
  const {service,runtime} = await serviceFixture(t);
  let checks = 0, injections = 0, navigations = 0, context;
  runtime.inject = async current => { context = current; injections++; };
  runtime.navigate = async () => { navigations++; };
  runtime.verify = async current => {
    assert.equal(current,context);
    checks++;
    if (checks === 1) return {kind:'invalid',reason:'no-user'};
    if (checks === 2) return {kind:'invalid',reason:'incomplete'};
    return {kind:'authenticated',account:{email:'lin@example.test'}};
  };
  await verified(service);
  assert.deepEqual([checks,injections,navigations],[3,1,1]);
  assert.equal(service.snapshot().account.email,'lin@example.test');
});

test('Personal · persistent empty account stays unverified and manual recheck reuses the window',async t => {
  const {service,runtime,vars} = await serviceFixture(t);
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  let injections=0, checks=0;
  runtime.inject=async()=>{injections++;};
  const success=runtime.verify;
  runtime.verify=async()=>{checks++;return {kind:'invalid',reason:'no-user'};};
  await service.command('login',{token:'fixture-session'});
  const operation=service.manager.operation;
  await operation.task;
  const state=service.snapshot();
  assert.equal(state.status,'awaiting_account');
  assert.equal(state.account,null);
  assert.equal(state.active,true);
  assert.equal(state.error,null);
  assert.ok(checks>1 && checks<=4);
  assert.doesNotMatch(JSON.stringify(state),/fixture-session|失效|重新获取|lin@example/);
  await assert.rejects(service.command('fill',{plan:'plus',manual:true}),{code:'NOT_VERIFIED'});
  await assert.rejects(service.command('legacy'),{code:'NOT_VERIFIED'});
  assert.equal(vars.prepared.length,0);
  runtime.verify=success;
  await service.command('recheck');
  await operation.task;
  assert.equal(service.manager.operation,operation);
  assert.equal(service.snapshot().status,'authenticated');
  assert.equal(injections,1);
});

test('Personal · cancelling account synchronization prevents any later check or account result',async t => {
  const {service,runtime} = await serviceFixture(t);
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  let checks=0;
  runtime.verify=async()=>{checks++;return {kind:'invalid',reason:'no-user'};};
  await service.command('login',{token:'fixture-session'});
  await eventually(()=>service.snapshot().status==='checking_account',3000);
  await service.command('stop');
  assert.equal(checks,1);
  assert.equal(service.snapshot().status,'idle');
  assert.equal(service.manager.operation,null);
  assert.equal(service.snapshot().account,null);
});

test('Personal · an interrupted navigation and missing email never establish an identity',async t => {
  const {service,runtime} = await serviceFixture(t);
  service.manager.accountRetryDelays = [15];
  let count = 0;
  runtime.verify=async()=>{
    if (++count === 1) throw Object.assign(new Error('test-only'),{code:'VERIFICATION_FAILED'});
    return {kind:'authenticated',account:{email:'',plan:'free'}};
  };
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  await service.command('login',{token:'fixture-session'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'awaiting_account');
  assert.match(service.snapshot().message,/邮箱/);
  assert.equal(service.snapshot().account,null);
  assert.equal(count,2);
  assert.ok(!JSON.stringify(service.snapshot()).includes('test-only'));
});

test('Personal · a verification challenge stops automatic account checks',async t => {
  const {service,runtime}=await serviceFixture(t);
  let challenge, checks=0;
  runtime.watch=(_ctx,notify)=>{challenge=notify;return ()=>{};};
  runtime.verify=async()=>{
    checks++;
    challenge();
    return {kind:'invalid',reason:'no-user'};
  };
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  await service.command('login',{token:'fixture-session'});
  await service.manager.operation.task;
  assert.equal(checks,1);
  assert.equal(service.snapshot().status,'awaiting_verification');
  assert.equal(service.snapshot().account,null);
  assert.equal(service.snapshot().active,true);
});

test('Personal · missing Chrome and missing credentials fail before any browser can launch',async t => {
  const {service} = await serviceFixture(t,{installed:false});
  assert.deepEqual(await service.command('boot'),{installed:false});
  await assert.rejects(service.command('useLocalNetwork'),{code:'CHROME_MISSING'});
  await assert.rejects(service.command('test',{config:node}),{code:'CHROME_MISSING'});
  await assert.rejects(service.command('login',{token:'valid-token'}),{code:'PROXY_REQUIRED'});
  await assert.rejects(service.command('legacy'),{code:'NOT_VERIFIED'});
  service.installed = async()=>true;
  await assert.rejects(service.command('test',{config:{...node,password:''}}),{code:'INVALID_PROXY'});
  assert.equal(service.manager.operation,null);
});

test('Personal · local selection discards the previous route and still requires an independently verified account',async t=>{
  const {service,runtime,vars}=await serviceFixture(t);
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  assert.equal(service.store.node.host,node.host);
  await assert.rejects(service.command('useLocalNetwork',{config:node}),{code:'INVALID_REQUEST'});
  const local=await service.command('useLocalNetwork',{});
  assert.deepEqual(local,{status:'network_ok',mode:'local'});
  assert.equal(service.store.node,null);
  assert.equal(service.store.environment.networkMode,'system');
  assert.equal(service.manager.operation,null);
  await assert.rejects(service.command('fill',{plan:'plus',card}),{code:'NOT_VERIFIED'});
  await assert.rejects(service.command('previous'),{code:'NOT_VERIFIED'});
  for (const method of ['bridge','probe','probeBeforeLogin']) runtime[method]=()=>assert.fail('unexpected '+method);
  await service.command('login',{token:'fixture-token'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'authenticated');
  await assert.rejects(service.command('test',{mode:'other',config:node}),{code:'BUSY'});
  vars.email='someone-else@example.test';
  assert.equal((await service.command('fill',{plan:'plus',card})).status,'account_changed');
  assert.equal(vars.prepared.length,0);
  await service.command('resetNetwork');
  await assert.rejects(service.command('login',{token:'fixture-token'}),{code:'PROXY_REQUIRED'});
  await assert.rejects(service.command('test',{mode:'local',config:node}),{code:'INVALID_REQUEST'});
  await assert.rejects(service.command('test',{mode:'unsupported',config:node}),{code:'INVALID_REQUEST'});
});

test('Personal · changing account between verification and prefill cancels the session before using a card',async t => {
  const {service,vars,root} = await serviceFixture(t);
  await verified(service);
  vars.email = 'another@example.test';
  const result = await service.command('fill',{card,plan:'plus',remember:true});
  assert.equal(result.status,'account_changed');
  assert.equal(service.manager.operation,null);
  assert.equal(vars.prepared.length,0);
  assert.deepEqual(await fs.readdir(root),['sessions']);
  assert.deepEqual(await fs.readdir(join(root,'sessions')),[]);
});

test('Personal · cancellation clears a pending check and cannot unlock authentication',async t => {
  const {service,runtime} = await serviceFixture(t);
  let unblock;
  runtime.probe = async (_ctx,{signal})=>new Promise(resolve => {
    unblock = () => resolve('203.0.113.9');
    signal.addEventListener('abort',unblock,{once:true});
  });
  await service.command('test',{config:node});
  await eventually(()=>!!unblock);
  await service.command('resetNetwork');
  await assert.rejects(service.command('login',{token:'valid-token'}),{code:'PROXY_REQUIRED'});
  assert.equal(service.manager.operation,null);
});

test('Personal · previous card lookup is read-only, manual mode never takes a payment payload',async t => {
  const {service,vars} = await serviceFixture(t);
  await verified(service);
  const result = await service.command('legacy');
  assert.deepEqual(await service.command('previous'),result[0]);
  assert.equal(result[0].lastUsed,'2026-09-10');
  assert.doesNotMatch(JSON.stringify(result),/private-test|@example|tokenHash|42424242/);
  for (const plan of ['free','enterprise','business','edu']) {
    await assert.rejects(service.command('fill',{plan,card}),{code:'INVALID_CHECKOUT'});
  }
  await assert.rejects(service.command('confirm-payment'),{code:'UNKNOWN_ACTION'});
  await service.command('fill',{plan:'plus',manual:true,card,autoPay:true});
  await service.manager.operation.task;
  assert.deepEqual(vars.prepared,[{details:null,plan:'plus'}]);
});
test('Personal · verified subscriptions are scoped to the active account, projected and ordered',async t => {
  const {service} = await serviceFixture(t);
  await assert.rejects(service.command('matchingCards'),{code:'NOT_VERIFIED'});
  await verified(service);
  const base = {id:'first',billing,expiry:card.expiry,brand:'Visa',last4:'4242'};
  const entry = {email:'LIN@example.test',verified:true,source:'payment',plan:'plus',at:'2026-09-11',tokenHash:'hidden-token-hash'};
  service.legacy.listPublicCards = async () => [
    {...base,recharges:[entry,{...entry,verified:false},{...entry,source:'manual'},{...entry,email:'unrelated@example.test'}]},
    {...base,id:'no-match',recharges:[{...entry,email:'other@example.test'}]},
    {...base,id:'second',recharges:[entry,{...entry,at:'2026-10-20',plan:'100'}]},
  ];
  const matches = await service.command('matchingCards');
  assert.deepEqual(matches.map(c=>c.id),['legacy-second','legacy-first']);
  assert.deepEqual(matches.map(c=>c.subscriptions.map(s=>s.plan)),[['100','plus'],['plus']]);
  assert.deepEqual(matches[0].subscriptions[0],{plan:'100',at:Date.parse('2026-10-20')/1000});
  assert.doesNotMatch(JSON.stringify(matches),/hidden-token-hash|@example|tokenHash|42424242|no-match/);
  assert.deepEqual(await service.command('previous'),matches[0]);
  await service.command('stop');
  await assert.rejects(service.command('matchingCards'),{code:'NOT_VERIFIED'});
});
for (const remember of [false,true]) {
  test('Personal · saving a new address with a legacy card requires explicit opt-in ' + remember,async t => {
    const {service} = await serviceFixture(t);
    await verified(service);
    const edited = {...billing,line1:'45 Sample Lane'};
    const result = await service.command('fill',{card:{billing:edited,cvc:'123'},legacyId:'test',plan:'plus',remember});
    await service.manager.operation.task;
    assert.equal(!!result.profile,remember);
    if (remember) {
      assert.equal(result.profile.billing.line1,'45 Sample Lane');
      assert.equal(result.profile.cvc,undefined);
      assert.notEqual(result.profile.id,'test');
    }
    assert.equal((await service.legacy.readCard('test')).billing.line1,'Example Lane');
  });
}
test('Personal · profile output contains no security code and a forced autoPay option is ignored',async t => {
  const {service,vars} = await serviceFixture(t);
  await verified(service);
  const result = await service.command('fill',{card:{...card,autoPay:true},plan:'plus',remember:true});
  await service.manager.operation.task;
  assert.equal(vars.prepared[0].details.autoPay,false);
  assert.equal(result.profile.last4,'4242');
  assert.equal(result.profile.cvc,undefined);
  assert.doesNotMatch(JSON.stringify(service.snapshot()),/42424242|valid-token|fixture-password|private-test/);
});
for (const protocol of ['http','socks5']) test('Personal Chrome · '+protocol+' loopback connection and fresh account each time',
  {skip:!chrome,timeout:90000},async t => {
    const root = await temporaryDirectory();
    const site = await websiteFixture(root);
    const proxy = await (protocol === 'http' ? httpProxyFixture : socksProxyFixture)(site);
    // Each login opens a fresh probe and account context. Slow Chrome starts
    // must not mask the specific website response this fixture checks.
    const runtime = new PersonalRuntime({origin:site.origin,headless:true,ignoreHTTPSErrors:true,timeout:15000});
    const launch = runtime.launch.bind(runtime);
    const launches=[];
    let country='PH';
    runtime.launch = async (...args) => {
      const context = await launch(...args);
      const entry = {testing:args[2].testing,bridge:args[1],documents:[],closed:false};
      launches.push(entry);
      context.on('close',()=>{entry.closed=true;});
      await context.route('**/*',route => {
        const url = route.request().url();
        if (route.request().isNavigationRequest()) entry.documents.push(url);
        if (url === 'https://www.cloudflare.com/cdn-cgi/trace') return route.fulfill({contentType:'text/plain',body:'ip=203.0.113.9\nloc='+country+'\n'});
        if (new URL(url).origin === site.origin) return route.continue();
        return route.abort();
      });
      return context;
    };
    const service = new PersonalService({root:join(root,'test'),runtime});
    await service.init();
    t.after(async()=>{await service.shutdown();await site.close();await proxy.close();await fs.rm(root,{recursive:true,force:true});});
    await verified(service,proxy.config);
    assert.deepEqual(launches.map(item=>item.testing),[true,true,false]);
    assert.ok(launches[1].closed);
    assert.equal(launches[1].bridge,launches[2].bridge);
    assert.deepEqual(launches[1].documents,['https://www.cloudflare.com/cdn-cgi/trace']);
    assert.deepEqual(launches[2].documents,[site.origin+'/']);
    assert.ok(proxy.stats.authenticated>0);
    assert.ok(proxy.stats.targets.includes(new URL(site.origin).host));
    assert.equal(service.snapshot().account.email,'fixture@example.test');
    assert.equal(service.snapshot().account.plan,null);
    await service.command('stop');
    assert.deepEqual(await fs.readdir(service.store.sessions),[]);
    if (protocol === 'http') {
      let mark=site.state.requests.length;
      site.state.mode='session-delayed';
      await service.command('login',{token:'valid-token'});
      await service.manager.operation.task;
      assert.equal(service.snapshot().status,'authenticated');
      assert.equal(site.state.requests.slice(mark).filter(path=>path==='/api/auth/session').length,2);
      await service.command('stop');
      for (const [mode, expected] of [
        ['session-unauthorized', /HTTP 401/],
        ['invalid', /官网暂未返回登录账号/],
        ['session-incomplete', /会话数据暂不完整/],
      ]) {
        site.state.mode = mode;
        mark=site.state.requests.length;
        await service.command('login',{token:'valid-token'});
        const operation=service.manager.operation;
        await operation.task;
        const state = service.snapshot();
        if (mode==='session-unauthorized') {
          assert.equal(state.error.code,'SESSION_INVALID');
          assert.match(state.error.message,expected);
          assert.equal(state.active,false);
          assert.equal(site.state.requests.slice(mark).filter(path=>path==='/api/auth/session').length,1);
        } else {
          assert.equal(state.status,'awaiting_account');
          assert.match(state.message,expected);
          assert.equal(state.active,true);
          assert.equal(state.error,null);
          site.state.mode='valid';
          await service.command('recheck');
          await operation.task;
          assert.equal(service.manager.operation,operation);
          assert.equal(service.snapshot().account.email,'fixture@example.test');
          await service.command('stop');
        }
        assert.equal(state.tested,true);
        assert.equal(state.account,null);
        assert.doesNotMatch(JSON.stringify(state),/private-error-body|valid-token|private@example|已失效/);
        assert.deepEqual(await fs.readdir(service.store.sessions),[]);
      }
    }
    country='US';
    const before=launches.length;
    await service.command('login',{token:'valid-token'});
    await service.manager.operation.task;
    assert.equal(service.snapshot().error?.code,'COUNTRY_MISMATCH');
    assert.equal(launches.length,before+1);
    assert.equal(launches.at(-1).testing,true);
    assert.equal(launches.at(-1).closed,true);
    assert.equal(service.snapshot().active,false);
    assert.equal(service.snapshot().tested,false);
    await service.command('resetNetwork');
    await assert.rejects(service.command('login',{token:'valid-token'}),{code:'PROXY_REQUIRED'});
  });

test('Personal · hidden Turnstile iframes do not stall prefill and post-challenge recheck resumes plan selection and hosted checkout autofill',{skip:!chrome},async t => {
  const { chromium } = await import('playwright');
  const { openPlanCheckout } = await import('../src/checkout-runtime.js');
  const dir = await temporaryDirectory();
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const origin = 'https://chatgpt.example.test';
  const runtime = new PersonalRuntime({origin,headless:true,ignoreHTTPSErrors:true});
  const context = await chromium.launchPersistentContext(join(dir,'profile'),{channel:'chrome',headless:true});
  t.after(() => context.close());

  let dropHashPricing = true;
  let challengeHosted = false;
  await context.route('**/*',async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname === '/api/auth/session') {
      await route.fulfill({contentType:'application/json',body:JSON.stringify({
        user:{email:'fang@example.test',name:'Fang',plan:'free'},accessToken:'fixture-access',
      })});
      return;
    }
    if (url.origin === origin && url.pathname === '/backend-api/sentinel') {
      await route.fulfill({
        status:403,
        headers:{'cf-mitigated':'challenge','content-type':'application/json'},
        body:'{}',
      });
      return;
    }
    if (url.origin === 'https://pay.openai.com' && url.pathname.startsWith('/c/pay/')) {
      const body = challengeHosted
        ? '<!doctype html><title>Just a moment...</title><div id="challenge-running">Checking</div>'
        : '<!doctype html><title>Checkout</title><h1>ChatGPT Pro 200</h1>';
      await route.fulfill({contentType:'text/html; charset=utf-8',body});
      return;
    }
    if (url.origin === origin && url.pathname === '/checkout/200') {
      await route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><h1>ChatGPT Pro 200</h1>'});
      return;
    }
    if (url.origin === origin) {
      const showDialog = !dropHashPricing;
      const hiddenTurnstile = '<div aria-hidden="true"><iframe src="https://challenges.cloudflare.com/turnstile/v0" style="width:0;height:0;display:none"></iframe></div>';
      const body = showDialog
        ? `<!doctype html><title>ChatGPT</title>${hiddenTurnstile}<div role="dialog"><article><h2>Pro $200/month</h2><a href="/checkout/200">升级至 Pro</a></article></div>`
        : `<!doctype html><title>ChatGPT</title>${hiddenTurnstile}<main><h1>我们从哪里开始？</h1></main>`;
      await route.fulfill({contentType:'text/html; charset=utf-8',body});
      return;
    }
    await route.fulfill({status:204,body:''});
  });

  const page = context.pages()[0] ?? await context.newPage();
  let challenges = 0;
  const unwatch = runtime.watch(context,() => { challenges++; });
  t.after(unwatch);

  await page.goto(`${origin}/?cta_tab=personal&highlight_plan=pro`);
  await page.evaluate(() => fetch('/backend-api/sentinel').catch(() => {}));
  assert.equal(await runtime.hasChallenge(page),false);
  assert.equal(challenges,0);

  await page.evaluate(() => {
    const visible = document.createElement('iframe');
    visible.id = 'visible-cf';
    visible.src = 'https://challenges.cloudflare.com/turnstile/v0';
    visible.style.width = '300px';
    visible.style.height = '65px';
    document.body.append(visible);
  });
  assert.equal(await runtime.hasChallenge(page),true);
  await page.evaluate(() => document.getElementById('visible-cf').remove());
  assert.equal(await runtime.hasChallenge(page),false);

  dropHashPricing = false;
  const checkout = await openPlanCheckout(context,'200',{origin,timeout:5000,reuseInitialPricingPage:true});
  assert.equal(checkout.url(),`${origin}/checkout/200`);

  await page.goto('https://pay.openai.com/c/pay/cs_test_200');
  challengeHosted = true;
  await page.reload();
  assert.equal((await runtime.verify(context)).kind,'attention');
  challengeHosted = false;
  await page.reload();
  const verifiedSession = await runtime.verify(context);
  assert.equal(verifiedSession.kind,'authenticated');
  assert.equal(verifiedSession.account.email,'fang@example.test');
  assert.equal(context.pages().filter(p => !p.isClosed()).length,1);
  const resumedHosted = await openPlanCheckout(context,'200',{origin,timeout:5000,reuseInitialPricingPage:true});
  assert.equal(resumedHosted.url(),'https://pay.openai.com/c/pay/cs_test_200');
});

test('Personal · checkout inside cdn.platform.openai.com switches away from an expired saved card to the new card tab and fills details',{skip:!chrome},async t => {
  const { chromium } = await import('playwright');
  const { prepareCheckout } = await import('../src/checkout-runtime.js');
  const dir = await temporaryDirectory();
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const origin = 'https://chatgpt.com';
  const context = await chromium.launchPersistentContext(join(dir,'profile'),{channel:'chrome',headless:true});
  t.after(() => context.close());

  let updateSavedClicks = 0;
  let submitClicks = 0;
  await context.route('**/*',async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname.startsWith('/checkout/openai_llc/')) {
      await route.fulfill({contentType:'text/html; charset=utf-8',body:`<!doctype html>
        <main>
          <h1>ChatGPT Pro</h1>
          <iframe src="https://cdn.platform.openai.com/deployments/dil/v15/runner.html" style="width:600px;height:520px;border:0"></iframe>
          <button type="button" id="confirm-pro" onclick="fetch('/__submitted')">升级至 Pro</button>
        </main>`});
      return;
    }
    if (url.origin === origin && url.pathname === '/__submitted') {
      submitClicks++;
      await route.fulfill({status:204,body:''});
      return;
    }
    if (url.origin === 'https://cdn.platform.openai.com') {
      await route.fulfill({contentType:'text/html; charset=utf-8',body:`<!doctype html>
        <iframe src="https://js.stripe.com/v3/elements-inner-payment.html" style="width:580px;height:480px;border:0"></iframe>`});
      return;
    }
    if (url.origin === 'https://js.stripe.com' && url.pathname === '/__update_saved') {
      updateSavedClicks++;
      await route.fulfill({status:204,body:''});
      return;
    }
    if (url.origin === 'https://js.stripe.com') {
      await route.fulfill({contentType:'text/html; charset=utf-8',body:`<!doctype html>
        <div class="tabs">
          <button type="button" id="saved-tab" aria-selected="true">已保存</button>
          <button type="button" id="card-tab" data-testid="card" aria-label="New card" aria-selected="false"><span>银行卡</span></button>
          <button type="button" id="gcash-tab" aria-selected="false">GCash</button>
        </div>
        <div id="saved-panel" style="overflow:hidden">
          <input name="number" autocomplete="cc-number" value="•••• •••• •••• 3842" readonly>
          <input name="expiry" autocomplete="cc-exp" value="05 / 26" aria-invalid="true">
          <input name="cvc" autocomplete="cc-csc" value="•••" readonly>
          <button type="button" onclick="fetch('/__update_saved')">更新</button>
          <button type="button">取消</button>
        </div>
        <div id="new-panel" style="overflow:hidden;height:0">
          <input name="number" autocomplete="cc-number">
          <input name="expiry" autocomplete="cc-exp">
          <input name="cvc" autocomplete="cc-csc">
          <select name="country" autocomplete="billing country"><option value="US">United States</option><option value="PH">Philippines</option></select>
          <input name="name" autocomplete="billing name">
          <input name="addressLine1" autocomplete="billing address-line1">
          <input name="addressLine2" autocomplete="billing address-line2">
          <input name="locality" autocomplete="billing address-level2">
          <select name="administrativeArea" autocomplete="billing address-level1"><option value="OR">Oregon</option></select>
          <input name="postalCode" autocomplete="billing postal-code">
        </div>
        <script>
          document.getElementById('card-tab').onclick = () => {
            document.getElementById('saved-tab').setAttribute('aria-selected','false');
            document.getElementById('card-tab').setAttribute('aria-selected','true');
            document.getElementById('saved-panel').style.height = '0px';
            document.getElementById('new-panel').style.height = 'auto';
          };
        </script>`});
      return;
    }
    await route.fulfill({status:204,body:''});
  });

  const page = context.pages()[0] ?? await context.newPage();
  const checkoutUrl = `${origin}/checkout/openai_llc/oaics_test?source=chatgpt_web_merged`;
  await page.goto(checkoutUrl);
  const target = {page,plan:'200',url:checkoutUrl};
  const result = await prepareCheckout(context,{
    plan:'200',
    cardNumber:'4242424242424242',
    expiry:'12/35',
    cvc:'424',
    autoPay:false,
    billing:{
      name:'Avery Example',
      country:'US',
      region:'OR',
      city:'Portland',
      postalCode:'97204',
      line1:'1221 SW Fourth Avenue',
      line2:'Second Floor Auditorium',
    },
  },{origin,timeout:6000,target});

  assert.deepEqual(result,{plan:'200'});
  assert.equal(updateSavedClicks,0);
  assert.equal(submitClicks,0);
  const stripeFrame = page.frames().find(f => f.url().startsWith('https://js.stripe.com/'));
  assert.equal(await stripeFrame.locator('#card-tab').getAttribute('aria-selected'),'true');
  assert.equal(await stripeFrame.locator('#new-panel input[name="number"]').inputValue(),'4242424242424242');
  assert.equal(await stripeFrame.locator('#new-panel input[name="expiry"]').inputValue(),'12/35');
  assert.equal(await stripeFrame.locator('#new-panel input[name="cvc"]').inputValue(),'424');
  assert.equal(await stripeFrame.locator('#new-panel input[name="addressLine1"]').inputValue(),'1221 SW Fourth Avenue');
  assert.equal(await stripeFrame.locator('#saved-panel input[name="expiry"]').inputValue(),'05 / 26');
});
