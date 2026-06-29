import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresDb } from '../src/db-postgres.js';

const URL = process.env.TEAMCLAUDE_TEST_PG_URL;
const skip = !URL;

let db;

before(async () => {
  if (skip) return;
  db = createPostgresDb({ url: URL, schema: 'teamclaude_test' });
  await db.init();
  await db.db.exec(`DROP TABLE IF EXISTS teamclaude_test.tenant_invites CASCADE;
                    DROP TABLE IF EXISTS teamclaude_test.tenant_quota_state CASCADE;
                    DROP TABLE IF EXISTS teamclaude_test.tenant_accounts CASCADE;
                    DROP TABLE IF EXISTS teamclaude_test.tenants CASCADE;`);
  await db.init();
});

after(async () => {
  if (skip) return;
  await db.close();
});

test('postgres: end-to-end round-trip', { skip }, async () => {
  await db.upsertTenant({ id: 'p1', displayName: 'P1' });
  const t = await db.getTenant('p1');
  assert.equal(t.displayName, 'P1');

  await db.upsertAccount({
    id: 1, tenantId: 'p1', accountUuid: 'u1', orgUuid: null, orgName: null,
    credentialEnc: Buffer.from('x'),
  });
  const a = await db.listAccounts('p1');
  assert.equal(a.length, 1);

  await db.upsertQuotaState({ tenantId: 'p1', accountUuid: 'u1', orgKey: null, unified5h: 0.42 });
  const q = await db.listQuotaState('p1');
  assert.equal(q[0].unified5h, 0.42);
});

test('postgres: unique constraint on accounts (tenantId, accountUuid, orgUuid, orgName)', { skip }, async () => {
  await db.upsertTenant({ id: 'p2', displayName: 'P2' });
  const a = { id: 1, tenantId: 'p2', accountUuid: 'same', orgUuid: null, orgName: null, credentialEnc: Buffer.from('x') };
  await db.upsertAccount(a);
  await db.upsertAccount({ ...a, id: 2 });
  const list = await db.listAccounts('p2');
  assert.equal(list.length, 1, 'should be deduplicated by natural key');
});
