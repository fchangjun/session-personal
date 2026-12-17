import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import { chromium } from 'playwright';
import { PersonalRuntime, PersonalService } from '../src/personal-service.js';
import { accountPageState } from '../src/personal-account.js';
import { eventually, temporaryDirectory } from './helpers.js';

const origin = 'https://identity.test';
const accountUrl = origin + '/settings/account';
const options = { skip:!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), timeout:35000 };
const node = { host:'192.0.2.1',port:1234,username:'fixture',password:'node-only',protocol:'http',relayMode:'direct' };
const email = 'lin+personal@example.test';
function field(label, value, control = value) {
  return '<div><div><div><div><span>'+label+'</span></div><div>Details</div></div></div>' +
    '<div><span>'+value+'</span><button aria-label="更改电子邮箱：'+control+'" onclick="location.href=\'/changed\'"></button></div></div>';
}
const row = field('电子邮箱',email);
function settings(content = row, heading = '账户') {
  return '<!doctype html><meta charset="utf-8"><main><header><h1>'+heading+'</h1></header>' +
    field('用户名','decoy@example.test')+content+'</main>';
}

async function fixture(t) {
  const root = await temporaryDirectory();
  const browser = await chromium.launch({channel:'chrome',headless:true});
  const runtime = new PersonalRuntime({origin,timeout:2800});
  const state = {session:{json:{user:{},accessToken:'fixture-only'}},home:'<main>Pro · chat@example.test</main>',account:{body:settings()},checks:0,visits:0,preparations:[],other:[]};
  runtime.bridge = async () => ({close:async()=>{}});
  runtime.probe = async () => '203.0.113.9';
  runtime.launch = async () => {
    const context = await browser.newContext({serviceWorkers:'block'});
    await context.route('**/*',async route => {
      const url = route.request().url();
      if (url === origin+'/') return route.fulfill({contentType:'text/html; charset=utf-8',body:state.home});
      if (url === origin+'/auth/login') return route.fulfill({contentType:'text/html',body:'<main><h1>Log in</h1></main>'});
      if (url === origin+'/api/auth/session') {
        state.checks++;
        return route.fulfill(state.session);
      }
      if (url === accountUrl) {
        state.visits++;
        return route.fulfill({contentType:'text/html',...state.account});
      }
      state.other.push(url);
      return route.abort();
    });
    return context;
  };
  runtime.prepareCheckout = async (ctx, details, opts) => {
    state.preparations.push({email:opts.accountEmail,plan:opts.plan,pages:ctx.pages().length});
    return {plan:opts.plan};
  };
  const service = new PersonalService({runtime,root,installed:async()=>true});
  service.manager.accountRetryDelays = [10];
  await service.init();
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    await fs.rm(root,{recursive:true,force:true});
    assert.deepEqual(state.other,[]);
  });
  await service.command('test',{config:node});
  await eventually(()=>service.snapshot().status==='network_ok');
  const start = async () => {
    await service.command('login',{token:'sample-token'});
    return service.manager.operation;
  };
  const login = async () => {
    const op=await start();
    await op.task;
    return op;
  };
  return {browser,state,start,login,service};
}

test('Personal identity · read only a unique visible, labelled email on the actual account page',options,async t=>{
  const {browser} = await fixture(t);
  const page = await browser.newPage();
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:settings()}));
  await page.goto(accountUrl);
  const read = async () => (await page.evaluate(accountPageState,{url:accountUrl,readEmail:true}))?.account?.email || false;
  assert.equal(await read(),email);
  for (const [label,heading] of [['Email','Account'],['電子郵件地址','帳戶']]) {
    await page.setContent(settings(field(label,email),heading));
    assert.equal(await read(),email);
  }
  for (const html of [
    settings(''),settings(row,'Profile'),settings(field('电子邮箱',email,'different@example.test')),
    settings(row+field('电子邮箱','another@example.test')),settings('<div hidden>'+row+'</div>'),
    settings('<div style="opacity:0">'+row+'</div>'),settings(row.replace('<span>lin','<span contenteditable>lin')),
    settings(field('电子邮箱','l***@example.test')),settings(field('电子邮箱','mailto:'+email)),
    settings(field('电子邮箱','two@example.test '+email)),settings('<div>电子邮箱 '+email+'</div>'),
  ]) {
    await page.setContent(html);
    assert.equal(await read(),false);
  }
  for (const url of [origin+'/c/chat','https://untrusted.test/settings/account',accountUrl+'?other']) {
    await page.goto(url);
    assert.equal(await read(),false);
  }
});

