import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

const chrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const snapshotDir = resolve('.local/personal-review');
const capture = process.env.SESSION_PERSONAL_CAPTURE === '1';
const regions = await readFile(resolve('public/us-billing-regions.json'),'utf8');

// Same isolated UI as the packaged WebView, with a deterministic private
// bridge. No connection to real sites or to the user's clipboard or Keychain.
async function fixture(t, size, { saved = false, missing = false } = {}) {
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:size[0], height:size[1]}, locale:'zh-CN', deviceScaleFactor:1 });
  const errors = [];
  page.on('pageerror',error => errors.push(error.message));
  const intercepted = [];
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    const name = u.pathname.slice(1) || 'index.html';
    if (u.origin === 'https://desktop.test' && name === 'us-billing-regions.js') {
      return route.fulfill({body:'export default ' + regions + ';',contentType:'text/javascript'});
    }
    const shared = ['card-parser.js','session-input.js'].includes(name);
    if (u.origin !== 'https://desktop.test' || (!shared && !['index.html','app.js','style.css','model.js'].includes(name))) {
      intercepted.push(u.origin); return route.abort();
    }
    const root = shared ? 'public' : 'desktop/rust/ui';
    return route.fulfill({body: await readFile(resolve(root,name)),contentType:name.endsWith('.js')?'text/javascript': name.endsWith('css')?'text/css':'text/html'});
  });
  await page.addInitScript(({saved,missing}) => {
    window.commands = [];
    window.loginStatus = 'authenticated';
    window.fillStatus = 'checkout_ready';
    const card = {id:'card-one',brand:'Visa',last4:'4242',expiry:'12/35',billing:{
      name:'Lin Chen',country:'PH',line1:'28 Sample Lane',line2:'',city:'Quezon City',region:'Metro Manila',postalCode:'1100',
    }};
    const node = {host:'192.0.2.9',port:8080,username:'sample',hasPassword:true,protocol:'http',width:1280,height:800};
    const account = {email:'lin@example.test',plan:'free'};
    const last = saved ? {cardId:card.id,plan:'plus',email:account.email,at:1757041000} : null;
    let state = {status:'idle'};
    window.ipc = {postMessage(raw) {
      const {op,data,id} = JSON.parse(raw);
      window.commands.push(op);
      let result = {};
      if (op === 'openSessionPage') window.pageRequest = data;
      if (op === 'openReleases') window.releaseRequest = data;
      if (op === 'openNodeProvider') window.providerRequest = data;
      if (op === 'paste') result = window.sampleClipboard;
      if (op === 'login') window.correctLoginPayload = Object.keys(data).length === 1 && data.token === 'fixture-token';
      if (op === 'login') window.hintOnly = data.expectedEmail === 'lin@example.test' &&
        data.token === 'fixture-token' && Object.keys(data).length === 2;
      if (op === 'boot') result = {installed:!missing,storage:true,node:saved?node:null};
      if (op === 'parse') {
        if (data.raw === 'invalid') {
          queueMicrotask(() => window.sessionReceive(id,{error:{code:'INVALID_PROXY',message:'节点格式不正确。'}}));
          return;
        }
        result = {...node,protocol:data.raw.startsWith('http://') ? 'http' : data.protocol,password:'test',hasPassword:false};
      }
      if (op === 'test') {
        const {protocol,relayMode,dnsMode} = data.config;
        window.nodeMode = data.mode;
        window.networkSettings = {protocol,relayMode,dnsMode};
        result = {status:'testing'};
        state = window.networkError ? {status:'network_error',error:window.networkError} :
          {status:'network_ok',mode:data.mode,country:data.mode==='other'?'JP':'PH',exitIp:'203.0.113.1',
            route:window.testedRoute ?? {protocol:'socks5',relayMode:'direct',dnsMode:'local'}};
      }
      if (op === 'useLocalNetwork') {
        window.localRequest = data;
        result = state = {status:'network_ok',mode:'local'};
      }
      if (op === 'login' || op === 'recheck') {
        result = {status:'verifying'};
        state = {status:window.loginStatus,account,last,active:true,tested:true};
        if (window.settingsEmail) state.account = {email: window.settingsEmail,source:'settings',plan:null};
        if (window.loginStatus === 'awaiting_account') {
          state = {status:'awaiting_account',message:'未能从官网账户页核对邮箱',account:null,active:true,tested:true};
        }
        if (window.loginStatus === 'error') {
          state = {status:'error',tested:true,active:false,error:{code:'SESSION_INVALID',message:'官网未接受登录凭证（HTTP 401）。'}};
        }
      }
      if (op === 'poll') result = state;
      if (op === 'overview') result = window.profiles || {cards:saved?[card]:[],last,history:last?[last]:[]};
      if (op === 'matchingCards' || op === 'legacy') result = window.previousCards || [];
      if (op === 'records') result = window.records || (last ? [{...last,source:'prefill',brand:card.brand,last4:card.last4,billing:card.billing}] : []);
      if (op === 'exportHistory') {
        window.exportRequest = data;
        result = window.cancelExport ? {cancelled:true} : {count:1,profiles:1};
      }
      if (op === 'clearHistory') window.records = [];
      if (op === 'fill') {
        window.fillKeys = Object.keys(data);
        window.requestedCard = data.cardId;
        window.checkoutBilling = data.card?.billing;
        window.matchesInput = data.card?.cardNumber.replace(/\s/g,'') === '4242424242424242' &&
          data.card.expiry === '12/35' && data.card.cvc === '321';
        window.rememberRequested = data.remember;
        result = {status:'preparing_checkout',active:true};
        state = {status:data.manual ? 'checkout_open' : window.fillStatus,active:true,account,checkoutPlan:'plus'};
      }
      if (op === 'stop' || op === 'resetNetwork') state = {status:'idle'};
      if (op === 'copy') window.copied = data.text;
      if (id) queueMicrotask(() => window.sessionReceive(id,{result}));
    }};
  },{saved,missing});
  await page.goto('https://desktop.test/');
  await page.waitForFunction(() => window.commands.includes('boot'));
  t.after(() => { assert.deepEqual(errors,[]); assert.deepEqual(intercepted,[]); });
  page.capture = async name => {
    if (!capture) return;
    await mkdir(snapshotDir,{recursive:true});
    await page.mouse.move(0,0);
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.playState === 'running').map(a => a.finished.catch(() => {}))));
    await page.screenshot({path:resolve(snapshotDir,size.join('x') + '-' + name + '.png')});
  };
  return page;
}

