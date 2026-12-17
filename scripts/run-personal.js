// Run the native UI and the working tree's JS directly. No app bundle or
// installer is created. The smoke variant uses an isolated fixture service.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cargoEnvironment, crate } from './desktop-config.js';

const smoke = process.argv.includes('--smoke');
if (process.platform !== 'darwin') throw new Error('桌面预览需要 macOS。');
const env = { ...cargoEnvironment(), SESSION_DEV_NODE: process.execPath };
execFileSync('cargo',['build','--locked','--release','--features',smoke ? 'dev,smoke' : 'dev'],
  {cwd:crate,env,stdio:'inherit'});
const exe = join(env.CARGO_TARGET_DIR,'release/session-personal');
if (smoke) {
  const home = mkdtempSync(join(tmpdir(),'session-dev-test-'));
  try {
    const result = execFileSync(exe,[],{env:{...env,HOME:home,TMPDIR:home},encoding:'utf8',
      stdio:['ignore','pipe','inherit'],timeout:50000,killSignal:'SIGKILL'});
    process.stdout.write(result);
    if (!result.includes('SESSION_SMOKE OK')) throw Error('预览窗口测试失败');
  } finally {
    rmSync(home,{recursive:true,force:true});
  }
} else {
  const child = spawn(exe,[],{env,detached:true,stdio:'ignore'});
  await new Promise((resolve,reject) => {
    child.once('error',reject);
    child.once('exit',() => reject(Error('预览窗口启动失败')));
    child.once('spawn',() => setTimeout(resolve,1200));
  });
  child.unref();
  console.log('已启动开发预览，进程号',child.pid);
}
