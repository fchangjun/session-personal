import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Server } from 'proxy-chain';
import { AppError } from '../src/errors.js';
import { detectProtocol, parsePersonalNode, personalNode, personalRoute } from '../src/personal-network.js';
import { PersonalRuntime, PersonalService } from '../src/personal-service.js';
import { systemProxyRelay } from '../src/system-proxy.js';
import { temporaryDirectory, eventually, websiteFixture, socksProxyFixture, httpProxyFixture, listen, trackSockets } from './helpers.js';

const config = { host:'192.0.2.11', port:9010, username:'sample', password:'sample-pass' };
const verified = 'ip=203.0.113.8\nloc=PH\n';
const installed = async () => true;

test('Personal network · bare paste defaults to automatic, explicit protocol and two-line credentials survive', () => {
  const raw = '192.0.2.11:9010:sample:sample-pass';
  for (const value of [raw, '192.0.2.11:9010\\\nsample:sample-pass', '192.0.2.11:9010\r\nsample:sample-pass',
    'sample:sample-pass@192.0.2.11:9010']) {
    assert.deepEqual(parsePersonalNode(value), { ...config, protocol:'auto' });
  }
  assert.equal(parsePersonalNode(raw,'http').protocol,'http');
  assert.equal(parsePersonalNode('https://'+raw).protocol,'https');
  assert.equal(parsePersonalNode('socks5://sample:p%40ss%3Ax@server.example:5010').password,'p@ss:x');
  assert.equal(parsePersonalNode('server.example:5010\\\r\nsample:p:@ss/!').password,'p:@ss/!');
  assert.deepEqual(personalNode(config), { ...config, protocol:'auto', relayMode:'auto', dnsMode:'auto' });
  for (const value of ['proxy.example:443\nproxy2.example:8080',raw+'\n'+raw,'host:90\n'+raw,
    'host:90\\\nuser:pass\nextra','https://example.com/extract?key=private','host:0:u:p']) {
    assert.throws(() => parsePersonalNode(value), {code:'INVALID_PROXY'});
  }
  for (const key of ['protocol','dnsMode','relayMode']) {
    assert.throws(() => personalNode({...config,[key]:'unexpected'}), {code:'INVALID_PROXY'});
  }
});

for (const protocol of ['socks5','http']) test('Personal network · identify '+protocol+' with no password sent during discovery',async t => {
  const proxy = await (protocol === 'http' ? httpProxyFixture : socksProxyFixture)({port:4443});
  t.after(() => proxy.close());
  const {host,port} = proxy.config;
  assert.equal(await detectProtocol({host,port}),protocol);
  assert.equal(proxy.stats.authenticated,0);
  assert.equal(proxy.stats.rejected,protocol === 'http' ? 1 : 0);
});

test('Personal network · cancelling during protocol detection closes the pending socket and sends no credentials',async t => {
  const bytes = [];
  const server = createServer(socket => socket.on('data', chunk => bytes.push(chunk)));
  const close = trackSockets(server);
  t.after(close);
  const port = await listen(server);
  const controller = new AbortController();
  const detecting = detectProtocol({...config,host:'127.0.0.1',port},controller.signal);
  await eventually(() => bytes.length);
  controller.abort();
  await assert.rejects(detecting,{code:'CANCELLED'});
  assert.deepEqual(Buffer.concat(bytes),Buffer.from([5,1,2]));
});

