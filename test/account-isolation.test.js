import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(43);

test('listAccounts: returns only the requested tenant', async () => {
  const db = createMemoryDb();
  const enc = makeEncryptor({ key: KEY });
  await db.upsertTenant({ id: 'a', displayName: 'A' });
  await db.upsertTenant({ id: 'b', displayName: 'B' });
  await db.upsertAccount({ tenantId: 'a', accountUuid: 'u1', credentialEnc: enc.encrypt('t1') });
  await db.upsertAccount({ tenantId: 'b', accountUuid: 'u2', credentialEnc: enc.encrypt('t2') });
  const a = await db.listAccounts('a');
  const b = await db.listAccounts('b');
  assert.equal(a.length, 1); assert.equal(a[0].accountUuid, 'u1');
  assert.equal(b.length, 1); assert.equal(b[0].accountUuid, 'u2');
});

test('TenantManager.get(tenantId): returns null for unknown tenant', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  assert.equal(tm.get('unknown'), null);
});

test('cross-tenant: same accountUuid in two tenants is allowed', async () => {
  const db = createMemoryDb();
  const enc = makeEncryptor({ key: KEY });
  await db.upsertTenant({ id: 'a', displayName: 'A' });
  await db.upsertTenant({ id: 'b', displayName: 'B' });
  await db.upsertAccount({ tenantId: 'a', accountUuid: 'u1', credentialEnc: enc.encrypt('t1') });
  await db.upsertAccount({ tenantId: 'b', accountUuid: 'u1', credentialEnc: enc.encrypt('t2') });
  // both should be retained — different tenants
  assert.equal((await db.listAccounts('a')).length, 1);
  assert.equal((await db.listAccounts('b')).length, 1);
});
