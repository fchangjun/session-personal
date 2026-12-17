// Stage already verified artifacts under download-safe names. No network
// calls, release publication, signatures or replacements are performed here.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { root, version } from './desktop-config.js';
import { imageName } from './personal-distribution.js';

export async function prepareAssets(output, channel, arch) {
  const stable = channel === 'stable';
  const numbered = /^preview\.[1-9]\d*$/.test(channel ?? '');
  if (!stable && channel !== 'preview' && !numbered) {
    throw new Error('请选择 preview、preview.1 等预览编号或 stable 正式版。');
  }
  if (arch !== 'arm64') throw new Error('目前仅提供 Apple 芯片安装包。');
  // GitHub can label a plain version tag as a pre-release. The selected
  // channel still determines which signed build and checks are required.
  const tag = 'v' + version + (numbered ? '-' + channel : '');
  const profile = stable ? 'release' : 'preview';
  const input = join(output, profile + '-' + version + '-' + arch);
  const original = imageName(version, arch, profile);
  const source = join(input, original);
  const before = await readFile(source + '.sha256', 'utf8');
  if (!stable) {
    const report = JSON.parse(await readFile(source+'.assessment.json','utf8'));
    const plainSignature = signature => signature?.signature === 'ad-hoc' && signature.hardened === false;
    if (report.channel !== profile || report.arch !== arch || report.version !== version ||
        report.image !== original || !report.nativeStartup || !Number.isInteger(report.assessment?.gatekeeperExit) ||
        !plainSignature(report.signatures?.app) || !plainSignature(report.signatures?.helper) ||
        before !== report.sha256 + '  ' + original + '\n') {
      throw new Error('预览版签名、验收记录或摘要不符。');
    }
  }
  const folder = join(output, tag);
  const name = 'Session-' + tag.slice(1) + '-macOS-' + arch + '.dmg';
  await mkdir(folder);
  try {
    const image = join(folder, name);
    await copyFile(source, image);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(image)) hash.update(chunk);
    const digest = hash.digest('hex');
    if (before !== digest + '  ' + original + '\n') throw new Error('安装包与验收摘要不符。');
    await writeFile(image + '.sha256', digest + '  ' + name + '\n', { flag:'wx' });
    return { tag, name, digest, folder };
  } catch (error) {
    await rm(folder, { recursive:true, force:true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await prepareAssets(join(root,'outputs'),process.argv[2],process.arch);
  console.log(result.folder);
  console.log(result.digest + '  ' + result.name);
}