async function prepared(page, saved) {
  const next = page.locator('#next');
  await page.check('#phMode');
  if (!saved) {
    assert.ok(await next.isDisabled());
    await page.capture('01-network');
    await page.fill('#nodeRaw','192.0.2.9:8080:sample:test');
    await page.click('#nodePaste');
  } else {
    assert.equal(await page.inputValue('#password'),'');
    assert.equal(await page.textContent('#networkStatus'),'待复测');
  }
  await next.click();
  await page.waitForSelector('#identity:visible');
  await page.fill('#token','fixture-token');
  await next.click();
  await page.waitForSelector('#verified:visible');
  assert.equal(await page.inputValue('#token'),'');
  await page.capture('02-verified');
  await next.click();
  assert.deepEqual(await page.locator('.plan strong').allTextContents(), ['Free','Go','Plus','Pro 100','Pro 200','Pro 500']);
  assert.equal(await page.locator('.plan[aria-pressed=true]').getAttribute('data-plan'),'plus');
  await page.capture('03-plans');
  await next.click();
  await page.waitForSelector('#payment:visible');
  assert.ok(await next.isDisabled());
}
const options = {skip:!chrome, timeout:45000};

for (const size of [[1040,732],[800,610]]) {
  test('Personal desktop · local network continues without saved credentials or a node at '+size.join('x'),options,async t=>{
    const page = await fixture(t,size,{saved:true});
    assert.ok(await page.isChecked('#localMode'));
    assert.ok(await page.isEnabled('#next'));
    assert.ok(await page.isHidden('#nodeFields'));
    assert.ok(await page.isHidden('#getNode'));
    assert.ok(await page.isHidden('#networkStatus'));
    assert.equal(await page.textContent('#nextText'),'继续验证账号');
    await page.capture('01-local');
    const checkFits = async () => {
      const overflow=await page.locator('#content').evaluate(el=>[el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight]);
      assert.ok(overflow.every(n=>n<=3),'Unexpected network overflow '+overflow);
    };
    await checkFits();
    await page.click('#next');
    await page.waitForSelector('#identity:visible');
    assert.deepEqual(await page.evaluate(()=>window.localRequest),{});
    assert.deepEqual(await page.evaluate(()=>window.commands),['boot','useLocalNetwork']);
    assert.equal(await page.textContent('#connected'),'本地网络');
    assert.doesNotMatch(await page.locator('body').innerText(),/菲律宾|192\.0\.2\.9/);
    assert.ok(await page.isDisabled('#next'));
    assert.ok(await page.isDisabled('[data-step="3"]'));
    await page.capture('02-local');
    await page.fill('#token','sample-draft');
    await page.click('#changeNode');
    await page.waitForSelector('#network:visible');
    await page.check('#phMode');
    assert.ok(await page.isVisible('#nodeFields'));
    assert.equal(await page.textContent('#networkStatus'),'待复测');
    await checkFits();
    await page.check('#otherMode');
    await page.capture('01-other');
    await checkFits();
    await page.click('#next');
    await page.waitForSelector('#identity:visible');
    assert.equal(await page.inputValue('#token'),'');
    assert.equal(await page.textContent('#connected'),'日本节点已连接');
    assert.equal(await page.evaluate(()=>window.nodeMode),'other');
  });
}

test('Personal desktop · a failed node can be replaced by local mode only by explicit choice',options,async t=>{
  const page=await fixture(t,[800,610]);
  await page.check('#phMode');
  await page.evaluate(()=>{window.networkError={message:'节点连接断开'};});
  await page.fill('#nodeRaw','192.0.2.9:8080:sample:test');
  await page.click('#nodePaste');
  await page.click('#next');
  await page.waitForSelector('#message.error');
  assert.equal(await page.evaluate(()=>window.nodeMode),'ph');
  assert.ok(await page.isChecked('#phMode'));
  assert.deepEqual(await page.evaluate(()=>window.commands),['boot','parse','test','poll']);
  await page.check('#localMode');
  assert.ok(await page.isEnabled('#next'));
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  assert.equal(await page.inputValue('#password'),'');
  assert.deepEqual(await page.evaluate(()=>window.localRequest),{});
  assert.equal(await page.textContent('#connected'),'本地网络');
  await page.fill('#token','fixture-token');
  await page.click('#next');
  await page.waitForSelector('#verified:visible');
  await page.click('#next');
  await page.click('#next');
  await page.waitForSelector('#payment:visible');
  assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='test').length),1);
  assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='fill').length),0);
});

test('Personal desktop · release links are manual, preserve drafts and send no user data',options,async t => {
  const page = await fixture(t,[800,610]);
  await page.check('#phMode');
  await page.fill('#nodeRaw','sample-draft');
  await page.click('#settings');
  assert.deepEqual(await page.evaluate(()=>window.commands),['boot']);
  await page.getByRole('button',{name:'在 GitHub 查看新版本'}).click();
  assert.deepEqual(await page.evaluate(()=>window.releaseRequest),{});
  await page.click('#dismiss');
  await page.evaluate(()=>window.sessionMenu('releases'));
  assert.deepEqual(await page.evaluate(()=>window.commands),['boot','openReleases','openReleases']);
  assert.deepEqual(await page.evaluate(()=>window.releaseRequest),{});
  assert.match(await page.textContent('#toast'),/GitHub/);
  assert.equal(await page.inputValue('#nodeRaw'),'sample-draft');
  assert.equal(page.url(),'https://desktop.test/');
});

