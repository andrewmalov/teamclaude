import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(43);

async function setup() {
  const db = createMemoryDb();
  const enc = makeEncryptor({ key: KEY });
  await db.upsertTenant({ id: 'acme', displayName: 'Acme' });
  await db.upsertAccount({
    tenantId: 'acme', accountUuid: 'acme-acc', accountType: 'oauth',
    credentialEnc: enc.encrypt('acme-token'),
    refreshTokenEnc: enc.encrypt('acme-refresh'),
    expiresAt: new Date(Date.now() + 3600_000),
  });
  await db.upsertTenant({ id: 'beta', displayName: 'Beta' });
  await db.upsertAccount({
    tenantId: 'beta', accountUuid: 'beta-acc', accountType: 'oauth',
    credentialEnc: enc.encrypt('beta-token'),
    refreshTokenEnc: enc.encrypt('beta-refresh'),
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  return { db, tm, enc };
}

test('two tenants loaded with distinct accounts', async () => {
  const { tm } = await setup();
  const acme = tm.get('acme');
  const beta = tm.get('beta');
  assert.equal(acme.accountManager.accounts[0].credential, 'acme-token');
  assert.equal(beta.accountManager.accounts[0].credential, 'beta-token');
});

test('account pool selection: only that tenant\'s accounts are eligible', async () => {
  const { tm } = await setup();
  const acme = tm.get('acme');
  const selected = acme.accountManager.getActiveAccount();
  assert.equal(selected.accountUuid, 'acme-acc');
});

test('tenant quota state is isolated per tenant', async () => {
  const { db, tm } = await setup();
  await db.upsertQuotaState({ tenantId: 'acme', accountUuid: 'acme-acc', orgKey: null, unified5h: 0.9 });
  await db.upsertQuotaState({ tenantId: 'beta', accountUuid: 'beta-acc', orgKey: null, unified5h: 0.1 });
  await tm.reloadTenant('acme');
  await tm.reloadTenant('beta');
  assert.equal(tm.get('acme').accountManager.accounts[0].quota.unified5h, 0.9);
  assert.equal(tm.get('beta').accountManager.accounts[0].quota.unified5h, 0.1);
});
