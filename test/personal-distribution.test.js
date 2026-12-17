import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers.js';
import {
  buildChannel, checkDiskImage, checkPackageFiles, checkSignatureDetails, distributionGate, imageName,
  adHocAssessment, guideForChannel, internalGuide, notarize, releaseConfig, releaseGuide, signatureArgs,
} from '../scripts/personal-distribution.js';

const identity = 'A1'.repeat(20);
const profile = 'QA-profile';
const settings = { SESSION_DEVELOPER_ID: identity, SESSION_NOTARY_PROFILE: profile };

test('Personal internal · internal and preview explicitly select plain ad-hoc signatures', () => {
  assert.equal(buildChannel([]),'local');
  assert.equal(buildChannel(['--test','--internal']),'internal');
  assert.equal(buildChannel(['--release']),'release');
  assert.equal(buildChannel(['--preview']),'preview');
  assert.throws(()=>buildChannel(['--preview','--internal']), /混用/);
  for (const mode of ['--internal','--preview','--test','--unit']) {
    assert.throws(()=>buildChannel(['--release',mode]),/混用/);
  }
  for (const file of ['helper','app']) {
    assert.deepEqual(signatureArgs(null,file,'helper.plist','preview'),
      ['--force','--sign','-','--timestamp=none',file]);
    assert.throws(()=>signatureArgs({identity},file,null,'preview'),/不匹配/);
    assert.deepEqual(signatureArgs(null,file,'helper.plist','internal'),
      ['--force','--sign','-','--timestamp=none',file]);
    assert.throws(()=>signatureArgs({identity},file,null,'internal'),/不匹配/);
    assert.throws(()=>signatureArgs(null,file,null,'release'),/不匹配/);
    assert.ok(signatureArgs({identity},file,null,'release').includes('runtime'));
    assert.ok(signatureArgs(null,file,null,'local').includes('runtime'));
  }
  assert.notEqual(imageName('1.0.0','arm64','internal'),imageName('1.0.0','arm64','release'));
});

test('Personal internal · reject incorrectly signed or hardened internal binaries and mismatched release binaries', () => {
  const internal = 'CodeDirectory v=20400 flags=0x2(adhoc) hashes=3+7\nSignature=adhoc\n';
  const local = internal.replace('0x2(adhoc)','0x10002(adhoc,runtime)');
  const release = 'CodeDirectory v=20500 flags=0x10000(runtime)\nAuthority=Developer ID Application: QA\n';
  assert.deepEqual(checkSignatureDetails(internal,'preview'),{signature:'ad-hoc',hardened:false});
  assert.throws(()=>checkSignatureDetails(local,'preview'));
  assert.throws(()=>checkSignatureDetails(release,'preview'));
  assert.deepEqual(checkSignatureDetails(internal,'internal'),{signature:'ad-hoc',hardened:false});
  assert.equal(checkSignatureDetails(local,'local').hardened,true);
  assert.equal(checkSignatureDetails(release,'release').hardened,true);
  for (const invalid of [local,release,'',internal.replace('0x2','0x10002'),internal.replace('adhoc','adhoc,runtime')]) {
    assert.throws(()=>checkSignatureDetails(invalid,'internal'));
  }
  for (const invalid of [internal,local,release.replace('0x10000(runtime)','0x0(none)')]) {
    assert.throws(()=>checkSignatureDetails(invalid,'release'));
  }
});

test('Personal internal · require a compressed HFS+ image and an explicit internal guide', async () => {
  const info = {Format:'UDZO',partitions:{partitions:[{'partition-hint':'Apple_HFS'}]}};
  checkDiskImage(info);
  assert.throws(()=>checkDiskImage({...info,Format:'UDRW'}),/HFS/);
  assert.throws(()=>checkDiskImage({Format:'UDZO'}),/HFS/);
  const source = await readFile(new URL('../desktop/rust/使用前请读.txt', import.meta.url),'utf8');
  assert.match(guideForChannel(source,'preview'),/公开预览版[\s\S]*普通临时签名，未开启强化运行时，没有 Developer ID 签名，尚未通过 Apple 公证/);
  assert.throws(()=>guideForChannel(releaseGuide(source),'preview'),/预览版/);
  assert.match(internalGuide(source), /内测版[\s\S]*尚未通过 Apple 公证/);
  assert.doesNotMatch(internalGuide(source), /xattr|spctl|quarantine|仍要打开|关闭系统/);
  assert.throws(()=>internalGuide(releaseGuide(source)),/内测版/);
});

