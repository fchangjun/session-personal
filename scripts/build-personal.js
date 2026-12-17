import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { buildNumber, bundle, bundleEnvironment, cargoEnvironment, crate, root, title, version } from './desktop-config.js';
import { bundleRustNotices } from './rust-notices.js';
import { homedir, tmpdir } from 'node:os';
import {
  buildChannel, checkBuildPaths, checkPackageFiles, imageName, internalGuide, notarize, releaseConfig, releaseGuide,
  signatureArgs, verifyBundleSignatures, verifyDiskImage,
} from './personal-distribution.js';

if (process.platform !== 'darwin') throw new Error('请在 macOS 上构建个人订阅应用。');
process.chdir(root);
const test = process.argv.includes('--test');
const unit = process.argv.includes('--unit');
const channel = buildChannel(process.argv.slice(2));
const release = channel === 'release';
const internal = channel === 'internal';
const config = release ? releaseConfig(process.env) : null;
const dist = release || internal || process.argv.includes('--dmg');
const run = (file,args,options) => execFileSync(file,args,{stdio:'inherit',...options});
const env = bundleEnvironment(cargoEnvironment());
const output = resolve('outputs');
const arch = process.arch;
const filename = imageName(version,arch,channel);
const published = join(output,channel+'-'+version+'-'+arch);
if ((release || internal) && !test && !unit) {
  if (existsSync(published)) throw new Error('本版本已有发布目录，请先核对版本号，原文件不会被覆盖。');
  if (internal) {
    run('npm',['run','desktop:unit']);
    run('npm',['run','desktop:integration']);
    run(process.execPath,['scripts/build-personal.js','--internal','--test']);
  } else run('npm',['run','desktop:check']);
}
const cargoArgs = [unit ? 'test' : 'build','--locked','--release',...(test ? ['--features','smoke'] : [])];
try { run('cargo',cargoArgs,{cwd:crate,env}); }
catch (error) {
  if (error.code === 'ENOENT') throw new Error('构建需要 Rust 和 Cargo。用户使用编译好的应用时无需安装。');
  throw error;
}
if (unit) process.exit(0);

const identifier = 'local.session.personal' + (test ? '.test' : '');
await mkdir(output,{recursive:true});
// Signing can require a second full copy of the helper. Use the configured
// scratch volume, then prepare a same-filesystem replacement under outputs.
const stage = await mkdtemp(join(tmpdir(),'personal-build-'));
const volume = join(stage,'install');
const app = join(volume,bundle);
const contents = join(app,'Contents');
const resources = join(contents,'Resources');
const launcher = join(resources,'launcher');
const native = join(contents,'MacOS','Session');
const node = join(contents,'Helpers','node');
const plist = join(contents,'Info.plist');
const sign = (file, entitlements) => run('/usr/bin/codesign',signatureArgs(config,file,entitlements,channel));
const verify = file => verifyBundleSignatures(file,channel);

async function build() {
  for (const path of [dirname(native),dirname(node),join(launcher,'public'),join(launcher,'src')]) await mkdir(path,{recursive:true});
  await copyFile(join(crate,'Info.plist'),plist);
  for (const [key,value] of Object.entries({CFBundleIdentifier:identifier,CFBundleName:'Session',CFBundleDisplayName:title,
    CFBundleShortVersionString:version,CFBundleVersion:buildNumber})) {
    run('/usr/bin/plutil',['-replace',key,'-string',value,plist]);
  }
  await copyFile(join(env.CARGO_TARGET_DIR,'release/session-personal'),native);
  checkBuildPaths(await readFile(native), [root, homedir(), env.CARGO_HOME, env.CARGO_TARGET_DIR]);
  await chmod(native,0o755);
  const icons = join(stage,'Session.iconset');
  await mkdir(icons);
  run('swift',['scripts/mac-icon.swift',icons]);
  run('iconutil',['-c','icns','-o',join(resources,'Session.icns'),icons]);
  for (const name of ['package.json','package-lock.json']) await copyFile(join(root,name),join(launcher,name));
  for (const name of ['LICENSE','THIRD_PARTY_NOTICES.md']) await copyFile(join(root,name),join(resources,name));
  for (const module of ['auth','browser-config','browser-runtime','card-profiles','checkout-config','checkout-runtime',
    'errors','personal-account','personal-network','personal-service','personal-transport','proxy-config',
    'session-manager','store','system-environment','system-proxy']) {
    await copyFile('src/'+module+'.js',join(launcher,'src',module+'.js'));
  }
  await copyFile(test ? 'test/personal-smoke.js' : 'src/personal-worker.js',join(launcher,'src/personal-worker.js'));
  for (const file of ['subscription-plans.js','session-input.js','token-hints.js']) await copyFile('public/'+file,join(launcher,'public',file));
  run('npm',['ci','--prefer-offline','--ignore-scripts','--omit=dev','--no-audit','--no-fund'],{cwd:launcher});
  await copyFile(process.execPath,node);
  await chmod(node,0o755);
  const licenses = [process.env.NODE_LICENSE_PATH,resolve(dirname(process.execPath),'../LICENSE'),resolve(dirname(process.execPath),'../share/doc/node/LICENSE')];
  const license = licenses.find(file => file && existsSync(file));
  if (!license) throw new Error('找不到 Node.js 的 LICENSE。请设置 NODE_LICENSE_PATH 指向当前 Node.js 版本的授权文件。');
  await copyFile(license,join(resources,'Node-LICENSE.txt'));
  await bundleRustNotices(resources,env);
  run('chmod',['-R','a+rX,go-w',app]);
  await checkPackageFiles(contents);
  sign(node,join(crate,'node.entitlements.plist'));
  sign(app);
  const signatures = verify(app);
  console.log('已核对主程序和内置服务的签名',signatures);
}