test('Personal identity · empty sessions stay unverified even when Settings would show an email', options, async t => {
  const {service,login,state} = await fixture(t);
  state.session.json = {};
  await login();
  assert.equal(service.snapshot().status, 'awaiting_account');
  assert.equal(service.snapshot().account, null);
  assert.deepEqual([state.checks, state.visits], [2, 0]);
  await assert.rejects(service.command('fill', {plan:'plus',manual:true}), {code:'NOT_VERIFIED'});
  await assert.rejects(service.command('legacy'), {code:'NOT_VERIFIED'});
  assert.deepEqual(state.preparations, []);
});

test('Personal identity · authenticated session without email falls back to fresh Settings, closes only its tab and rechecks before checkout',options,async t=>{
  const {service,login,state}=await fixture(t);
  state.account.body = settings('<section id="pending"></section>')+
    '<script>setTimeout(()=>document.querySelector("#pending").innerHTML='+JSON.stringify(row)+',200)</script>';
  const op = await login();
  assert.equal(service.snapshot().status,'authenticated');
  assert.deepEqual(service.snapshot().account,{email,source:'settings',plan:null});
  assert.deepEqual([state.checks,state.visits],[2,1]);
  assert.deepEqual(op.context.pages().map(p=>p.url()),[origin+'/']);
  await service.command('fill',{plan:'plus',manual:true});
  await op.task;
  assert.deepEqual([state.checks,state.visits],[3,2]);
  assert.deepEqual(state.preparations,[{email,plan:'plus',pages:1}]);
  assert.doesNotMatch(JSON.stringify(service.snapshot()),/decoy|chat@|sample-token|node-only/);
});

test('Personal identity · refuses a different website email before opening billing or reading a saved card',options,async t=>{
  const {service,login,state}=await fixture(t);
  state.session.json = {user:{},accessToken:'test-only'};
  await login();
  assert.equal(service.snapshot().account?.email,email);
  state.account.body = settings(field('电子邮箱','different@example.test'));
  service.legacy.readCard=()=>assert.fail('must not access card');
  const result=await service.command('fill',{plan:'plus',legacyId:'sample'});
  assert.equal(result.status,'account_changed');
  assert.equal(state.visits,2);
  assert.equal(service.manager.operation,null);
  assert.deepEqual(state.preparations,[]);
  assert.doesNotMatch(JSON.stringify(result),/different@|test-only/);
});

const profileHome = '<button aria-label="打开个人资料菜单">Pro</button>' +
  '<script>sessionStorage.setItem("fixture-home", "ready")</script>';

test('Personal identity · use the signed-in home tab when the site needs its tab state, including before prefill',options,async t=>{
  const {service,state,login}=await fixture(t);
  state.home=profileHome;
  state.account.body=settings()+'<script>if (!sessionStorage.getItem("fixture-home")) location.replace("/auth/login")</script>';
  const op=await login();
  assert.equal(service.snapshot().status,'authenticated');
  assert.equal(service.snapshot().account.email,email);
  assert.equal(op.context.pages().length,1);
  await service.command('fill',{plan:'plus',manual:true});
  await op.task;
  assert.equal(state.visits,2);
  assert.deepEqual(state.preparations,[{email,plan:'plus',pages:1}]);
});