test('Personal internal · system assessment errors remain visible and can never certify an internal build', () => {
  const output=[{SyspolicyCheckErrorLevel:'Fatal',SyspolicyCheckShortError:'Internal Xprotect Error',
    SyspolicyCheckErrorFile:'/Users/testuser/private/Example.app'}];
  const refused = adHocAssessment('Example.app', file=>file.endsWith('spctl') ? {status:3} :
    {status:70,stdout:JSON.stringify({output})});
  assert.deepEqual(refused,{distributable:false,gatekeeperExit:3,syspolicyExit:70,
    findings:[{severity:'Fatal',title:'Internal Xprotect Error'}]});
  const clean = adHocAssessment('Example.app',()=>({status:0,stdout:'{"output":[]}'}));
  assert.equal(clean.distributable,false);
  assert.throws(()=>adHocAssessment('Example.app',()=>({status:null})),/未完成/);
});

test('Personal release · an explicit valid Developer ID Application is required before any submission', () => {
  const never = () => assert.fail('must not contact signing services');
  assert.throws(() => releaseConfig({}, never), /证书指纹/);
  assert.throws(() => releaseConfig({ ...settings, SESSION_NOTARY_PROFILE: '--invalid' }, never), /公证配置/);
  for (const kind of ['Developer ID Installer', 'Apple Development', 'Apple Distribution']) {
    assert.throws(() => releaseConfig(settings, () => '  1) '+identity+' "'+kind+': QA"'), /未找到/);
  }
  assert.throws(() => releaseConfig(settings, () => '  1) '+'F'.repeat(40)+' "Developer ID Application: QA"'), /未找到/);
  const config = releaseConfig(settings, () => '  1) '+identity+' "Developer ID Application: QA"');
  assert.deepEqual(config, { identity, profile });
  assert.deepEqual(signatureArgs(null, 'app'), ['--force','--sign','-','--timestamp=none','--options','runtime','app']);
  assert.deepEqual(signatureArgs(config, 'node', 'helper.plist'),
    ['--force','--sign',identity,'--timestamp','--options','runtime','--entitlements','helper.plist','node']);
});

test('Personal release · missing or rejected notarization never staples or accepts a partial result', () => {
  assert.throws(() => notarize(null, 'archive', 'app', () => assert.fail('unexpected upload')), /未指定/);
  for (const status of ['Invalid', 'Rejected', 'In Progress', undefined]) {
    let calls = 0;
    assert.throws(() => notarize({ identity, profile }, 'archive', 'app', () => {
      calls++;
      return JSON.stringify({ status, id: 'mock-request' });
    }), /未接受/);
    assert.equal(calls, 1);
  }
  const seen = [];
  notarize({ identity, profile }, 'archive', 'app', (_, args) => {
    seen.push(args);
    return JSON.stringify({ status: 'Accepted' });
  });
  assert.deepEqual(seen[0].slice(0, 5), ['notarytool','submit','archive','--keychain-profile',profile]);
  assert.deepEqual(seen.slice(1), [['stapler','staple','app'], ['stapler','validate','app']]);
});

