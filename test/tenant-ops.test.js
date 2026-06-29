import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantOps } from '../src/tenant-ops.js';

test('createTenant: rejects invalid id', async () => {
  const db = createMemoryDb();
  const ops = createTenantOps({ db });
  await assert.rejects(() => ops.createTenant({ id: 'has spaces' }), /invalid id/);
  await assert.rejects(() => ops.createTenant({ id: '' }), /invalid id/);
  await assert.rejects(() => ops.createTenant({ id: 'a'.repeat(65) }), /invalid id/);
});

test('createTenant: creates with display name', async () => {
  const db = createMemoryDb();
  const ops = createTenantOps({ db });
  const t = await ops.createTenant({ id: 'acme', displayName: 'Acme Corp' });
  assert.equal(t.id, 'acme');
  assert.equal(t.displayName, 'Acme Corp');
});

test('createTenant: idempotent on existing id', async () => {
  const db = createMemoryDb();
  const ops = createTenantOps({ db });
  await ops.createTenant({ id: 'a', displayName: 'A' });
  const t = await ops.createTenant({ id: 'a', displayName: 'A2' });
  assert.equal(t.displayName, 'A2');
});

test('setDisabled: toggles flag', async () => {
  const db = createMemoryDb();
  const ops = createTenantOps({ db });
  await ops.createTenant({ id: 'a', displayName: 'A' });
  await ops.setDisabled('a', true);
  assert.equal((await db.getTenant('a')).disabled, true);
  await ops.setDisabled('a', false);
  assert.equal((await db.getTenant('a')).disabled, false);
});

test('removeTenant: removes tenant and cascades', async () => {
  const db = createMemoryDb();
  const ops = createTenantOps({ db });
  await ops.createTenant({ id: 'a', displayName: 'A' });
  await db.upsertAccount({ tenantId: 'a', accountUuid: 'u1', credentialEnc: Buffer.from('x') });
  await ops.removeTenant('a');
  assert.equal(await db.getTenant('a'), null);
  assert.equal((await db.listAccounts('a')).length, 0);
});