for (const [variant, reason, code] of [
  ['header','Chinese Mainland IP not accessible','PROXY_SOURCE_RESTRICTED'],
  ['body','Chinese Mainland IP not accessible','PROXY_SOURCE_RESTRICTED'],
  ['unknown','untrusted-private-message','PROXY_FORBIDDEN'],
]) test('Personal network · segmented HTTP 403 is reported without forwarding provider data · '+variant,async t => {
  const requests = [];
  const server = createServer(socket => {
    socket.on('error',()=>{});
    socket.once('data',chunk=>{
      requests.push(chunk.toString('ascii'));
      if (chunk[0]===5) return socket.end();
      if (variant==='body') {
        socket.write('HTTP/1.1 403 Forbidden\nContent-Type: text/plain\nProxy-Authenticate: Basic realm="fixture"\n\n');
        return setTimeout(()=>socket.end('errorMsg: '+reason),15);
      }
      socket.write('HTTP/1.1 403 Forbidden\r\nProxy-Authenticate: Basic realm="fixture"\r\n');
      setTimeout(()=>socket.end('X-Filler: '+'x'.repeat(350)+'\r\nerrorMsg: '+reason+'\r\n\r\n'),15);
    });
  });
  const close=trackSockets(server);
  t.after(close);
  const port=await listen(server);
  let relayChecks=0;
  const service=await setup(t,new PersonalRuntime({relayResolver:async()=>{
    relayChecks++;
    throw new AppError('SYSTEM_PROXY_UNAVAILABLE','fixture');
  }}));
  await service.command('test',{config:{...config,host:'127.0.0.1',port}});
  await eventually(()=>service.snapshot().status!=='testing');
  const result=service.snapshot();
  assert.equal(result.status,'network_error');
  assert.equal(result.error.code,code);
  assert.match(result.error.message,/403/);
  assert.equal(result.error.message.includes('中国大陆'),code==='PROXY_SOURCE_RESTRICTED');
  assert.equal(relayChecks,code==='PROXY_SOURCE_RESTRICTED'?1:0);
  if (relayChecks) assert.match(result.error.message,/未找到可用的系统代理/);
  assert.doesNotMatch(JSON.stringify(result),/untrusted-private-message|fixture|sample-pass|errorMsg|Chinese Mainland/);
  assert.equal(requests.length,2);
  assert.doesNotMatch(requests.join(''),/Proxy-Authorization|sample-pass/i);
  await assert.rejects(service.command('login',{token:'fixture'}),{code:'PROXY_REQUIRED'});
});

test('Personal network · an explicit HTTP proxy can report a 403 on the probe without confusing it with 407',async t => {
  const node=personalNode({...config,protocol:'http',relayMode:'direct'});
  const signal=new AbortController().signal;
  const runtime=new PersonalRuntime();
  for(const [statusCode,code] of [[403,'PROXY_SOURCE_RESTRICTED'],[407,'PROXY_AUTH_FAILED']]) {
    const route=await personalRoute(node,node,signal);
    let calls=0;
    const page={async goto(url) {
      calls++;
      const hostname=new URL(url).hostname;
      const {customTag}=await route.prepare({hostname,port:443,isHttp:false,request:{}});
      const response={statusCode,headers:{}};
      if (statusCode===403) {
        route.onTunnelFailure({response,customTag:'unrelated.example'});
        assert.equal(route.failure,undefined);
      }
      route.onTunnelFailure({response,customTag,head:Buffer.from('errorMsg: Chinese Mainland IP not accessible')});
      throw Error('connection unavailable');
    }};
    await assert.rejects(runtime.probe({pages:()=>[page]},{networkMode:'proxy',signal,bridge:{route}}),{code});
    assert.equal(calls,1);
  }
});

function response(url, text = verified) {
  return { ok:()=>true,url:()=>url,request:()=>({redirectedFrom:()=>null}),text:async()=>text };
}
test('Personal network · HTTP 407 on unrelated Chrome traffic does not reject the probe credentials', async () => {
  const node = personalNode({...config,protocol:'http',relayMode:'direct'});
  const signal = new AbortController().signal;
  const route = await personalRoute(node,node,signal);
  const background = () => route.onTunnelFailure({
    response:{statusCode:407,headers:{}},customTag:'background.example',
  });
  // Chrome starts background requests before the first trace navigation.
  background();
  const page = {async goto(url) {
    background();
    return response(url);
  }};
  const ip = await new PersonalRuntime().probe({pages:()=>[page]},{
    signal,networkMode:'proxy',bridge:{route},
  });
  assert.equal(ip,'203.0.113.8');
  assert.equal(route.failure,undefined);
});

test('Personal network · distinguish repeated disconnects from timeouts, certificate errors and recovery', async () => {
  for (const [last,expected] of [
    ['ERR_CONNECTION_RESET','PROXY_CONNECTION_CLOSED'],
    ['ERR_TIMED_OUT','PROXY_CHECK_FAILED'],
    ['ERR_CERT_DATE_INVALID','PROXY_CERTIFICATE'],
    ['success',null],
  ]) {
    let calls = 0;
    const page = {async close(){}, async goto(url) {
      const result = ++calls === 1 ? 'ERR_CONNECTION_CLOSED' : last;
      if (result === 'success') return response(url);
      throw Error('page.goto: net::'+result+' at private-fixture');
    }};
    const probe = new PersonalRuntime().probe({pages:()=>[page],newPage:async()=>page},{
      signal:new AbortController().signal,networkMode:'proxy',
    });
    if (expected) await assert.rejects(probe, e=>e.code === expected && !e.message.includes('private-fixture'));
    else assert.equal(await probe,'203.0.113.8');
    assert.equal(calls,2);
  }
});