test('Personal desktop · the optional provider link never sends draft fields, reads the clipboard or starts testing',options,async t => {
  const page = await fixture(t,[800,610]);
  await page.check('#phMode');
  const providerLink = page.getByRole('button',{name:/访问 NovProxy 官网/});
  assert.ok(await providerLink.isVisible());
  assert.ok(await providerLink.evaluate(button=>{
    const box = document.querySelector('#nodeBox').getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    return rect.top > box.bottom && rect.top-box.bottom<40 && rect.right<=box.right+1;
  }));
  await page.fill('#nodeRaw','sample-node-draft');
  await page.fill('#password','sample-unsaved-password');
  await providerLink.click();
  assert.deepEqual(await page.evaluate(()=>window.providerRequest),{});
  assert.deepEqual(await page.evaluate(()=>window.commands),['boot','openNodeProvider']);
  assert.match(await page.textContent('#toast'),/NovProxy/);
  assert.equal(await page.inputValue('#nodeRaw'),'sample-node-draft');
  assert.equal(await page.inputValue('#password'),'sample-unsaved-password');
  assert.equal(page.url(),'https://desktop.test/');
});

test('Personal desktop · identity from Settings displays its source and cannot guess the current or next plan',options,async t=>{
  const page = await fixture(t,[1040,732],{saved:true});
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  await page.evaluate(()=>{window.settingsEmail='lin@example.test';});
  await page.fill('#token',JSON.stringify({sessionToken:'fixture-token',user:{email:'lin@example.test'},
    accessToken:'ignored-test',account:{plan_type:'pro'}}));
  assert.ok(await page.isHidden('#verified'));
  await page.click('#next');
  await page.waitForSelector('#verified:visible');
  assert.equal(await page.evaluate(()=>window.hintOnly),true);
  assert.doesNotMatch(await page.locator('body').innerText(),/fixture-token|ignored-test/);
  assert.match(await page.textContent('#currentPlan'),/设置.*账户.*套餐未确认/);
  assert.equal(await page.textContent('#accountEmail'),'lin@example.test');
  await page.capture('02-settings');
  await page.click('#next');
  await page.waitForSelector('#pricing:visible');
  assert.equal(await page.locator('.plan[aria-pressed=true]').count(),0);
  assert.ok(await page.isDisabled('#next'));
  await page.click('[data-plan="plus"]');
  assert.ok(await page.isEnabled('#next'));
});

for (const size of [[1040,732],[800,610]]) {
  test('Personal desktop · local multiline token editor at ' + size.join('x'), options, async t => {
    const page = await fixture(t,size,{saved:true});
    const next = page.locator('#next');
    const field = page.getByRole('textbox',{name:'登录凭证',exact:true});
    await next.click();
    await field.waitFor();
    assert.ok(await next.isDisabled());
    assert.ok(await page.locator('#tokenClear').isDisabled());
    assert.equal(await field.evaluate(el => el.tagName),'TEXTAREA');
    assert.equal(await field.evaluate(el => getComputedStyle(el).webkitTextSecurity),'none');
    assert.ok((await field.boundingBox()).height >= 150);
    await page.capture('02-token');
    const initial = await page.evaluate(() => window.commands.slice());
    for (const [source, expected] of [
      ['{"sessionToken":',/JSON 格式/],
      ['{"accessToken":"other-fixture"}',/只有 accessToken/],
      ['"quoted-fixture"',/引号/],
      ['Bearer example',/Bearer/],
      ['{}',/缺少有效的 sessionToken/],
      ['two\nlines',/空格或换行/],
      ['two!lines',/不支持的字符/],
      ['a'.repeat(65537),/过长/],
      ['a'.repeat(245761),/内容过长/],
    ]) {
      await field.fill(source);
      assert.equal(await field.inputValue(),source);
      assert.equal(await field.getAttribute('aria-invalid'),'true');
      assert.match(await page.textContent('#tokenFormat'),expected);
      assert.ok(await next.isDisabled());
    }
    await field.fill('fixture-token');
    await field.press('Enter');
    assert.equal(await field.inputValue(),'fixture-token\n');
    assert.ok(await next.isEnabled());
    assert.match(await page.textContent('#tokenFormat'),/13 个字符/);
    assert.deepEqual(await page.evaluate(() => window.commands),initial);
    await page.click('#tokenClear');
    assert.equal(await field.inputValue(),'');
    assert.ok(await next.isDisabled());
    const json = JSON.stringify({user:{name:'示例账号'},sessionToken:'fixture-token',accessToken:'ignored-example'},null,2);
    await page.evaluate(text => { window.sampleClipboard = text; },json);
    await page.click('#tokenPaste');
    assert.equal(await field.inputValue(),json);
    assert.match(await page.textContent('#tokenFormat'),/已找到 sessionToken/);
    assert.equal(await field.getAttribute('aria-invalid'),'false');
    assert.ok(await next.isEnabled());
    await page.capture('02-token-json');
    await page.click('#getToken');
    assert.deepEqual(await page.evaluate(() => window.pageRequest),{});
    assert.equal(await field.inputValue(),json);
    await field.fill('a'.repeat(4096));
    assert.equal(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1),true);
    const overflow = await page.locator('#content').evaluate(el => [el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight]);
    assert.ok(overflow.every(px => px < 3),'Unexpected editor scroll '+overflow);
    await field.fill(json);
    await page.evaluate(() => { window.loginStatus='error'; });
    await field.press('Meta+Enter');
    await page.waitForFunction(() => document.querySelector('#message.error')?.textContent.includes('401'));
    assert.equal(await field.inputValue(),'');
    assert.ok(await next.isDisabled());
    assert.ok(await page.isVisible('#getToken'));
    assert.equal(await page.evaluate(() => window.correctLoginPayload),true);
    assert.equal(await page.evaluate(() => window.commands.filter(op => op === 'login').length),1);
    assert.doesNotMatch(await page.locator('body').innerText(),/fixture-token|ignored-example|示例账号/);
    await page.capture('02-token-error');
  });
}