test('Personal identity · a login redirect stays visible and recheck waits for the website without creating more tabs',options,async t=>{
  const {service,state,login}=await fixture(t);
  state.home=profileHome;
  state.account.body='<main></main><script>setTimeout(() => location.replace("/auth/login"), 150)</script>';
  const op=await login();
  const assertWaiting=async()=>{
    assert.equal(service.snapshot().status,'awaiting_account');
    assert.match(service.snapshot().message,/重新登录/);
    assert.equal(service.snapshot().account,null);
    assert.deepEqual(op.context.pages().map(p=>p.url()),[origin+'/auth/login']);
    await assert.rejects(service.command('fill',{plan:'plus',manual:true}),{code:'NOT_VERIFIED'});
    await assert.rejects(service.command('legacy'),{code:'NOT_VERIFIED'});
  };
  await assertWaiting();
  await service.command('recheck');
  await op.task;
  await assertWaiting();
  assert.equal(state.visits,1);
  state.session.json={user:{email},accessToken:'fixture-only'};
  await op.context.pages()[0].goto(origin+'/');
  await service.command('recheck');
  await op.task;
  assert.equal(service.snapshot().account.email,email);
  assert.equal(service.manager.operation,op);
  assert.deepEqual(state.preparations,[]);
});

test('Personal identity · a visible login prompt blocks the email behind it, without changing an unsent draft',options,async t=>{
  const {service,state,login}=await fixture(t);
  state.home=profileHome+'<textarea>unsent fixture</textarea>';
  state.account.body=settings()+'<dialog open><h2>请重新登录</h2><button>登录</button></dialog>';
  const op=await login();
  assert.equal(service.snapshot().status,'awaiting_account');
  assert.match(service.snapshot().message,/重新登录/);
  assert.equal(service.snapshot().account,null);
  const [home,prompt]=op.context.pages();
  assert.equal(await home.locator('textarea').inputValue(),'unsent fixture');
  assert.equal(prompt.url(),accountUrl);
  await service.command('recheck');
  await op.task;
  assert.deepEqual(op.context.pages(),[home,prompt]);
  assert.equal(state.visits,1);
  assert.equal(service.snapshot().account,null);
  await prompt.close();
  state.account.body=settings()+'<dialog><button>登录</button></dialog>';
  await service.command('recheck');
  await op.task;
  assert.equal(service.snapshot().account.email,email);
  assert.equal(await home.locator('textarea').inputValue(),'unsent fixture');
});

test('Personal identity · no settings lookup on explicit errors, challenges or a complete session',options,async t=>{
  const {service,login,state} = await fixture(t);
  for(const [reply,expected] of [
    [{status:401},'error'],[{status:403},'awaiting_verification'],[{status:429},'awaiting_verification'],
    [{status:503},'error'],[{json:{error:'private-test-error'}},'error'],
    [{json:{user:{email},accessToken:'test-only',account:{plan_type:'pro'}}},'authenticated'],
  ]) {
    state.session=reply;
    await login();
    assert.equal(service.snapshot().status,expected);
    assert.doesNotMatch(JSON.stringify(service.snapshot()),/test-only|private-test-error/);
    assert.equal(state.visits,0);
    await service.command('stop');
  }
});

test('Personal identity · a missing settings page can recover in place, challenges stop checks and cancellation cleans up',options,async t=>{
  const {service,login,start,state}=await fixture(t);
  state.account.status=503;
  const op=await login();
  assert.equal(service.snapshot().status,'awaiting_account');
  assert.equal(service.snapshot().account,null);
  assert.equal(op.context.pages().length,1);
  await assert.rejects(service.command('fill',{plan:'plus',manual:true}),{code:'NOT_VERIFIED'});
  state.account.status=200;
  await service.command('recheck');
  await op.task;
  assert.equal(service.manager.operation,op);
  assert.equal(service.snapshot().account?.email,email);
  await service.command('stop');
  state.account={headers:{'cf-mitigated':'challenge'},body:'<title>Just a moment</title>'+settings()};
  const challenged = await login();
  assert.equal(service.snapshot().status,'awaiting_verification');
  assert.equal(service.snapshot().account,null);
  assert.equal(challenged.context.pages().length,2);
  await service.command('stop');
  state.account={body:settings('')};
  const visits=state.visits;
  await start();
  await eventually(()=>state.visits>visits);
  await service.command('stop');
  assert.equal(service.manager.operation,null);
  assert.equal(service.snapshot().account,null);
  assert.deepEqual(state.preparations,[]);
});