test('Personal network · a generic tunnel 403 is scoped to the probe host and cannot override a valid trace', async () => {
  for (const successAt of [1, 2, null]) {
    const node = personalNode({...config, protocol:'http', relayMode:'direct'});
    const signal = new AbortController().signal;
    const route = await personalRoute(node, node, signal);
    const hosts = [];
    const page = { async close() {}, async goto(url) {
      const hostname = new URL(url).hostname;
      hosts.push(hostname);
      route.onTunnelFailure({ response:{statusCode:403,headers:{}}, customTag:hostname });
      if (hosts.length === successAt) return response(url);
      throw Error('tunnel failed');
    }};
    const probe = new PersonalRuntime().probe({ pages:()=>[page], newPage:async()=>page }, {
      signal, networkMode:'proxy', bridge:{route},
    });
    if (successAt) assert.equal(await probe, '203.0.113.8');
    else await assert.rejects(probe, {code:'PROXY_FORBIDDEN'});
    assert.equal(hosts.length, successAt ?? 2);
    assert.equal(new Set(hosts).size, hosts.length);
    assert.equal(route.dnsMode, 'proxy');
  }
});

test('Personal network · failed remote DNS switches only the CONNECT target, then pins the tested mode for login',async () => {
  const prefs = personalNode({...config,protocol:'socks5',relayMode:'direct'});
  const node = {...prefs};
  const signal = new AbortController().signal;
  const queries = [], attempts = [];
  const route = await personalRoute(node,node,signal,async host => { queries.push(host); return '203.0.113.81'; });
  let closed = 0;
  const page = {async close() {},async goto(url) {
    const hostname = new URL(url).hostname;
    const request = {url:hostname+':443'};
    const {upstreamProxyUrl} = await route.prepare({request,hostname,port:443,isHttp:false});
    assert.equal(new URL(upstreamProxyUrl).hostname,config.host);
    attempts.push(request.url);
    if (attempts.length === 1) throw new Error('net::ERR_CONNECTION_CLOSED');
    return response(url);
  }};
  const result = await new PersonalRuntime().probe({pages:()=>[page],newPage:async()=>page},{
    signal,networkMode:'proxy',bridge:{route,resetConnections(){closed++;}},
  });
  assert.equal(result,'203.0.113.8');
  assert.deepEqual(attempts,['www.cloudflare.com:443','203.0.113.81:443']);
  assert.deepEqual(queries,['www.cloudflare.com']);
  assert.equal(closed,1);
  assert.equal(node.dnsMode,'local');
  assert.equal(prefs.dnsMode,'auto');
  const login = await personalRoute(node,node,signal);
  assert.equal(login.autoDns,false);
  assert.equal(login.dnsMode,'local');
});

test('Personal network · manual DNS is honored and a mismatched region cannot trigger another route',async () => {
  for (const dnsMode of ['local','proxy','auto']) {
    const node = personalNode({...config,protocol:'http',relayMode:'direct',dnsMode});
    let calls = 0;
    const signal = new AbortController().signal;
    const route = await personalRoute(node,node,signal);
    const page = {async goto(url) { calls++; return response(url,verified.replace('PH','US')); }};
    assert.equal(route.dnsMode,dnsMode === 'local' ? 'local' : 'proxy');
    assert.equal(route.autoDns,dnsMode === 'auto');
    await assert.rejects(new PersonalRuntime().probe({pages:()=>[page]},{signal,networkMode:'proxy',bridge:{route}}),
      {code:'COUNTRY_MISMATCH'});
    assert.equal(calls,1);
  }
});

async function setup(t, runtime) {
  const root = await temporaryDirectory();
  const service = new PersonalService({root, runtime, installed});
  await service.init();
  t.after(async () => { await service.shutdown(); await fs.rm(root,{recursive:true,force:true}); });
  return service;
}