test('Personal desktop · paste only fills, automatic networking starts on click and shows the selected route', options, async t => {
  const page = await fixture(t,[800,610]);
  await page.check('#phMode');
  const prefs = () => page.evaluate(() => ['protocol','relay','dns'].map(id=>document.getElementById(id).value));
  assert.deepEqual(await prefs(),['auto','auto','auto']);
  assert.ok(await page.isHidden('#advancedFields'));
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain','192.0.2.9:8080\\\nsample:test');
    document.querySelector('#nodeRaw').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,cancelable:true}));
  });
  await page.waitForSelector('#next:enabled');
  assert.equal(await page.textContent('#networkStatus'),'待测试');
  assert.equal(await page.inputValue('#nodeRaw'),'');
  assert.deepEqual(await page.evaluate(() => window.commands),['boot','parse']);
  await page.click('#advanced');
  await page.capture('01-advanced');
  const clipped = await page.evaluate(() => [...document.querySelectorAll('#advancedFields, #advancedFields select')]
    .some(el => el.scrollWidth > el.clientWidth + 1));
  assert.equal(clipped,false);
  await page.selectOption('#dns','proxy');
  await page.selectOption('#relay','system');
  await page.selectOption('#protocol','socks5');
  await page.fill('#nodeRaw','192.0.2.9:8080:sample:test');
  await page.click('#nodePaste');
  assert.deepEqual(await prefs(),['socks5','system','proxy']);
  await page.click('#networkAuto');
  assert.deepEqual(await prefs(),['auto','auto','auto']);
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  assert.deepEqual(await page.evaluate(() => window.networkSettings),{protocol:'auto',relayMode:'auto',dnsMode:'auto'});
  assert.match(await page.getAttribute('#connected','title'),/SOCKS5.*直连节点.*本机解析/);
  assert.equal(await page.evaluate(() => window.commands.filter(op => op === 'test').length),1);
});

test('Personal desktop · pasting a fresh node uses automatic relay without opening advanced settings', options, async t => {
  const page = await fixture(t,[800,610],{saved:true});
  await page.check('#phMode');
  await page.evaluate(() => {
    window.testedRoute = {protocol:'socks5',relayMode:'system',dnsMode:'proxy'};
    window.sampleClipboard = '192.0.2.9:8080:sample:test';
  });
  await page.click('#nodePaste');
  await page.waitForSelector('#nodePaste:enabled');
  assert.ok(await page.isHidden('#advancedFields'));
  assert.deepEqual(await page.evaluate(()=>window.commands),['boot','paste','parse']);
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  assert.deepEqual(await page.evaluate(()=>window.networkSettings), {protocol:'auto',relayMode:'auto',dnsMode:'auto'});
  assert.match(await page.getAttribute('#connected','title'),/SOCKS5.*系统中继.*节点解析/);
  assert.equal(await page.inputValue('#relay'),'auto');
  assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='test').length),1);
});

test('Personal desktop · a refused node shows the reason, keeps the fields and stays on the first step', options, async t => {
  const page = await fixture(t,[800,610]);
  await page.check('#phMode');
  const message = '节点拒绝来自中国大陆 IP 的直连（HTTP 403）。未找到可用的系统代理。若使用 Clash，请开启「系统代理」后重试。';
  await page.evaluate(message => { window.networkError = {code:'PROXY_SOURCE_RESTRICTED', message}; }, message);
  await page.fill('#nodeRaw','192.0.2.9:8080:sample:test');
  await page.click('#nodePaste');
  await page.click('#next');
  await page.waitForSelector('#message.error');
  assert.equal(await page.textContent('#messageText'), message);
  assert.ok(await page.locator('#messageText').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
      el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth;
  }));
  assert.ok(await page.isVisible('#network'));
  assert.ok(await page.isHidden('#identity'));
  for (const [field, value] of Object.entries({host:'192.0.2.9',port:'8080',username:'sample',password:'test'})) {
    assert.equal(await page.inputValue('#'+field), value);
  }
  assert.equal(await page.getAttribute('#password','type'), 'password');
  assert.ok(await page.isEnabled('#next'));
  assert.ok(!await page.evaluate(() => window.commands.includes('login')));
  await page.evaluate(() => {
    window.networkError = null;
    window.testedRoute = {protocol:'socks5',relayMode:'system',dnsMode:'proxy'};
  });
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  assert.match(await page.getAttribute('#connected','title'), /系统中继/);
  assert.deepEqual(await page.evaluate(()=>window.commands.filter(op=>['parse','test','login'].includes(op))),
    ['parse','test','test']);
  assert.equal(await page.inputValue('#password'),'');
});

test('Personal desktop · bad input blocks the previous node, new paste drops the old derived protocol', options, async t => {
  const page = await fixture(t,[1040,732],{saved:true});
  await page.check('#phMode');
  for (const raw of ['invalid','http://192.0.2.9:8080:sample:test','192.0.2.9:8080:sample:test']) {
    await page.fill('#nodeRaw',raw);
    await page.click('#nodePaste');
    await page.waitForSelector('#nodePaste:enabled');
    if (raw === 'invalid') assert.ok(await page.isDisabled('#next'));
    else assert.equal(await page.inputValue('#protocol'),raw.startsWith('http://') ? 'http' : 'auto');
  }
  assert.ok(!await page.isChecked('#rememberNode'));
  assert.ok(!await page.evaluate(() => window.commands.includes('test')));
});

