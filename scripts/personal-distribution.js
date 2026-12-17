import { execFileSync, spawnSync } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

export function checkBuildPaths(binary, paths) {
  for (const directory of paths) {
    if (directory && directory !== sep && binary.includes(directory + sep)) {
      throw new Error('主程序含有本机构建路径，请检查 Rust 路径映射。');
    }
  }
}

function execute(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: file === '/usr/bin/xcrun' ? 1860000 : 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Local builds never use a signing identity, talk to Apple, or select an
// account automatically. The release command requires an exact identity hash.
export function releaseConfig(env, run = execute) {
  const identity = env.SESSION_DEVELOPER_ID?.trim().toUpperCase();
  const profile = env.SESSION_NOTARY_PROFILE?.trim();
  if (!/^[A-F0-9]{40}$/.test(identity || '') || !profile || /^-|[\r\n\0]/.test(profile)) {
    throw new Error('正式发布需指定本机 Developer ID Application 证书指纹和公证配置名称。未上传任何文件。');
  }
  const identities = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
  const valid = identities.split('\n').some(line =>
    line.match(/^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"Developer ID Application: /)?.[1]?.toUpperCase() === identity);
  if (!valid) throw new Error('未找到指定且有效的 Developer ID Application 签名身份。未上传任何文件。');
  return { identity, profile };
}

export function buildChannel(args) {
  const selected = ['internal','preview','release'].filter(key => args.includes('--'+key));
  if (selected.length > 1 || (selected[0] === 'release' && (args.includes('--test') || args.includes('--unit')))) {
    throw new Error('发布渠道与测试参数不能混用。');
  }
  return selected[0] ?? 'local';
}

export function plainAdHoc(channel) {
  return channel === 'internal' || channel === 'preview';
}

export function imageName(version, arch, channel) {
  const label = channel === 'internal' ? '-内测' : channel === 'preview' ? '-预览' : '';
  return `Session-个人订阅-${version}-macOS-${arch}${label}.dmg`;
}

export function signatureArgs(config, file, entitlements, channel = config ? 'release' : 'local') {
  if (!['release','local','internal','preview'].includes(channel) || (channel === 'release') !== Boolean(config?.identity)) {
    throw new Error('构建渠道与签名身份不匹配。');
  }
  // Both plain ad-hoc profiles are explicit. Keep the default local and
  // Developer ID builds hardened, and never change system security settings.
  if (plainAdHoc(channel)) return ['--force','--sign','-','--timestamp=none',file];
  return ['--force', '--sign', config?.identity ?? '-', config ? '--timestamp' : '--timestamp=none',
    '--options', 'runtime', ...(entitlements ? ['--entitlements', entitlements] : []), file];
}

export function checkSignatureDetails(details, channel) {
  const signature = /^Signature=adhoc\s*$/m.test(details);
  const flags = /\bflags=0x([0-9a-f]+)\(([^)]*)\)/i.exec(details);
  if (!flags) throw new Error('无法读取代码签名标记。');
  const hardened = Boolean(parseInt(flags[1],16) & 0x10000) || /\bruntime\b/i.test(flags[2]);
  if (channel === 'release') {
    if (signature || !/^Authority=Developer ID Application: /m.test(details)) throw new Error('缺少 Developer ID Application 签名。');
  } else if (!signature || !/\badhoc\b/.test(flags[2])) throw new Error('缺少预期的临时签名。');
  if (hardened !== !plainAdHoc(channel)) throw new Error('强化运行时配置与当前构建渠道不符。');
  return { signature: signature ? 'ad-hoc' : 'Developer ID Application', hardened };
}

export function verifyBundleSignatures(app, channel) {
  const summary = {};
  for (const [key, path] of [['helper',join(app,'Contents/Helpers/node')],['app',app]]) {
    execute('/usr/bin/codesign',['--verify','--deep','--strict',path]);
    const info = spawnSync('/usr/bin/codesign',['--display','--verbose=4',path],{encoding:'utf8',timeout:30000});
    if (info.status !== 0) throw new Error('读取应用签名失败。');
    summary[key] = checkSignatureDetails(info.stderr,channel);
  }
  return summary;
}

export function checkDiskImage(info) {
  const partitions = info.partitions?.partitions ?? [];
  if (info.Format !== 'UDZO' || !partitions.some(p=>p['partition-hint'] === 'Apple_HFS')) {
    throw new Error('安装镜像应使用压缩只读格式和 HFS+ 分区。');
  }
}

export function verifyDiskImage(image) {
  execute('/usr/bin/hdiutil',['verify','-quiet',image]);
  const plist = execute('/usr/bin/hdiutil',['imageinfo','-plist',image]);
  checkDiskImage(JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-','-'],{input:plist,encoding:'utf8'})));
}

export function guideForChannel(text, channel) {
  if (channel === 'release') return releaseGuide(text);
  if (channel === 'internal') return internalGuide(text);
  if (channel === 'local') return text;
  if (channel !== 'preview' || !text.includes(' · Mac 试用版') || !text.includes('尚未通过 Apple 公证')) {
    throw new Error('请先检查预览版安装说明中的签名提示。');
  }
  return text.replace(' · Mac 试用版', ' · Mac 公开预览版')
    .replace('此版本仅有本机临时签名', '此版本使用普通临时签名，未开启强化运行时，没有 Developer ID 签名');
}

export function internalGuide(text) {
  if (!text.includes(' · Mac 试用版') || !text.includes('尚未通过 Apple 公证')) {
    throw new Error('内测版必须标明签名和公证状态。');
  }
  return text.replace(' · Mac 试用版',' · Mac 内测版')
    .replace('适用环境', '仅用于受控测试。请使用测试账号和模拟账单，不要输入真实支付资料。\n' +
      '遇到系统安全警告或无法验证来源时，请停止安装，将提示文字反馈给维护人。\n\n适用环境');
}

// A valid local signature only establishes file integrity. Record the actual
// macOS assessment next to the ad-hoc artifact. Never turn an error into a
// distribution approval or include user-specific filesystem paths in it.
export function adHocAssessment(app, inspect = spawnSync) {
  const options = {encoding:'utf8',timeout:180000};
  const policy = inspect('/usr/bin/syspolicy_check',['distribution',app,'--json'],options);
  const gate = inspect('/usr/sbin/spctl',['--assess','--type','execute',app],options);
  if (!Number.isInteger(policy.status) || !Number.isInteger(gate.status)) {
    throw new Error('macOS 检查未完成，请重新验收。');
  }
  const findings = JSON.parse(policy.stdout).output.map(entry=>({
    severity:entry.SyspolicyCheckErrorLevel, title:entry.SyspolicyCheckShortError,
  }));
  return {distributable:false,gatekeeperExit:gate.status,syspolicyExit:policy.status,findings};
}

export function releaseGuide(text) {
  const heading = ' · Mac 试用版';
  const notice = '此版本仅有本机临时签名，尚未通过 Apple 公证。其他 Mac 可能阻止首次启动。';
  if (!text.includes(heading) || !text.includes(notice)) throw new Error('请先检查安装说明中的签名提示。');
  return text.replace(heading, ' · Mac 版').replace(notice, '本版本已经 Developer ID 签名并完成 Apple 公证。请从发布者指定的渠道获取。');
}

export async function checkPackageFiles(contents) {
  const prefix = (await realpath(contents)) + sep;
  for (const item of await readdir(contents, { recursive: true, withFileTypes: true })) {
    if (/^(?:\.env(?:\..*)?|\.git|\.npmrc|\.DS_Store|Cookies|Login Data|Default|Local State|storageState\.json|cards\.json|Session-关联记录.*\.json|novproxy(?:-resources|-extraction)?\.json|.+\.(?:log|key|pem|p12|pfx|sqlite|sqlite3|db))$/i.test(item.name)) {
      throw new Error('安装包包含不应分发的配置、密钥或个人数据文件。');
    }
    if (item.isSymbolicLink() && !(await realpath(join(item.parentPath, item.name))).startsWith(prefix)) {
      throw new Error('安装包包含指向应用之外的链接。');
    }
  }
}

export function notarize(config, upload, target, run = execute) {
  if (!config?.identity || !config.profile) throw new Error('未指定公证配置。');
  const result = JSON.parse(run('/usr/bin/xcrun', ['notarytool', 'submit', upload,
    '--keychain-profile', config.profile, '--wait', '--timeout', '30m', '--output-format', 'json']));
  if (result.status !== 'Accepted') throw new Error('Apple 未接受本次公证，已停止分发。提交编号 ' + (result.id || '未知'));
  run('/usr/bin/xcrun', ['stapler', 'staple', target]);
  run('/usr/bin/xcrun', ['stapler', 'validate', target]);
}

export function distributionGate(app, image, run = execute) {
  // Check the copy a user actually receives after the disk image is ejected.
  // Code integrity alone also succeeds for a local ad-hoc signature.
  const node = join(app, 'Contents/Helpers/node');
  for (const file of [node, app]) {
    run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', file]);
  }
  run('/usr/bin/xcrun', ['stapler', 'validate', app]);
  run('/usr/bin/syspolicy_check', ['distribution', app]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
  run('/usr/bin/codesign', ['--verify', '--strict', image]);
  run('/usr/bin/xcrun', ['stapler', 'validate', image]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', image]);
}
