import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const supported = value => {
  const [major, minor] = value.replace(/^v/, '').split('.').map(Number);
  return major > 22 || major === 22 && minor >= 15;
};
let executable = process.execPath;
if (!supported(process.version)) {
  const versions = path.join(process.env.NVM_DIR || path.join(homedir(), '.nvm'), 'versions', 'node');
  let installed = [];
  try { installed = readdirSync(versions).filter(version => /^v\d+\.\d+\.\d+$/.test(version) && supported(version)); } catch {}
  installed.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  executable = installed.map(version => path.join(versions, version, 'bin', 'node')).find(file => existsSync(file));
}
if (!executable) {
  console.error('桌面开发工具需要 Node.js 22.15 或更新版本。请安装 Node.js 24 LTS 后重新启动。');
  process.exit(1);
}
const child = spawn(executable, process.argv.slice(2), {
  stdio: 'inherit',
  env: { ...process.env, PATH: `${path.dirname(executable)}${path.delimiter}${process.env.PATH || ''}` },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', () => { console.error('无法启动 Node.js 运行环境。'); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