for (const [size,saved] of [[[1040,732],false],[[1040,732],true],[[800,610],false],[[800,610],true]]) {
  test('Personal desktop at ' + size.join('x') + (saved?' · returning user':' · first use'),options,async t => {
    const page = await fixture(t,size,{saved});
    await prepared(page,saved);
    if (!saved) {
      await page.fill('#rawCard','4242424242424242 | 12/35 | 123 | Lin Chen');
      await page.click('#parseCard');
      await page.fill('#line1','28 Sample Lane');
      await page.fill('#city','Quezon City');
      await page.fill('#region','Metro Manila');
      await page.fill('#postalCode','1100');
      await page.locator('#paymentTitle').focus();
    } else {
      assert.ok(await page.isVisible('#savedCard'));
      assert.equal(await page.inputValue('#cvc'),'');
      assert.equal(await page.inputValue('#cardNumber'),'');
      await page.locator('#cvc').focus();
    }
    await page.capture(saved?'04-return':'04-new');
    const layout = await page.evaluate(() => {
      const content = document.getElementById('content'), main = document.querySelector('main');
      return [content.scrollWidth-content.clientWidth, main.scrollWidth-main.clientWidth, content.scrollHeight-content.clientHeight];
    });
    assert.ok(layout[0] <= 2 && layout[1] <= 2 && layout[2] <= 3, 'Unexpected scroll '+layout);
    if (saved) await page.fill('#cvc','432');
    await page.click('#copyAll');
    assert.equal(await page.evaluate(() => window.copied),'Lin Chen\nPhilippines\n28 Sample Lane\nQuezon City\nMetro Manila\n1100');
    assert.ok(await page.locator('#next').isEnabled());
    if (saved) await page.evaluate(() => { window.fillStatus = 'checkout_attention'; });
    await page.click('#next');
    await page.waitForFunction(() => window.commands.includes('fill') && document.querySelector('#back').disabled === false);
    assert.equal(await page.inputValue('#cvc'),'');
    if (saved) {
      assert.equal(await page.evaluate(() => window.requestedCard),'card-one');
      assert.match(await page.textContent('#message'),/复制账单/);
    } else {
      assert.equal(await page.textContent('#nextText'),'返回浏览器');
      assert.equal(await page.inputValue('#cardNumber'),'');
    }
    await page.locator('#payment [aria-label="复制城市"]:visible').click();
    assert.equal(await page.evaluate(() => window.copied),'Quezon City');
  });
}
for (const size of [[1040,732],[800,610]]) {
  test('Personal desktop · first use offers no sample card or street address at ' + size.join('x'),options,async t => {
    const page = await fixture(t,size);
    await prepared(page,false);
    const addresses = page.locator('#addressPreset option');
    assert.deepEqual(await addresses.evaluateAll(list=>list.map(option=>option.value)),['','us']);
    await page.click('#chooseCard');
    assert.match(await page.textContent('#sheetContent'),/暂无已存卡片/);
    assert.equal(await page.locator('#sheet .picker.chosen').count(),0);
    assert.doesNotMatch(await page.textContent('#sheetContent'),/测试卡|4242/);
    await page.capture('04-card-picker');
    await page.getByRole('button',{name:/使用新卡/}).click();
    for (const field of ['cardNumber','expiry','cvc','name','line1','line2','city','region','postalCode','addressPreset']) {
      assert.equal(await page.inputValue('#'+field),'');
    }
    assert.ok(await page.isEnabled('#rememberCard'));
    assert.ok(!await page.isChecked('#rememberCard'));
    assert.ok(await page.isVisible('#manual'));
    assert.ok(await page.isDisabled('#next'));
    assert.equal(await page.textContent('#nextText'),'前往订阅');
    await page.fill('#cardNumber','4242424242424242');
    await page.fill('#expiry','1235');
    await page.fill('#name','Test Holder');
    await page.selectOption('#addressPreset','us');
    await page.selectOption('#usRegion','NH');
    await page.selectOption('#usCity','Nashua');
    await page.selectOption('#usPostalCode','03060');
    assert.equal(await page.inputValue('#line1'),'');
    assert.equal(await page.inputValue('#name'),'Test Holder');
    await page.fill('#line1','16 Example Road');
    assert.ok(await page.isDisabled('#next'));
    await page.fill('#cvc','321');
    assert.ok(await page.isEnabled('#next'));
    await page.check('#rememberCard');
    await page.click('#next');
    await page.waitForFunction(() => document.getElementById('nextText').textContent === '返回浏览器');
    assert.ok(!await page.isVisible('#sheet'));
    assert.deepEqual(await page.evaluate(()=>window.fillKeys),['card','remember']);
    assert.ok(await page.evaluate(()=>window.matchesInput && window.rememberRequested));
    assert.deepEqual(await page.evaluate(()=>window.checkoutBilling),{
      name:'Test Holder',country:'US',line1:'16 Example Road',line2:'',city:'Nashua',region:'NH',postalCode:'03060',
    });
    assert.equal(await page.inputValue('#cvc'),'');
    assert.equal(await page.inputValue('#cardNumber'),'');
    await page.click('#next');
    assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='fill').length),1);
  });
}
test('Personal desktop · US states filter city and ZIP menus, copying one value at a time',options,async t => {
  const page = await fixture(t,[800,610]);
  await prepared(page,false);
  await page.fill('#name','Lin Chen');
  await page.selectOption('#addressPreset','us');
  assert.equal(await page.inputValue('#country'),'US');
  assert.ok(await page.isDisabled('#usCity'));
  assert.ok(await page.isDisabled('#usPostalCode'));
  const values = id => page.locator('#' + id + ' option').evaluateAll(options => options.map(o => o.value).filter(Boolean));
  const states = JSON.parse(regions).states;
  assert.deepEqual(await values('usRegion'),['OR','DE','MT','NH']);
  for (const [state,city,zip] of [['OR','Portland','97204'],['DE','Wilmington','19801'],['MT','Billings','59101'],['NH','Concord','03301']]) {
    const cities = states.find(s => s.code === state).cities;
    await page.selectOption('#usRegion',state);
    assert.equal(await page.inputValue('#name'),'Lin Chen');
    assert.deepEqual(await values('usCity'),cities.map(c => c.name));
    for (const key of ['city','postalCode','line1','line2']) assert.equal(await page.inputValue('#'+key),'');
    assert.ok(await page.isDisabled('#usPostalCode'));
    await page.selectOption('#usCity',city);
    assert.deepEqual(await values('usPostalCode'),cities.find(c => c.name === city).postalCodes);
    assert.equal(await page.inputValue('#postalCode'),'');
    await page.selectOption('#usPostalCode',zip);
    for (const [key,expected] of [['region',state],['city',city],['postalCode',zip]]) {
      await page.click('#usFields [data-copy="' + key + '"]');
      assert.equal(await page.evaluate(() => window.copied),expected);
    }
    await page.fill('#line1','Sample Lane');
    await page.fill('#line2','Unit 1');
  }
  await page.capture('04-address-menus');
  await page.selectOption('#usRegion','OR');
  await page.selectOption('#usCity','Astoria');
  assert.equal(await page.inputValue('#usPostalCode'),'97103');
  await page.fill('#line1','Sample Street');
  await page.selectOption('#usCity','Portland');
  assert.equal(await page.inputValue('#line1'),'');
  assert.equal(await page.inputValue('#usPostalCode'),'');
  await page.click('#toggleRegion');
  await page.fill('#postalCode','97204-1234');
  await page.click('#toggleRegion');
  assert.equal(await page.inputValue('#usPostalCode'),'97204-1234');
  await page.selectOption('#country','PH');
  assert.ok(await page.isHidden('#usFields'));
  assert.ok(await page.isVisible('#postalCode'));
  assert.equal(await page.inputValue('#region'),'');
  await page.selectOption('#country','US');
  assert.ok(await page.isVisible('#usFields'));
  assert.equal(await page.inputValue('#usCity'),'');
});
test('Personal desktop · changing the address on a saved card requires opting in again',options,async t => {
  const page = await fixture(t,[1040,732],{saved:true});
  await prepared(page,true);
  assert.equal(await page.inputValue('#addressPreset'),'card-one');
  await page.fill('#cvc','432');
  await page.selectOption('#addressPreset','us');
  assert.equal(await page.inputValue('#name'),'Lin Chen');
  assert.equal(await page.inputValue('#cvc'),'432');
  assert.equal(await page.inputValue('#line1'),'');
  assert.ok(!await page.isChecked('#rememberCard'));
  assert.ok(await page.isDisabled('#next'));
  await page.selectOption('#addressPreset','card-one');
  assert.equal(await page.inputValue('#city'),'Quezon City');
  assert.ok(await page.isEnabled('#rememberCard'));
  await page.click('#chooseCard');
  assert.match(await page.textContent('#sheet .picker.chosen'),/Lin Chen/);
  await page.getByRole('button',{name:/使用新卡/}).click();
  for (const field of ['cardNumber','expiry','cvc','name','line1','city','postalCode','addressPreset']) {
    assert.equal(await page.inputValue('#' + field),'');
  }
  await page.click('#chooseCard');
  await page.getByRole('button',{name:/Lin Chen/}).click();
  assert.equal(await page.inputValue('#addressPreset'),'card-one');
  assert.equal(await page.inputValue('#cvc'),'');
  assert.equal(await page.textContent('#lastUsed'),'上次使用');
  assert.ok(await page.isChecked('#rememberCard'));
  assert.ok(await page.isVisible('#addressSummary'));
  await page.click('#editAddress');
  await page.fill('#line1','16 Example Road');
  await page.fill('#cvc','432');
  assert.ok(!await page.isChecked('#rememberCard'));
  await page.click('#next');
  assert.equal(await page.evaluate(() => window.requestedCard),'card-one');
  assert.equal(await page.evaluate(() => window.checkoutBilling.line1),'16 Example Road');
  assert.equal(await page.evaluate(() => window.checkoutBilling.name),'Lin Chen');
  assert.equal(await page.evaluate(() => window.rememberRequested),false);
  assert.ok(!await page.isVisible('#sheet'));
});
test('Personal desktop · closing the empty card picker preserves a manual billing draft',options,async t => {
  const page = await fixture(t,[800,610]);
  await prepared(page,false);
  await page.selectOption('#country','US');
  await page.click('#toggleRegion');
  const draft = {name:'Test Holder',line1:'18 Demo Place',line2:'Unit 10',region:'NH',city:'Nashua',postalCode:'03060'};
  for (const [key,value] of Object.entries(draft)) await page.fill('#'+key,value);
  await page.click('#chooseCard');
  await page.click('#dismiss');
  assert.equal(await page.inputValue('#addressPreset'),'');
  assert.ok(await page.isVisible('#region'));
  for (const [key,value] of Object.entries(draft)) assert.equal(await page.inputValue('#'+key),value);
  await page.fill('#name','Edited Holder');
  await page.fill('#cardNumber','4242424242424242');
  await page.fill('#expiry','1235');
  await page.fill('#cvc','321');
  await page.click('#next');
  await page.waitForFunction(() => document.getElementById('nextText').textContent === '返回浏览器');
  assert.deepEqual(await page.evaluate(() => window.checkoutBilling),{...draft,country:'US',name:'Edited Holder'});
  assert.ok(await page.evaluate(() => window.matchesInput));
});
test('Personal desktop · a pasted card and user-supplied street address follow the same prefill path',options,async t => {
  const page = await fixture(t,[800,610]);
  await prepared(page,false);
  await page.fill('#rawCard','4242424242424242 | 12/35 | 321 | Lin Chen');
  await page.click('#parseCard');
  await page.selectOption('#addressPreset','us');
  await page.selectOption('#usRegion','OR');
  await page.selectOption('#usCity','Portland');
  await page.selectOption('#usPostalCode','97204');
  assert.equal(await page.inputValue('#line1'),'');
  assert.ok(await page.isDisabled('#next'));
  await page.fill('#line1','16 Example Road');
  await page.fill('#line2','Suite 5');
  await page.click('#next');
  await page.waitForFunction(() => document.getElementById('nextText').textContent === '返回浏览器');
  assert.deepEqual(await page.evaluate(()=>window.fillKeys),['card','remember']);
  assert.ok(await page.evaluate(()=>window.matchesInput && !window.rememberRequested));
  assert.deepEqual(await page.evaluate(()=>window.checkoutBilling),{
    name:'Lin Chen',country:'US',line1:'16 Example Road',line2:'Suite 5',city:'Portland',region:'OR',postalCode:'97204',
  });
  assert.ok(!await page.isVisible('#sheet'));
});
test('Personal desktop · a verified subscription restores its account, selected profile, address and date',options,async t => {
  const page = await fixture(t,[1040,732],{saved:true});
  await page.evaluate(() => {
    window.previousCards = [{id:'legacy-profile',brand:'Visa',last4:'4242',expiry:'12/35',
      billing:{name:'Lin Example',country:'US',line1:'16 Example Road',line2:'Unit 5',city:'Concord',region:'NH',postalCode:'03301'},
      subscriptions:[{plan:'100',at:1792000000},{plan:'plus',at:1780000000}]}];
  });
  await prepared(page,true);
  assert.equal(await page.inputValue('#addressPreset'),'legacy-profile');
  assert.equal(await page.inputValue('#name'),'Lin Example');
  assert.equal(await page.inputValue('#cvc'),'');
  assert.match(await page.textContent('#cardUsage'),/本账号曾订阅.*Pro 100.*2026.*共 2 次/);
  assert.match(await page.textContent('#addressSummary'),/16 Example Road.*Unit 5.*Concord.*NH.*03301/);
  assert.ok(await page.isEnabled('#rememberCard'));
  assert.ok(!await page.isChecked('#rememberCard'));
  assert.match(await page.textContent('#saveText'),/本机钥匙串/);
  await page.locator('#addressSummary button[aria-label="复制邮编"]').click();
  assert.equal(await page.evaluate(()=>window.copied),'03301');
  await page.click('#chooseCard');
  assert.match(await page.textContent('#sheetContent'),/lin@example.test/);
  assert.match(await page.textContent('#sheet .chosen'),/Lin Example.*Concord.*曾订阅.*Pro 100/);
  const prefill = page.getByRole('button',{name:/Lin Chen/});
  assert.match(await prefill.textContent(),/本账号曾预填.*Plus/);
  assert.doesNotMatch(await prefill.textContent(),/曾订阅/);
  await page.capture('04-linked-picker');
  await prefill.click();
  assert.equal(await page.inputValue('#city'),'Quezon City');
  assert.equal(await page.inputValue('#cvc'),'');
  await page.click('#chooseCard');
  await page.getByRole('button',{name:/Lin Example/}).click();
  await page.click('#editAddress');
  assert.equal(await page.inputValue('#usRegion'),'NH');
  assert.equal(await page.inputValue('#usCity'),'Concord');
  assert.equal(await page.inputValue('#usPostalCode'),'03301');
  assert.equal(await page.inputValue('#name'),'Lin Example');
});
test('Personal desktop · account match ignores other emails and cannot silently substitute an expired card',options,async t => {
  const page = await fixture(t,[800,610],{saved:true});
  await page.evaluate(() => {
    const billing = {name:'Sample',country:'US',line1:'10 Sample St',line2:'',city:'Portland',region:'OR',postalCode:'97204'};
    const recent = {id:'recent',expiry:'11/21',brand:'Visa',last4:'1234',billing};
    const last = {cardId:'recent',at:1781230000,plan:'plus',email:'LIN@example.test'};
    window.profiles = {last,cards:[recent,{...recent,id:'other',expiry:'12/35',billing:{...billing,name:'Other Person'}}],
      history:[{...last,cardId:'other',email:'someone@example.test',at:1794560000},last]};
  });
  await prepared(page,true);
  assert.ok(await page.isHidden('#savedCard'));
  assert.equal(await page.inputValue('#name'),'');
  await page.click('#chooseCard');
  const expired = page.getByRole('button',{name:/已过期/});
  assert.ok(await expired.isDisabled());
  assert.match(await expired.textContent(),/本账号曾预填/);
  assert.doesNotMatch(await page.getByRole('button',{name:/Other Person/}).textContent(),/本账号|已核实订阅|上次使用/);
  assert.doesNotMatch(await page.textContent('#sheetContent'),/someone@example/);
});
test('Personal desktop · history shows the linked billing and only asks native code to export JSON',options,async t => {
  const page = await fixture(t,[1040,732],{saved:true});
  await prepared(page,true);
  await page.fill('#cvc','987');
  await page.click('#history');
  await page.waitForSelector('#sheet .export');
  assert.match(await page.textContent('.historyRow'),/lin@example.test.*Plus.*Visa.*4242.*Lin Chen.*28 Sample Lane.*成功预填/);
  assert.doesNotMatch(await page.textContent('#sheetContent'),/987|CSV|42424242/);
  await page.capture('04-records');
  await page.evaluate(()=>{window.cancelExport=true;});
  await page.click('#sheet .export');
  assert.ok(await page.isHidden('#sheet [role=status]'));
  await page.evaluate(()=>{window.cancelExport=false;});
  await page.click('#sheet .export');
  assert.deepEqual(await page.evaluate(()=>window.exportRequest),{});
  assert.match(await page.textContent('#sheet [role=status]'),/已导出 1 组/);
  assert.ok(!await page.evaluate(()=>window.commands.includes('fill')));
  await page.getByRole('button',{name:'清空预填记录'}).click();
  await page.click('#sheet .primary');
  await page.waitForSelector('#sheet .export',{state:'detached'});
  assert.match(await page.textContent('#sheetContent'),/暂无记录/);
  await page.click('#dismiss');
  assert.ok(!await page.isChecked('#rememberCard'));
  assert.ok(await page.isHidden('#cardUsage'));
});
test('Personal desktop · invalid or expired replacement details cannot submit a previously entered card',options,async t => {
  const page = await fixture(t,[800,610]);
  await prepared(page,false);
  const paste = async raw => {
    await page.fill('#rawCard',raw);
    await page.click('#parseCard');
  };
  await page.fill('#line1','12 Sample Lane');
  await page.fill('#city','Sample City');
  await paste('4242424242424242 | 12/35 | 123 | Lin Chen');
  assert.ok(await page.isEnabled('#next'));
  await paste('unrecognized');
  for (const field of ['cardNumber','expiry','cvc','rawCard']) assert.equal(await page.inputValue('#'+field),'');
  assert.ok(await page.isDisabled('#next'));
  await paste('4242424242424242 12/2021 123 Lin Chen');
  assert.ok(await page.isDisabled('#next'));
  assert.match(await page.textContent('#message'),/有效期|过期/);
  await paste('4242424242424241 12/2035 123 Lin Chen');
  assert.ok(await page.isDisabled('#next'));
  assert.match(await page.textContent('#message'),/卡号/);
  await paste('4242424242424242 12/2035 123 Lin Chen');
  assert.equal(await page.inputValue('#line1'),'12 Sample Lane');
  assert.equal(await page.inputValue('#expiry'),'12/35');
  assert.ok(await page.isEnabled('#next'));
  assert.ok(!await page.evaluate(()=>window.commands.includes('fill')));
});