test('Personal release · the disk image and ejected application must pass every distribution check', () => {
  const calls = [];
  distributionGate('Installed.app', 'Trial.dmg', (file, args) => calls.push([file,args]));
  for (const file of ['Installed.app','Trial.dmg']) {
    assert.ok(calls.some(([cmd,args]) => cmd.endsWith('/spctl') && args.at(-1) === file));
    assert.ok(calls.some(([,args]) => args[0] === 'stapler' && args.at(-1) === file));
  }
  assert.ok(calls.some(([,args]) => args.at(-1) === 'Installed.app/Contents/Helpers/node'));
  for (let reject = 0; reject < calls.length; reject++) {
    let index = 0;
    assert.throws(() => distributionGate('app','image', () => {
      if (index++ === reject) throw new Error('gate rejected');
    }), /gate rejected/);
    assert.equal(index, reject + 1);
  }
});

test('Personal release · unexpected private files and external symlinks block packaging', async t => {
  const dir = await temporaryDirectory();
  t.after(() => rm(dir, { recursive:true, force:true }));
  const bundle = join(dir, 'Contents');
  await mkdir(join(bundle, 'Resources'), { recursive:true });
  await writeFile(join(bundle, 'Resources', 'entry.js'), 'sample');
  await symlink('Resources/entry.js', join(bundle, 'alias'));
  await checkPackageFiles(bundle);
  await mkdir(join(dir,'other'));
  await symlink(join(dir, 'other'), join(bundle, 'external'));
  await assert.rejects(checkPackageFiles(bundle), /链接/);
  const nested = join(bundle, 'Resources');
  await writeFile(join(nested, '.env.local'), 'mock');
  await assert.rejects(checkPackageFiles(nested), /个人数据/);
});

test('Personal release · a local trial never claims to be notarized', async () => {
  const source = await readFile(new URL('../desktop/rust/使用前请读.txt', import.meta.url), 'utf8');
  assert.match(source, /尚未通过 Apple 公证/);
  assert.doesNotMatch(releaseGuide(source), /试用版|临时签名/);
  assert.throws(() => releaseGuide('unrecognized guide'), /安装说明/);
});

test('Personal packaging · remaps compiler paths without splitting spaces and refuses a leaking binary', async () => {
  const { bundleEnvironment } = await import('../scripts/desktop-config.js');
  const { checkBuildPaths } = await import('../scripts/personal-distribution.js');
  const path = '/build space/local cargo';
  const flags = { RUSTFLAGS: '-C opt-level=1', CARGO_HOME:path };
  const encoded = bundleEnvironment(flags).CARGO_ENCODED_RUSTFLAGS.split('\x1f');
  assert.deepEqual(encoded.slice(0,2), ['-C','opt-level=1']);
  assert.ok(encoded.includes('--remap-path-prefix='+path+'=/build/cargo'));
  assert.equal(flags.CARGO_ENCODED_RUSTFLAGS, undefined);
  const custom = bundleEnvironment({...flags, CARGO_ENCODED_RUSTFLAGS:'-C\x1flink-arg=a b'});
  assert.deepEqual(custom.CARGO_ENCODED_RUSTFLAGS.split('\x1f').slice(0,2),['-C','link-arg=a b']);
  assert.throws(() => checkBuildPaths(Buffer.from('panic at '+path+'/registry'), [path]), /构建路径/);
  checkBuildPaths(Buffer.from('/build/cargo/registry'), ['/',undefined,path]);
});

test('Personal packaging · bundled Rust notices identify sources and contain no private paths', async t => {
  const { rustNotices } = await import('../scripts/rust-notices.js');
  const dir = await temporaryDirectory();
  t.after(() => rm(dir, { recursive:true, force:true }));
  const pkg = { name:'local-fixture', version:'1.2.3', license:'MIT',
    manifest_path:join(dir,'Cargo.toml'), source:'registry+https://github.com/rust-lang/crates.io-index' };
  await assert.rejects(rustNotices([pkg]), /许可文件/);
  await writeFile(join(dir,'LICENSE-MIT'), 'Fixture license');
  await writeFile(join(dir,'NOTICE'), 'Original attribution');
  await writeFile(join(dir,'.env'), 'must be excluded');
  const result = await rustNotices([{ source:null },pkg,{...pkg,version:'2.0.1'}]);
  assert.ok(result.includes('https://crates.io/api/v1/crates/local-fixture/1.2.3/download'));
  assert.ok(result.includes('local-fixture 2.0.1 | MIT'));
  assert.ok(result.includes('Original attribution'));
  assert.equal(result.split('Fixture license').length, 2);
  assert.ok(!result.includes(dir));
  assert.ok(!result.includes('must be excluded'));
  await assert.rejects(rustNotices([{ ...pkg, source:'git+https://example.test' }]), /来源/);
});