async function smoke() {
  const home = await mkdtemp(join(tmpdir(),'session-personal-test-'));
  const isolated = {HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:home};
  try {
    // Check the release worker and all packaged imports before launching a GUI.
    if (!test) {
      const out = JSON.parse(run(node,['src/personal-worker.js'],{cwd:launcher,env:isolated,
        timeout:16000,encoding:'utf8',input:'{"op":"boot"}\n',stdio:['pipe','pipe','inherit']}));
      if (typeof out?.result?.installed !== 'boolean') throw new Error('个人版服务未启动');
      return;
    }
    const log = run(native,[],{timeout:50000,killSignal:'SIGKILL',env:isolated,encoding:'utf8',stdio:['ignore','pipe','inherit']});
    process.stdout.write(log);
    if (!log.includes('SESSION_SMOKE OK')) throw new Error('桌面端四步测试未通过');
  } finally { await rm(home,{recursive:true,force:true}); }
}

async function publish(outbox) {
  if (release || internal) {
    // Expose a versioned folder only after the installed-copy tests complete.
    const destination = join(outbox,'verified');
    await mkdir(destination);
    const image = join(destination,filename);
    const sourceGuide = await readFile(join(crate,'使用前请读.txt'),'utf8');
    const guide = internal ? internalGuide(sourceGuide) : releaseGuide(sourceGuide);
    if (release) {
      const archive = join(stage,'Session.zip');
      run('/usr/bin/ditto',['-c','-k','--keepParent',app,archive]);
      notarize(config,archive,app);
      verify(app);
    }
    await writeFile(join(volume,'使用前请读.txt'),guide);
    await symlink('/Applications',join(volume,'Applications'));
    run('/usr/bin/hdiutil',['create','-quiet','-volname',title+' '+version+' '+arch,'-srcfolder',volume,'-fs','HFS+','-format','UDZO',image]);
    if (release) {
      run('/usr/bin/codesign',['--force','--sign',config.identity,'--timestamp',image]);
      notarize(config,image,image);
    }
    run(process.execPath,['scripts/verify-personal-release.js','--'+channel,image]);
    await writeFile(join(destination,'使用前请读.txt'),guide);
    await rename(destination,published);
    console.log(internal ? '内测镜像已在本机生成，未提交公证或对外发布。文件位于' :
      '正式版已通过本机分发检查，尚未对外上传。文件位于',published);
    return;
  }
  const target = join(output,bundle);
  const previous = join(outbox,'previous.app');
  const ready = join(outbox,bundle);
  const image = join(outbox,filename);
  if (existsSync(target)) {
    const id = run('plutil',['-extract','CFBundleIdentifier','raw',join(target,'Contents/Info.plist')],{stdio:'pipe',encoding:'utf8'}).trim();
    if (id !== identifier) throw new Error('同名应用不属于本项目，已取消覆盖。');
  }
  if (dist) {
    await copyFile(join(crate,'使用前请读.txt'),join(volume,'使用前请读.txt'));
    await symlink('/Applications',join(volume,'Applications'));
    run('hdiutil',['create','-quiet','-volname',title,'-srcfolder',volume,'-fs','HFS+','-format','UDZO',image]);
    verifyDiskImage(image);
  }
  try { await rename(app,ready); }
  catch (error) {
    if (error.code !== 'EXDEV') throw error;
    run('/usr/bin/ditto',[app,ready]);
    verify(ready);
  }
  if (existsSync(target)) await rename(target,previous);
  try {
    await rename(ready,target);
    if (dist) await rename(image,join(output,filename));
  } catch (error) {
    if (existsSync(target) && !existsSync(ready)) await rename(target,ready);
    if (existsSync(previous)) await rename(previous,target);
    throw error;
  }
  console.log('✓',target);
  if (dist) {
    await rm(join(output,filename+'.sha256'),{force:true});
    console.log('✓',join(output,filename));
  }
}

try {
  await build();
  await smoke();
  if (!test) {
    const outbox = await mkdtemp(join(output,'.session-build-'));
    let complete = false;
    try { await publish(outbox); complete = true; }
    finally {
      // Keep a backup if the filesystem itself prevented restoring it.
      if (!complete && existsSync(join(outbox,'previous.app'))) {
        console.error('原应用保留在',outbox);
      } else await rm(outbox,{recursive:true,force:true});
    }
  }
} finally { await rm(stage,{recursive:true,force:true}); }