test('Personal desktop · manual checkout sends only the handoff choice and keeps the billing copy buttons usable',options,async t => {
  const page = await fixture(t,[800,610],{saved:true});
  await prepared(page,true);
  await page.fill('#cvc','321');
  await page.click('#manual');
  await page.click('#sheet .primary');
  await page.waitForFunction(() => document.getElementById('nextText').textContent === '返回浏览器');
  assert.deepEqual(await page.evaluate(()=>window.fillKeys),['manual']);
  assert.equal(await page.inputValue('#cvc'),'');
  await page.click('#copyAll');
  assert.equal(await page.evaluate(()=>window.copied),'Lin Chen\nPhilippines\n28 Sample Lane\nQuezon City\nMetro Manila\n1100');
  await page.locator('#payment [aria-label="复制城市"]:visible').click();
  assert.equal(await page.evaluate(()=>window.copied),'Quezon City');
  await page.click('#next');
  assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='fill').length),1);
});

test('Personal desktop offers recheck when Chrome is missing, never a browser download',options,async t => {
  const page = await fixture(t,[1040,732],{missing:true});
  assert.ok(await page.isVisible('#missing'));
  assert.ok(await page.isDisabled('#next'));
  assert.doesNotMatch(await page.locator('body').innerText(),/Camoufox|Chromium|自动支付/);
  assert.ok(await page.isChecked('#localMode'));
});
test('Personal desktop · an unconfirmed session can be checked in place or ended without resubmitting',options,async t => {
  const page=await fixture(t,[800,610],{saved:true});
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  await page.evaluate(()=>{window.loginStatus='awaiting_account';});
  await page.fill('#token','fixture-token');
  await page.click('#next');
  await page.waitForSelector('#accountWait:visible');
  assert.ok(await page.isHidden('#tokenEditor'));
  assert.ok(await page.isHidden('#verified'));
  assert.equal(await page.inputValue('#token'),'');
  assert.equal(await page.textContent('#nextText'),'重新检查登录');
  assert.match(await page.textContent('#message'),/无需再次粘贴/);
  assert.equal(await page.isDisabled('[data-step="3"]'),true);
  assert.ok(await page.locator('#content').evaluate(el=>el.scrollHeight<=el.clientHeight+2 && el.scrollWidth<=el.clientWidth+2));
  await page.capture('02-account-wait');
  await page.click('#viewAccountWindow');
  assert.equal(await page.evaluate(()=>window.commands.filter(op=>op==='focus').length),1);
  await page.click('#next');
  await page.waitForSelector('#next:enabled');
  assert.ok(await page.isVisible('#accountWait'));
  await page.evaluate(()=>{window.loginStatus='authenticated';});
  await page.click('#next');
  await page.waitForSelector('#verified:visible');
  assert.equal(await page.textContent('#accountEmail'),'lin@example.test');
  assert.ok(await page.isHidden('#accountWait'));
  assert.deepEqual(await page.evaluate(()=>window.commands.filter(op=>['login','recheck','fill','stop'].includes(op))),['login','recheck','recheck']);
  await page.click('#changeAccount');
  await page.click('#sheet .primary');
  await page.waitForSelector('#token:enabled');
  await page.evaluate(()=>{window.loginStatus='awaiting_account';});
  await page.fill('#token','fixture-token');
  await page.click('#next');
  await page.waitForSelector('#accountWait:visible');
  await page.click('#back');
  await page.click('#sheet .primary');
  await page.waitForSelector('#token:enabled');
  assert.equal(await page.inputValue('#token'),'');
  assert.equal(await page.isHidden('#accountWait'),true);
  assert.equal(await page.isDisabled('#next'),true);
});
test('Manual verification and switching identity reset the billing draft',options,async t => {
  const page = await fixture(t,[1040,732],{saved:true});
  await page.click('#next');
  await page.waitForSelector('#identity:visible');
  await page.evaluate(() => { window.loginStatus = 'awaiting_verification'; });
  await page.fill('#token','fixture-token');
  await page.click('#next');
  await page.waitForFunction(() => document.querySelector('#nextText').textContent.includes('重新检查'));
  await page.evaluate(() => { window.loginStatus = 'authenticated'; });
  await page.click('#next');
  await page.waitForSelector('#verified:visible');
  await page.click('#next'); await page.click('#next');
  await page.waitForSelector('#savedCard:visible');
  await page.fill('#cvc','432');
  await page.click('#steps [data-step="2"]');
  assert.equal(await page.inputValue('#cvc'),'');
  await page.click('#changeAccount'); await page.click('#sheet .primary');
  await page.waitForSelector('#token:enabled');
  for (const key of ['line1','name','cvc','token','cardNumber']) assert.equal(await page.inputValue('#'+key),'');
  assert.equal(await page.textContent('#accountEmail'),'');
});
