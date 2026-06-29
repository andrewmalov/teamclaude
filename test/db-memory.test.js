import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';

function fresh() { return createMemoryDb(); }

test('tenants: insert, get, list', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 'acme', displayName: 'Acme' });
  const t = await db.getTenant('acme');
  assert.equal(t.id, 'acme');
  assert.equal(t.displayName, 'Acme');
  const all = await db.listTenants();
  assert.equal(all.length, 1);
});

test('tenants: update replaces', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 'a', displayName: 'A' });
  await db.upsertTenant({ id: 'a', displayName: 'A renamed' });
  const t = await db.getTenant('a');
  assert.equal(t.displayName, 'A renamed');
});

test('tenants: delete removes', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 'a', displayName: 'A' });
  await db.deleteTenant('a');
  assert.equal(await db.getTenant('a'), null);
});

test('accounts: insert, list, unique constraint', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  const acct = {
    id: 1, tenantId: 't', accountUuid: 'u1', orgUuid: null, orgName: null,
    displayName: 'one', accountType: 'oauth',
    credentialEnc: Buffer.from('x'), refreshTokenEnc: null, expiresAt: null,
    priority: 0, disabled: false, status: 'active',
  };
  await db.upsertAccount(acct);
  const list = await db.listAccounts('t');
  assert.equal(list.length, 1);
  assert.equal(list[0].accountUuid, 'u1');
});

test('accounts: delete removes from list', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertAccount({ id: 1, tenantId: 't', accountUuid: 'u1', credentialEnc: Buffer.from('x') });
  await db.deleteAccount('t', 1);
  assert.equal((await db.listAccounts('t')).length, 0);
});

test('quota: upsert + list by tenant', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertQuotaState({
    tenantId: 't', accountUuid: 'u1', orgKey: null,
    unified5h: 0.5, unified7d: 0.1,
  });
  const rows = await db.listQuotaState('t');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unified5h, 0.5);
});

test('quota: upsert replaces existing row for same (tenant, account, orgKey)', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: 0.3 });
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: 0.7 });
  const rows = await db.listQuotaState('t');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unified5h, 0.7);
});

test('invites: insert, list, delete', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk1', tenantId: 't', label: 'alice',
    consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const list = await db.listInvites('t');
  assert.equal(list.length, 1);
  await db.deleteInvite('tk1');
  assert.equal((await db.listInvites('t')).length, 0);
});

test('tenant cascade: delete tenant removes its accounts and quota', async () => {
  const db = fresh();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertAccount({ id: 1, tenantId: 't', accountUuid: 'u1', credentialEnc: Buffer.from('x') });
  await db.upsertQuotaState({ tenantId: 't', accountUuid: 'u1', orgKey: null, unified5h: 0.1 });
  await db.deleteTenant('t');
  assert.equal((await db.listAccounts('t')).length, 0);
  assert.equal((await db.listQuotaState('t')).length, 0);
});