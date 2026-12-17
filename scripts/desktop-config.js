// All paths are relative to this checkout. A bundled worker never uses this
// development environment or inherits a Node executable from the caller.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const crate = join(root, 'desktop/rust');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
export const version = manifest.version;
export const buildNumber = manifest.macOSBuild;
export const title = 'Session 个人订阅';
export const bundle = title + '.app';

export function cargoEnvironment() {
  const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: '14.0' };
  const local = join(root, '.local/session-rust');
  if (!env.RUSTUP_HOME && existsSync(join(local, 'cargo/bin/cargo'))) {
    env.RUSTUP_HOME = join(local, 'rustup');
    env.CARGO_HOME = join(local, 'cargo');
    env.PATH = join(env.CARGO_HOME, 'bin') + ':' + env.PATH;
  }
  env.CARGO_TARGET_DIR = resolve(crate, env.CARGO_TARGET_DIR || 'target');
  return env;
}