test('Personal packaging · versioned downloads use verified bytes, separate channels and never overwrite existing files', async t => {
  const { createHash } = await import('node:crypto');
  const { version } = await import('../scripts/desktop-config.js');
  const { prepareAssets } = await import('../scripts/prepare-assets.js');
  const dir = await temporaryDirectory();
  t.after(() => rm(dir, { recursive:true, force:true }));
  const preview = join(dir,'preview-'+version+'-arm64');
  await mkdir(preview);
  const name = imageName(version,'arm64','preview');
  const file = join(preview,name);
  const digest = createHash('sha256').update('fixture').digest('hex');
  await writeFile(file,'fixture');
  await assert.rejects(prepareAssets(dir,'preview.1','arm64'), {code:'ENOENT'});
  await writeFile(file+'.sha256',digest+'  '+name+'\n');
  await assert.rejects(prepareAssets(dir,'preview.1','arm64'),{code:'ENOENT'});
  const signature = {signature:'ad-hoc',hardened:false};
  const report = {image:name,version,channel:'preview',arch:'arm64',nativeStartup:true,sha256:digest,
    signatures:{app:signature,helper:signature},assessment:{gatekeeperExit:3}};
  await writeFile(file+'.assessment.json',JSON.stringify({...report,channel:'internal'}));
  await assert.rejects(prepareAssets(dir,'preview.1','arm64'), /验收记录/);
  await assert.rejects(prepareAssets(dir,'preview','arm64'), /验收记录/);
  await writeFile(file+'.assessment.json',JSON.stringify(report));
  await assert.rejects(prepareAssets(dir,'stable','arm64'),{code:'ENOENT'});
  await assert.rejects(prepareAssets(dir,'../preview.1','arm64'), /预览编号/);
  await assert.rejects(prepareAssets(dir,'preview.1','x64'), /Apple/);
  const asset = await prepareAssets(dir,'preview.1','arm64');
  assert.equal(asset.tag, 'v'+version+'-preview.1');
  const staged = join(asset.folder,asset.name);
  assert.equal(await readFile(staged+'.sha256','utf8'),digest+'  '+asset.name+'\n');
  const first = await prepareAssets(dir,'preview','arm64');
  assert.equal(first.tag,'v'+version);
  assert.equal(first.name,'Session-'+version+'-macOS-arm64.dmg');
  assert.equal(await readFile(join(first.folder,first.name+'.sha256'),'utf8'),digest+'  '+first.name+'\n');
  await writeFile(file,'changed');
  await assert.rejects(prepareAssets(dir,'preview','arm64'),{code:'EEXIST'});
  await assert.rejects(prepareAssets(dir,'preview.1','arm64'),{code:'EEXIST'});
  await assert.rejects(prepareAssets(dir,'preview.2','arm64'), /摘要不符/);
  assert.equal(await readFile(staged,'utf8'),'fixture');
  const stable = join(dir,'release-'+version+'-arm64');
  await mkdir(stable);
  const official = imageName(version,'arm64','release');
  await writeFile(join(stable,official),'fixture');
  await writeFile(join(stable,official+'.sha256'),digest+'  '+official+'\n');
  await assert.rejects(prepareAssets(dir,'stable','arm64'),{code:'EEXIST'});
  await rm(first.folder,{recursive:true});
  assert.equal((await prepareAssets(dir,'stable','arm64')).tag,'v'+version);
});
