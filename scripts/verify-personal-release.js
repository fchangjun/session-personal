// Validate an installed copy, without opening the user's saved profiles or
// changing /Applications. All account, network and checkout fixtures are local.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buildNumber, bundle, root, version } from './desktop-config.js';
import {
  buildChannel, checkBuildPaths, checkPackageFiles, distributionGate, imageName, internalAssessment, internalGuide,
  releaseGuide, verifyBundleSignatures, verifyDiskImage,
} from './personal-distribution.js';

if (process.platform !== 'darwin') throw new Error('镜像验收需要 macOS。');
const args = process.argv.slice(2);
const channel = buildChannel(args);
const release = channel === 'release';
const internal = channel === 'internal';
const filename = imageName(version,process.arch,channel);
const suppliedImage = args.find(arg=>!arg.startsWith('--'));
const output = join(root,'outputs',channel === 'local' ? '' : `${channel}-${version}-${process.arch}`);
const image = suppliedImage || join(output,filename);
assert.equal(basename(image),filename);
const run = (file,args,options = {}) => execFileSync(file,args,{encoding:'utf8',timeout:90000,...options});
const stage = await mkdtemp(join(tmpdir(),'session-qa-'));
const mount = join(stage,'mounted');
const app = join(stage,'Applications',bundle);
const contents = join(app,'Contents');
const launcher = join(contents,'Resources/launcher');
const node = join(contents,'Helpers/node');
const home = join(stage,'home');
const env = {HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:tmpdir(),LANG:'zh_CN.UTF-8'};
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
let mounted = false;
try {
  const original = await digest(image);
  const checksum = original+'  '+basename(image)+'\n';
  const previous = await readFile(image+'.sha256','utf8').catch(error=>{
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous !== undefined) assert.equal(previous,checksum,'镜像与现有 SHA-256 不一致，请停止安装。');
  verifyDiskImage(image);
  await mkdir(mount);
  run('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,image]);
  mounted = true;
  assert.equal(await readlink(join(mount,'Applications')),'/Applications');
  const guide = await readFile(join(root,'desktop/rust/使用前请读.txt'),'utf8');
  const expectedGuide = release ? releaseGuide(guide) : internal ? internalGuide(guide) : guide;
  assert.equal(await readFile(join(mount,'使用前请读.txt'),'utf8'),expectedGuide);
  await mkdir(join(stage,'Applications'));
  run('/usr/bin/ditto',[join(mount,bundle),app]);
  run('/usr/bin/hdiutil',['detach',mount]);
  mounted = false;
  const signatures = verifyBundleSignatures(app,channel);
  await checkPackageFiles(contents);
  if (release || process.argv.includes('--require-signature')) distributionGate(app,image);
  const assessment = internal ? internalAssessment(app) : null;
  if (internal) console.log('内测版 macOS 分发检查结果',assessment);
  const info = JSON.parse(run('/usr/bin/plutil',['-convert','json','-o','-',join(contents,'Info.plist')]));
  assert.equal(info.CFBundleIdentifier,'local.session.personal');
  assert.equal(info.CFBundleShortVersionString,version);
  assert.equal(info.CFBundleVersion,buildNumber);
  assert.equal(info.LSMinimumSystemVersion,'14.0');
  const native = join(contents,'MacOS',info.CFBundleExecutable);
  for (const item of [node,native]) {
    run('/usr/bin/lipo',[item,'-verify_arch',process.arch === 'x64' ? 'x86_64' : process.arch]);
  }
  const binary = await readFile(native);
  checkBuildPaths(binary, [root, homedir(), process.env.CARGO_HOME, process.env.CARGO_TARGET_DIR]);
  assert.ok(binary.includes('https://www.novproxy.com/'),'安装副本缺少 NovProxy 官网链接');
  assert.ok(binary.includes('https://github.com/fchangjun/session-personal/releases'),'安装副本缺少版本页面链接');
  for (const asset of ['desktop/rust/ui/index.html','desktop/rust/ui/style.css','desktop/rust/ui/model.js',
    'desktop/rust/ui/app.js','public/card-parser.js','public/session-input.js',
    'public/us-billing-regions.json']) {
    assert.ok(binary.includes(await readFile(join(root,asset))), '界面资源与当前版本不一致 '+asset);
  }
  assert.ok(!binary.includes(await readFile(join(root,'desktop/rust/smoke.js'))),'安装包中含有测试程序');
  for (const name of ['package.json','package-lock.json']) {
    assert.deepEqual(await readFile(join(launcher,name)),await readFile(join(root,name)),name);
  }
  for (const file of ['LICENSE','THIRD_PARTY_NOTICES.md']) {
    assert.deepEqual(await readFile(join(contents,'Resources',file)),await readFile(join(root,file)),file);
  }
  const notices = await readFile(join(contents,'Resources/Rust-Notices.txt'),'utf8');
  for (const dep of ['tao','wry','option-ext']) assert.ok(notices.includes('/crates/'+dep+'/'));
  assert.ok((await readFile(join(contents,'Resources/Node-LICENSE.txt'),'utf8')).includes('Node.js'));
  for (const folder of ['src','public']) {
    for (const name of await readdir(join(launcher,folder))) {
      assert.deepEqual(await readFile(join(launcher,folder,name)),await readFile(join(root,folder,name)),name);
    }
  }
  await mkdir(home);
  // Start the actual signed host only after ejecting the image. The single
  // boot check never opens the user's vault or accepts another operation.
  assert.ok(binary.includes('SESSION_INSTALL_OK'),'主程序缺少安装自检功能。');
  const startup = run(native,['--check-install'],{cwd:home,env,timeout:45000,killSignal:'SIGKILL'});
  assert.ok(startup.split(/\r?\n/).includes('SESSION_INSTALL_OK'),'实际主程序启动自检失败。');
  console.log('已确认安装副本中的 Rust、WebKit 和内置服务可共同启动，并检测到本机 Chrome。');
  const requests = [
    {op:'boot'},
    {op:'parse',data:{raw:'192.0.2.8:8010:sample:sample-only'}},
    {op:'test',data:{config:{host:'192.0.2.8',port:0}}},
    {op:'login',data:{token:'synthetic-value-for-negative-test'}},
    {op:'fill',data:{plan:'plus',manual:true}},
    {op:'submitPayment'},
    {op:'resetNetwork'},
    {op:'poll'},
  ];
  const frames = run(node,['src/personal-worker.js'],{env,cwd:launcher,timeout:20000,
    input:requests.map(request=>JSON.stringify(request)).join('\n')+'\n'}).trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(frames.length,requests.length);
  assert.equal(frames[0].result?.installed,true,'验收机器需要安装 Google Chrome');
  assert.equal(frames[1].result?.protocol,'auto');
  assert.deepEqual(frames.slice(2,6).map(frame=>frame.error?.code),
    ['INVALID_PROXY','PROXY_REQUIRED','NOT_VERIFIED','UNKNOWN_ACTION']);
  assert.doesNotMatch(JSON.stringify(frames.slice(2)),/sample-only|synthetic-value-for-negative-test/);
  assert.equal(frames[6].result?.status,'idle');
  assert.equal(frames[7].result?.tested,false);
  console.log('已确认实际服务拒绝无效节点、未验证的登录和预填请求，未开放支付提交指令。');
  console.log('已从只读镜像拷出并弹出镜像，版本、架构、本地签名完整性和独立启动检查通过。');

  // The test files live outside the signed application. Their relative
  // imports resolve to the installed modules and their bundled dependencies.
  await mkdir(join(stage,'test'));
  await mkdir(join(stage,'src'));
  await copyFile(join(launcher,'package.json'),join(stage,'package.json'));
  for (const file of await readdir(join(launcher,'src'))) {
    await symlink(join(launcher,'src',file),join(stage,'src',file));
  }
  await symlink(join(launcher,'node_modules'),join(stage,'node_modules'));
  for (const dir of ['desktop','public']) await symlink(join(root,dir),join(stage,dir));
  const tests = ['personal-network.test.js','personal-account.test.js','personal-service.test.js','checkout.test.js'];
  for (const file of ['helpers.js',...tests]) await copyFile(join(root,'test',file),join(stage,'test',file));
  run(node,['--test','--test-concurrency=1',
    ...tests.map(file => join('test',file))],{
    cwd:stage,env:{...env,CHECKOUT_TEST_CHROME:'1'},timeout:360000,stdio:'inherit',
  });
  run('/usr/bin/codesign',['--verify','--deep','--strict',app]);
  assert.equal(await digest(image),original,'安装镜像在验收期间发生了变化，请重新验证。');
  if (previous === undefined) await writeFile(image+'.sha256',checksum,{flag:'wx'});
  if (internal) {
    const report = {channel,version,arch:process.arch,image:filename,sha256:original,
      signatures,format:'UDZO',filesystem:'HFS+',nativeStartup:true,assessment};
    await writeFile(image+'.assessment.json',JSON.stringify(report,null,2)+'\n');
    console.log('内测版签名和安装副本已核对。未获 Apple 公证，请单独查看分发检查记录。');
  } else console.log(release ? '安装副本及正式分发检查通过，已核对 SHA-256。' :
    '安装副本验收通过，已核对 SHA-256。正式分发还需 Developer ID 和 Apple 公证。');
} finally {
  if (mounted) run('/usr/bin/hdiutil',['detach',mount]);
  await rm(stage,{recursive:true,force:true});
}
