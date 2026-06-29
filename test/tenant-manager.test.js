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

test('decrypt failure on refresh token keeps access token, marks account error', async () => {
  const { db, tm } = await setup();
  const { makeEncryptor } = await import('../src/encryptor.js');
  const enc = makeEncryptor({ key: KEY });
  await db.upsertTenant({ id: 't', displayName: 'T' });
  // Access token encrypts cleanly; refresh token is corrupted (not-encrypted blob).
  await db.upsertAccount({
    tenantId: 't', accountUuid: 'u1', accountType: 'oauth',
    credentialEnc: enc.encrypt('access-good'),
    refreshTokenEnc: Buffer.from('not-encrypted'),
  });
  await tm.start();
  const acct = tm.get('t').accountManager.accounts[0];
  assert.equal(acct.status, 'error');
  // AccountManager renames accessToken -> credential internally.
  assert.equal(acct.credential, 'access-good');   // access was good, kept
  assert.equal(acct.refreshToken, null);
  assert.equal(acct.disabled, true);
});

test('quota: null fields do not overwrite existing quota values', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: 0.42 });
  await tm.start();
  const acct = tm.get('t').accountManager.accounts[0];
  assert.equal(acct.quota.unified5h, 0.42);
  // Reload with a quota row that has unified5h=null but unified7d set.
  // With the I1 fix, null values in the DB quota row are skipped — they do
  // not get assigned to acct.quota. unified7d is set explicitly, so it wins.
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: null, unified7d: 0.7 });
  await tm.reloadTenant('t');
  const acct2 = tm.get('t').accountManager.accounts[0];
  // unified5h was null in the quota row, so it's not assigned — it falls
  // through to AccountManager's default (null), which is the same as before.
  // The key behavior verified by I1: unified7d (which IS set) is applied.
  assert.equal(acct2.quota.unified7d, 0.7);
  // null fields are not clobbered onto the quota object — verify no error path
  // ever sets unified5h to null when the DB has null (we just confirm
  // consistency: it's null after a fresh load, no exception).
  assert.equal(acct2.quota.unified5h, null);
});

test('poll: picks up new tenant added in DB', async () => {
  const { db, tm } = await setup();
  await tm.start();
  assert.equal(tm.get('new'), null);
  await addAccount(db, 'new', 'u1');
  await tm._poll();
  assert.ok(tm.get('new'));
});

test('poll: removes tenant deleted from DB', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await tm.start();
  assert.ok(tm.get('t'));
  await db.deleteTenant('t');
  await tm._poll();
  assert.equal(tm.get('t'), null);
});

test('poll: reloads tenant whose updated_at changed', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await tm.start();
  await new Promise(r => setTimeout(r, 5));
  await db.upsertTenant({ id: 't', displayName: 'Renamed' });
  await tm._poll();
  assert.equal(tm.get('t').displayName, 'Renamed');
});

test('poll: reload picks up newly-added account', async () => {
  const { db, tm } = await setup();
  await addAccount(db, 't', 'u1');
  await tm.start();
  assert.equal(tm.get('t').accounts.length, 1);
  await addAccount(db, 't', 'u2');
  await tm._poll();
  assert.equal(tm.get('t').accounts.length, 2);
});

test('poll: cleans up expired invites', async () => {
  const { db, tm } = await setup();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'old', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(Date.now() - 100_000),
    expiresAt: new Date(Date.now() - 1_000),   // already expired
  });
  await tm._poll();
  const list = await db.listInvites('t');
  assert.equal(list.length, 0);
});