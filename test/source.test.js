import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root, crate, version, buildNumber } from '../scripts/desktop-config.js';
import { checkPackageFiles } from '../scripts/personal-distribution.js';
import { temporaryDirectory } from './helpers.js';
import { Store } from '../src/store.js';
import { PersonalService } from '../src/personal-service.js';
import * as checkout from '../src/checkout-runtime.js';
import { plans } from '../desktop/rust/ui/model.js';
import { subscriptionPlans } from '../public/subscription-plans.js';

const read = file => readFile(file, 'utf8');
async function sandbox(t) {
  const directory = await temporaryDirectory();
  t.after(() => rm(directory, { recursive:true, force:true }));
  return directory;
}

test('source · macOS, Cargo and npm agree on version and license', async () => {
  const lock = JSON.parse(await read(join(root, 'package-lock.json')));
  const manifest = JSON.parse(await read(join(root, 'package.json')));
  const cargo = await read(join(crate, 'Cargo.toml'));
  const cargoLock = await read(join(crate, 'Cargo.lock'));
  const info = await read(join(crate, 'Info.plist'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(lock.packages[''].license, manifest.license);
  assert.equal(manifest.license, 'PolyForm-Noncommercial-1.0.0');
  assert.equal(cargo.match(/^version = "(.+)"$/m)?.[1], version);
  assert.equal(cargoLock.match(/^name = "session-personal"\r?\nversion = "(.+)"$/m)?.[1], version);
  assert.equal(cargo.match(/^license = "(.+)"$/m)?.[1], manifest.license);
  assert.equal(info.match(/CFBundleVersion<\/key>\s*<string>([^<]+)/)?.[1], buildNumber);
  assert.equal(info.match(/CFBundleShortVersionString<\/key>\s*<string>([^<]+)/)?.[1], version);
  assert.ok((await read(join(crate, '使用前请读.txt'))).startsWith('Session 个人订阅 ' + version + ' ·'));
  assert.match(await read(join(root, 'LICENSE')), /PolyForm Noncommercial License 1\.0\.0/);
});

test('source · the desktop accepts personal plans and exposes no payment submission command', async t => {
  const service = new PersonalService({root:await sandbox(t),installed:async()=>true});
  t.after(() => service.shutdown());
  assert.deepEqual(plans.map(p => p.id), subscriptionPlans.filter(p => p.group === '个人套餐').map(p => p.id));
  for (const op of ['submitPayment','confirmPayment','verifyPayment']) {
    await assert.rejects(service.command(op), {code:'UNKNOWN_ACTION'});
  }
  assert.equal(checkout.confirmPreparedCheckout, undefined);
  assert.equal(service.manager.confirmPayment, undefined);
});

test('source · the old card file is read-only and its credential hashes are discarded', async t => {
  const directory = await sandbox(t);
  const store = new Store(directory);
  const current = {email:'test@example.test',at:'2026-10-01T08:00:00Z',verified:true,plan:'plus',tokenHash:'a'.repeat(64)};
  const sample = {id:randomUUID(),cardNumber:'4242424242424242',expiry:'12/35',cvc:'123',
    billing:{name:'Test User',country:'US',line1:'16 Example Road',city:'Nashua',region:'NH',postalCode:'03060'},
    recharges:[current,{...current,source:'manual'},{...current,verified:false},{...current,at:'invalid'}]};
  const raw = JSON.stringify([sample]);
  await writeFile(store.cardsFile,raw);
  const [card] = await store.listPublicCards();
  assert.equal(card.last4,'4242');
  assert.equal(card.recharges.length,1);
  assert.doesNotMatch(JSON.stringify(card),/cardNumber|42424242|tokenHash|cvc/);
  assert.equal((await store.readCard(sample.id)).cardNumber,sample.cardNumber);
  assert.equal(await read(store.cardsFile),raw);
});

test('source · recovery preserves live sessions and unknown profiles', async t => {
  const directory = await sandbox(t);
  const store = new Store(directory);
  await store.init();
  await store.createSession();
  const unowned = await store.createSession();
  await writeFile(join(unowned,'owner.json'), 'bad-data');
  await symlink(directory,join(store.sessions,'session-link'));
  await store.recover();
  assert.equal((await readdir(store.sessions)).length,3);
  await assert.rejects(store.removeSession(unowned), { code:'CLEANUP_UNCONFIRMED' });
  await assert.rejects(store.removeSession(directory), /Invalid session directory/);
});

test('source · export and profile files cannot be included in an application bundle', async t => {
  const directory = await sandbox(t);
  for (const name of ['Session-关联记录.json','Session-关联记录 2.json','cards.json']) {
    await writeFile(join(directory,name),'{}');
    await assert.rejects(checkPackageFiles(directory), /个人数据/);
    await rm(join(directory,name));
  }
});
