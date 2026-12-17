import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AppError } from './errors.js';
import { normalizeStoredCard, publicCardProfile } from './card-profiles.js';

export const defaultDataDir = path.join(os.homedir(), '.config', 'chatgpt-session-launcher');

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Chrome profile lifecycle and read-only access to existing card records.
// The Rust host owns new profiles and persists them only in Keychain.
export class Store {
  constructor(root = defaultDataDir) {
    this.root = root;
    this.sessions = path.join(root, 'sessions');
    this.cardsFile = path.join(root, 'cards.json');
  }
  async init() {
    await fs.mkdir(this.sessions, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700);
    await fs.chmod(this.sessions, 0o700);
    await this.recover();
  }
  async readCards() {
    try {
      const records = JSON.parse(await fs.readFile(this.cardsFile, 'utf8'));
      if (!Array.isArray(records)) throw new Error('Invalid cards file');
      const cards = records.slice(0, 100).map(normalizeStoredCard);
      return cards;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new AppError('CARDS_READ_FAILED', '无法读取本机卡片档案，请检查配置文件权限。');
    }
  }
  async listPublicCards() {
    return (await this.readCards()).map(publicCardProfile);
  }
  async readCard(id) {
    if (typeof id !== 'string' || !id) throw new AppError('CARD_NOT_FOUND', '请选择有效的付款卡片。', 404);
    const card = (await this.readCards()).find(item => item.id === id);
    if (!card) throw new AppError('CARD_NOT_FOUND', '未找到所选付款卡片，可能已被删除。', 404);
    return card;
  }
  async createSession(engine = 'chrome') {
    if (engine !== 'chrome') throw new AppError('INVALID_ENVIRONMENT', '请选择支持的浏览器内核。');
    const directory = await fs.mkdtemp(path.join(this.sessions, 'session-'));
    await fs.chmod(directory, 0o700);
    await fs.writeFile(path.join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, engine }), { mode: 0o600 });
    return directory;
  }
  async removeSession(directory) {
    if (path.dirname(directory) !== this.sessions || !path.basename(directory).startsWith('session-')) throw new Error('Invalid session directory');
    let owner;
    try { owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8')); }
    catch {
      try { await fs.lstat(directory); }
      catch (error) { if (error.code === 'ENOENT') return; }
      throw new AppError('CLEANUP_UNCONFIRMED', '无法确认浏览器目录的归属，已保留数据以便重试。');
    }
    if (!owner || typeof owner !== 'object' || Array.isArray(owner) ||
        owner.engine !== undefined && !['chromium', 'chrome'].includes(owner.engine)) {
      throw new AppError('CLEANUP_UNCONFIRMED', '无法确认浏览器目录的归属，已保留数据以便重试。');
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  async recover() {
    const entries = await fs.readdir(this.sessions, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue;
      const directory = path.join(this.sessions, entry.name);
      try {
        const owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8'));
        if (processAlive(owner.pid)) continue;
        // Missing engine denotes a profile created by the original Chromium app.
        if (owner.engine !== undefined && !['chromium', 'chrome'].includes(owner.engine)) continue;
        try {
          const lock = await fs.readlink(path.join(directory, 'SingletonLock'));
          const pid = Number(lock.match(/-(\d+)$/)?.[1]);
          if (!pid || processAlive(pid)) continue;
        } catch (error) { if (error.code !== 'ENOENT') continue; }
        await this.removeSession(directory);
      } catch { /* Unknown ownership: leave the directory untouched. */ }
    }
  }
}
