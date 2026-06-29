import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';

const KEY = 'a'.repeat(43);

async function setup() {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await db.upsertTenant({ id: 't', displayName: 'T' });
  const { makeEncryptor } = await import('../src/encryptor.js');
  const enc = makeEncryptor({ key: KEY });
  await db.upsertAccount({
    tenantId: 't', accountUuid: 'u1', accountType: 'oauth',
    credentialEnc: enc.encrypt('a'), refreshTokenEnc: enc.encrypt('r'),
  });
  await tm.start();
  return { db, tm };
}

test('persistQuota: enqueues and flushes a single row', async () => {
  const { db, tm } = await setup();
  tm.persistQuota('t', { accountUuid: 'u1', orgKey: null }, { unified5h: 0.5 });
  await tm.flushPendingQuota();
  const rows = await db.listQuotaState('t');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unified5h, 0.5);
});

test('persistQuota: batches multiple enqueues into one flush', async () => {
  const { db, tm } = await setup();
  tm.persistQuota('t', { accountUuid: 'u1', orgKey: null }, { unified5h: 0.3 });
  tm.persistQuota('t', { accountUuid: 'u1', orgKey: null }, { unified5h: 0.7 });
  await tm.flushPendingQuota();
  const rows = await db.listQuotaState('t');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unified5h, 0.7);
});

test('persistQuota: drops updates for unknown tenant', async () => {
  const { db, tm } = await setup();
  tm.persistQuota('ghost', { accountUuid: 'u1', orgKey: null }, { unified5h: 0.5 });
  await tm.flushPendingQuota();
  const rows = await db.listQuotaState('t');
  assert.equal(rows.length, 0);
});

test('flushPendingQuota: works when queue is empty', async () => {
  const { tm } = await setup();
  await tm.flushPendingQuota();
});