import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';

const KEY = 'a'.repeat(43);  // 32 bytes when base64-decoded

async function setup() {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY, switchThreshold: 0.98 });
  return { db, tm };
}

async function addAccount(db, tenantId, uuid, opts = {}) {
  const { makeEncryptor } = await import('../src/encryptor.js');
  const enc = makeEncryptor({ key: KEY });
  await db.upsertTenant({ id: tenantId, displayName: tenantId });
  await db.upsertAccount({
    tenantId, accountUuid: uuid, accountType: 'oauth',
    credentialEnc: enc.encrypt('access-' + uuid),
    refreshTokenEnc: enc.encrypt('refresh-' + uuid),
    expiresAt: new Date(Date.now() + 3600_000),
    ...opts,
  });
}

test('start: loads tenants from DB into in-memory map', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 'acme', 'u1');
  await addAccount(db, 'beta', 'u2');
  await tm.start();
  assert.ok(tm.get('acme'));
  assert.ok(tm.get('beta'));
  assert.equal(tm.get('acme').accounts.length, 1);
  assert.equal(tm.get('acme').accountManager.constructor.name, 'AccountManager');
});

test('get: returns null for unknown tenant', async () => {
  const { tm } = await setup();
  await tm.start();
  assert.equal(tm.get('nope'), null);
});

test('list: returns all loaded tenants', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 'a', 'u1');
  await addAccount(db, 'b', 'u2');
  await tm.start();
  const ids = tm.list().map(t => t.id).sort();
  assert.deepEqual(ids, ['a', 'b']);
});

test('loadTenant: builds AccountManager with decrypted credentials', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await tm.start();
  const ctx = tm.get('t');
  const acct = ctx.accountManager.accounts[0];
  assert.equal(acct.credential, 'access-u1');
  assert.equal(acct.refreshToken, 'refresh-u1');
});

test('loadTenant: restores quota state into AccountManager', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: 0.42 });
  await tm.start();
  const acct = tm.get('t').accountManager.accounts[0];
  assert.equal(acct.quota.unified5h, 0.42);
});

test('loadTenant: decrypt failure marks account status=error', async () => {
  const { db, tm } = await setup();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertAccount({
    tenantId: 't', accountUuid: 'u1',
    credentialEnc: Buffer.from('not-encrypted-blob'),
  });
  await tm.start();
  const acct = tm.get('t').accountManager.accounts[0];
  assert.equal(acct.status, 'error');
});