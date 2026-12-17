// Use Cargo's locked, local metadata after compilation. Never embed manifest
// paths, personal Cargo settings, build logs or credentials in the app.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { crate, root } from './desktop-config.js';

const objc2 = 'https://github.com/madsmtm/objc2';
const read = file => readFile(file, 'utf8');
const code = pkg => pkg.name + ' ' + pkg.version;

async function packageNotices(pkg) {
  const dir = dirname(pkg.manifest_path);
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter(file => file.isFile() && /^(?:licen[cs]e|copyright|copying|notice)(?:[._-]|$)/i.test(file.name))
    .map(file => file.name).sort();
  if (files.length) return Promise.all(files.map(file => read(join(dir, file))));
  // These crates locate their license at the workspace root, outside the
  // published crate. Link to the exact revision and use their MIT option.
  if (pkg.repository === objc2 && pkg.license?.split(' OR ').includes('MIT')) {
    const revision = JSON.parse(await read(join(dir, '.cargo_vcs_info.json'))).git.sha1;
    if (!/^[0-9a-f]{40}$/.test(revision)) throw Error('无法核对 objc2 许可来源');
    return [objc2 + '/blob/' + revision + '/LICENSE.md',
      await read(join(root, 'scripts/licenses/objc2-MIT.txt'))];
  }
  throw Error('请核对依赖的许可文件 ' + code(pkg));
}

export async function rustNotices(packages) {
  const sections = new Map();
  const lines = [
    'Rust dependencies including build tools for this macOS target',
    'Sources for the unmodified crates, including MPL-2.0 components, are linked below.',
    'Original third-party licenses apply to these dependencies.', '',
  ];
  for (const pkg of packages.filter(p => p.source).sort((a, b) => code(a).localeCompare(code(b),'en'))) {
    if (pkg.source !== 'registry+https://github.com/rust-lang/crates.io-index') {
      throw Error('请确认非 crates.io 依赖的来源 ' + code(pkg));
    }
    lines.push(code(pkg) + ' | ' + pkg.license,
      'https://crates.io/api/v1/crates/' + pkg.name + '/' + pkg.version + '/download');
    for (const notice of await packageNotices(pkg)) {
      const body = notice.trim();
      if (!body) throw Error('许可文件为空 ' + code(pkg));
      if (!sections.has(body)) sections.set(body, []);
      sections.get(body).push(code(pkg));
    }
  }
  for (const [body, names] of sections) lines.push('', '---', names.join(', '), '', body);
  return lines.join('\n') + '\n';
}

export async function bundleRustNotices(resources, env) {
  const run = (tool, args) => execFileSync(tool, args, {
    cwd: crate, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }).trim();
  const target = run('rustc', ['-vV']).match(/^host: (.+)$/m)?.[1];
  if (!target?.endsWith('-apple-darwin')) throw Error('需要 macOS Rust 工具链');
  const result = run('cargo', ['metadata', '--locked', '--offline', '--format-version=1', '--filter-platform', target]);
  const text = await rustNotices(JSON.parse(result).packages);
  await writeFile(join(resources, 'Rust-Notices.txt'), text);
  const library = join(run('rustc',['--print','sysroot']), 'share/doc/rust/COPYRIGHT-library.html');
  if (existsSync(library)) await copyFile(library, join(resources,'Rust-Standard-Library.html'));
}