test('Personal network · other regions require a valid exit at test and login, PH mode remains strict',async t=>{
  const runtime=new PersonalRuntime();
  const launches=[];
  let body=verified.replace('PH','JP');
  runtime.bridge=async (node,{signal})=>({
    route:await personalRoute(node,node,signal),close:async()=>{},
  });
  runtime.launch=async (dir,bridge,{testing})=>{
    launches.push([bridge.route.mode,testing]);
    const context=new EventEmitter();
    context.close=async()=>{};
    context.pages=()=>[{goto:async url=>response(url,body)}];
    return context;
  };
  runtime.watch=()=>()=>{};
  runtime.navigate=runtime.inject=async()=>{};
  runtime.verify=async()=>({kind:'authenticated',account:{email:'lin@example.test'}});
  const service=await setup(t,runtime);
  const choose=async mode=>{
    await service.command('test',{mode,config:{...config,protocol:'http',dnsMode:'proxy',relayMode:'direct'}});
    await eventually(()=>service.snapshot().status!=='testing');
    return service.snapshot();
  };
  assert.equal((await choose('ph')).error.code,'COUNTRY_MISMATCH');
  assert.equal((await choose('other')).country,'JP');
  assert.equal(service.snapshot().mode,'other');
  await service.command('login',{token:'fixture'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().status,'authenticated');
  assert.deepEqual(launches,[['ph',true],['other',true],['other',true],['other',false]]);
  await service.command('stop');
  body='ip=invalid\nloc=JP\n';
  await service.command('login',{token:'fixture'});
  await service.manager.operation.task;
  assert.equal(service.snapshot().error.code,'PROXY_CHECK_FAILED');
  assert.equal(service.snapshot().tested,false);
  assert.equal(launches.at(-1)[1],true);
  assert.equal((await choose('other')).status,'network_error');
});

test('Personal network · relay is tried only after direct failure, manual choices and final errors stay final',async t => {
  const tried = [], closed = [];
  let mode, reject;
  const runtime = {
    async bridge(node) {
      mode = node.relayMode;
      tried.push(mode);
      return { close:async () => closed.push(mode) };
    },
    async launch() { const context = new EventEmitter(); context.close=async()=>{}; return context; },
    async probe() {
      if (reject || mode === 'direct') throw new AppError(reject || 'PROXY_CHECK_FAILED','fixture');
      return '203.0.113.9';
    },
  };
  const service = await setup(t,runtime);
  for (const [relayMode, failure, expected, passes] of [
    ['auto',null,['direct','system'],true], ['system',null,['system'],true], ['direct',null,['direct'],false],
    ['auto','PROXY_UNREACHABLE',['direct','system'],false], ['auto','PROTOCOL_UNKNOWN',['direct','system'],false],
    ['auto','COUNTRY_MISMATCH',['direct'],false], ['auto','PROXY_AUTH_FAILED',['direct'],false],
    ['auto','PROXY_SOURCE_RESTRICTED',['direct','system'],false],
    ['direct','PROXY_SOURCE_RESTRICTED',['direct'],false], ['system','PROXY_SOURCE_RESTRICTED',['system'],false],
    ['auto','PROXY_FORBIDDEN',['direct'],false],
    ['auto','PROXY_CERTIFICATE',['direct'],false], ['auto','CANCELLED',['direct'],false],
  ]) {
    tried.length = closed.length = 0;
    reject = failure;
    await service.command('test',{config:{...config,relayMode,protocol:'http',dnsMode:'proxy'}});
    await eventually(() => service.snapshot().status !== 'testing');
    const snap = service.snapshot();
    assert.deepEqual(tried,expected);
    assert.deepEqual(closed,expected);
    assert.equal(snap.status,passes ? 'network_ok':'network_error');
    if (passes) assert.equal(snap.route.relayMode,'system');
    else await assert.rejects(service.command('login',{token:'fixture'}),{code:'PROXY_REQUIRED'});
    assert.doesNotMatch(JSON.stringify(snap),/sample-pass|username|password/);
  }
});

test('Personal network · missing system proxy explains both attempts and a retry reads fresh settings', async t => {
  let direct = 'PROXY_UNREACHABLE', enabled = false;
  const attempts = [];
  const service = await setup(t,{
    async bridge(node) {
      attempts.push(node.relayMode);
      if (node.relayMode === 'direct') throw new AppError(direct, 'fixture with private raw data');
      if (!enabled) throw new AppError('SYSTEM_PROXY_UNAVAILABLE','fixture with private raw data');
      return {close:async()=>{}};
    },
    async launch() { const context = new EventEmitter(); context.close=async()=>{}; return context; },
    async probe() { return '203.0.113.9'; },
  });
  for (const code of ['PROXY_UNREACHABLE','PROTOCOL_UNKNOWN','PROXY_CHECK_FAILED','PROXY_CONNECTION_CLOSED','PROXY_SOURCE_RESTRICTED']) {
    direct = code;
    await service.command('test',{config});
    await eventually(()=>service.snapshot().status !== 'testing');
    const {status, error} = service.snapshot();
    assert.equal(status,'network_error');
    assert.equal(error.code,code);
    assert.match(error.message,/直连.*未找到可用的系统代理.*Clash/);
    assert.doesNotMatch(error.message,/sample|private|fixture/);
    assert.deepEqual(attempts.splice(0),['direct','system']);
  }
  enabled = true;
  await service.command('test',{config});
  await eventually(()=>service.snapshot().status !== 'testing');
  assert.equal(service.snapshot().status,'network_ok');
  assert.equal(service.snapshot().route.relayMode,'system');
  assert.deepEqual(attempts,['direct','system']);
});

test('Personal network · a node can answer while HTTPS fails and WPAD is unavailable, then recover without another paste', async t => {
  const attempts = [];
  let proxyOn = false, pacRequests = 0, closed = 0;
  const relay = () => systemProxyRelay({
    platform:'darwin',
    run:async()=>({stdout:(proxyOn ? 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 8901\n' : '') +
      'ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : http://wpad/wpad.dat?key=private-fixture\n'}),
    fetchImpl:async()=>{
      pacRequests++;
      throw new TypeError('fetch failed',{cause:Object.assign(new Error('private-fixture'),{code:'ENOTFOUND'})});
    },
  });
  const runtime = new PersonalRuntime();
  runtime.bridge = async node => {
    attempts.push(node.relayMode);
    if (node.relayMode === 'system') assert.equal(await relay(),'http://127.0.0.1:8901');
    return {system:node.relayMode === 'system',close:async()=>{closed++;}};
  };
  runtime.launch = async (_dir, bridge) => {
    const context = new EventEmitter();
    const page = {async close(){},async goto(url) {
      if (!bridge.system) throw Error('page.goto: net::ERR_CONNECTION_CLOSED at private-fixture');
      return response(url);
    }};
    return Object.assign(context,{pages:()=>[page],newPage:async()=>page,close:async()=>{}});
  };
  const service = await setup(t,runtime);
  const pasted = await service.command('parse',{raw:'192.0.2.11:9010:sample:sample-pass'});
  await service.command('test',{config:pasted});
  await eventually(()=>service.snapshot().status !== 'testing');
  const first = service.snapshot();
  assert.equal(first.status,'network_error');
  assert.equal(first.error.code,'PROXY_CONNECTION_CLOSED');
  assert.match(first.error.message,/直连.*断开.*系统代理.*Clash/);
  assert.doesNotMatch(JSON.stringify(first),/wpad|private-fixture|sample|ERR_CONNECTION/);
  assert.equal(service.store.node,null);
  await assert.rejects(service.command('login',{token:'fixture'}),{code:'PROXY_REQUIRED'});
  proxyOn = true;
  await service.command('test',{config:pasted});
  await eventually(()=>service.snapshot().status !== 'testing');
  assert.equal(service.snapshot().status,'network_ok');
  assert.equal(service.snapshot().route.relayMode,'system');
  assert.deepEqual(attempts,['direct','system','direct','system']);
  assert.equal(pacRequests,1);
  assert.equal(closed,3);
  assert.deepEqual(await fs.readdir(service.store.sessions),[]);
});

test('Personal network · an available direct path never reads the system proxy', async t => {
  const attempts = [];
  const service = await setup(t,{
    async bridge(node) {
      attempts.push(node.relayMode);
      return {close:async()=>{}};
    },
    async launch() { const context = new EventEmitter(); context.close=async()=>{}; return context; },
    async probe() { return '203.0.113.9'; },
  });
  await service.command('test',{config:{...config,protocol:'socks5',dnsMode:'proxy'}});
  await eventually(()=>service.snapshot().status !== 'testing');
  assert.equal(service.snapshot().status,'network_ok');
  assert.deepEqual(attempts,['direct']);
  assert.equal(service.snapshot().route.relayMode,'direct');
});

test('Personal network · cancelling automatic relay discovery returns to idle and discards the attempt', async t => {
  const attempts = [];
  const service = await setup(t,{
    async bridge(node,{signal}) {
      attempts.push(node.relayMode);
      if (node.relayMode === 'direct') throw new AppError('PROXY_SOURCE_RESTRICTED','fixture');
      await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
      throw new AppError('SYSTEM_PROXY_UNAVAILABLE','fixture');
    },
  });
  await service.command('test',{config});
  await eventually(()=>attempts.includes('system'));
  assert.match(service.snapshot().message,/自动尝试系统代理/);
  await service.command('resetNetwork');
  assert.equal(service.snapshot().status,'idle');
  assert.equal(service.snapshot().tested,false);
  assert.deepEqual(attempts,['direct','system']);
  assert.equal(service.store.node,null);
  await assert.rejects(service.command('login',{token:'fixture'}),{code:'PROXY_REQUIRED'});
});

test('Personal network · pasted node with a restricted direct source is re-detected via the system relay and reused for login',
  {skip: process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),timeout:55000},async t => {
    const root = await temporaryDirectory();
    const site = await websiteFixture(root);
    site.state.trace = verified;
    const targetHost = '203.0.113.22';
    const proxy = await socksProxyFixture({...site,targetHost});
    // One logical node, two paths. The direct endpoint rejects discovery
    // before authentication. The local relay can reach the SOCKS5 fixture.
    const discovery = [], destinations = [];
    const direct = createServer(socket => {
      socket.on('error',()=>{});
      socket.once('data',chunk=>{
        discovery.push(chunk);
        if (chunk[0] === 5) return socket.end();
        socket.end('HTTP/1.1 403 Forbidden\nContent-Type: text/plain\n\nerrorMsg: Chinese Mainland IP not accessible');
      });
    });
    const closeDirect = trackSockets(direct);
    const port = await listen(direct);
    const endpoint = '127.0.0.1:'+port;
    const relay = new Server({host:'127.0.0.1',port:0,prepareRequestFunction({request}) {
      destinations.push(request.url);
      if (request.url !== endpoint) throw Error('unexpected relay target');
      request.url = '127.0.0.1:'+proxy.config.port;
      return {};
    }});
    await relay.listen();
    let relayCalls = 0;
    const runtime = new PersonalRuntime({origin:site.origin,headless:true,ignoreHTTPSErrors:true,
      relayResolver:async()=>systemProxyRelay({platform:'darwin',run:async()=>{
        relayCalls++;
        return {stdout:'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : '+relay.port+'\n'};
      }}),
      resolveTarget:async hostname => {
        if (hostname !== 'session.test') throw Error('fixture only');
        return targetHost;
      }});
    const launch = runtime.launch.bind(runtime);
    runtime.launch = async (...args) => {
      const context = await launch(...args);
      await context.route('**/*', r => new URL(r.request().url()).origin === site.origin ? r.continue() : r.abort());
      return context;
    };
    const service = new PersonalService({root:join(root,'worker'),runtime,installed});
    t.after(async () => {
      await service.shutdown(); await relay.close(true); await closeDirect(); await proxy.close(); await site.close();
      await fs.rm(root,{recursive:true,force:true});
    });
    await service.init();
    const pasted = await service.command('parse',{raw:endpoint+':'+proxy.config.username+':'+proxy.config.password});
    await service.command('test',{config:pasted});
    await eventually(()=>service.snapshot().status !== 'testing');
    const snap = service.snapshot();
    assert.equal(snap.status,'network_ok',snap.error?.message);
    assert.equal(pasted.protocol,'auto');
    assert.equal(discovery.length,2);
    assert.doesNotMatch(Buffer.concat(discovery).toString('ascii'),/proxy-authorization/i);
    assert.ok(proxy.stats.authenticated>0);
    assert.deepEqual(snap.route,{protocol:'socks5',relayMode:'system',dnsMode:'local'});
    assert.ok(proxy.stats.targets.includes('session.test:'+site.port));
    assert.ok(proxy.stats.targets.includes(targetHost+':'+site.port));
    assert.equal(relayCalls,1);
    proxy.stats.targets.length = 0;
    await service.command('login',{token:'valid-token'});
    await service.manager.operation.task;
    assert.equal(service.snapshot().status,'authenticated');
    assert.equal(relayCalls,2);
    assert.equal(discovery.length,2);
    assert.deepEqual([...new Set(destinations)],[endpoint]);
    assert.ok(proxy.stats.targets.includes(targetHost+':'+site.port));
    assert.ok(!proxy.stats.targets.includes('session.test:'+site.port));
    await service.command('resetNetwork');
    assert.deepEqual(await fs.readdir(service.store.sessions),[]);
  });
