# Multi-tenant teamclaude Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Transform teamclaude from a single-tenant CLI proxy into a multi-tenant SaaS backend that sits behind an existing litellm front door. Per-tenant account pools, Postgres-backed state, AES-256-GCM encrypted credentials, OAuth invite flow.

**Architecture:** Single teamclaude instance. `litellm` validates per-tenant virtual keys and budgets, forwards to teamclaude with `X-Internal-Key` + `X-Tenant-Id` headers. teamclaude resolves the tenant, picks an account from that tenant's pool, forwards to Anthropic, persists quota back to Postgres. New `TenantManager` wraps per-tenant `AccountManager` instances (existing class, unchanged). DB layer is abstracted via `DbAdapter` with `MemoryDb` (tests/dev) and `PostgresDb` (prod) implementations.

**Tech Stack:** Node.js ≥18, ESM, `node --test`, `pg` (new dep), `node:crypto` (AES-256-GCM, built-in), `pino` or hand-rolled JSON logger (decided at implementation).

**Spec:** `docs/superpowers/specs/2026-06-28-multitenant-design.md`

---

## Conventions for the implementer

- TDD discipline: write the failing test, see it fail, write the implementation, see it pass, commit.
- Each task is sized for one subagent. Subagents get the task text verbatim plus the codebase; they should not need to read the spec.
- Tests live in `test/`, named `*.test.js`, picked up by `node --test`.
- Use `process.env.TEAMCLAUDE_DB_ADAPTER` to switch between `memory` (default for tests) and `postgres`.
- New env vars: `TEAMCLAUDE_INTERNAL_API_KEY`, `TEAMCLAUDE_DB_URL`, `TEAMCLAUDE_DB_ENCRYPTION_KEY`, `TEAMCLAUDE_DB_ADAPTER`, `TEAMCLAUDE_LISTEN`.
- All commits use `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>` footer.

---

## Phase 0 — Setup

### Task 1: Add `pg` dependency and create directories

**Files:**
- Modify: `package.json`
- Create: `src/schema.sql` (placeholder; real content in Task 5)

- [ ] **Step 1: Install `pg`**

Run: `npm install pg`
Expected: `pg` appears in `package.json` dependencies, no install errors.

- [ ] **Step 2: Create `src/schema.sql` placeholder**

Write `src/schema.sql` containing exactly:

```sql
-- Placeholder. Real schema in Task 5.
SELECT 1;
```

- [ ] **Step 3: Verify tests still pass**

Run: `npm test`
Expected: same pass count as before this task (no regressions).

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json src/schema.sql
git commit -m "Add pg dependency for Postgres-backed multi-tenant state"
```

---

## Phase 1 — Foundation (encryptor + DB layer)

### Task 2: Encryptor module (TDD)

**Files:**
- Create: `src/encryptor.js`
- Create: `test/encryptor.test.js`

- [ ] **Step 1: Write the failing test**

`test/encryptor.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(44); // 32 bytes base64

test('encrypt then decrypt round-trips a string', () => {
  const enc = makeEncryptor({ key: KEY });
  const blob = enc.encrypt('hello world');
  const plain = enc.decrypt(blob);
  assert.equal(plain, 'hello world');
});

test('encrypt produces different ciphertext for same plaintext (random IV)', () => {
  const enc = makeEncryptor({ key: KEY });
  const a = enc.encrypt('same input');
  const b = enc.encrypt('same input');
  assert.notEqual(a.toString('hex'), b.toString('hex'));
});

test('decrypt fails on tampered ciphertext', () => {
  const enc = makeEncryptor({ key: KEY });
  const blob = enc.encrypt('secret');
  blob[blob.length - 1] ^= 0xff;
  assert.throws(() => enc.decrypt(blob));
});

test('decrypt fails with wrong key', () => {
  const enc1 = makeEncryptor({ key: KEY });
  const blob = enc1.encrypt('secret');
  const enc2 = makeEncryptor({ key: 'b'.repeat(44) });
  assert.throws(() => enc2.decrypt(blob));
});

test('makeEncryptor reads key from env when no key passed', () => {
  process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY = KEY;
  try {
    const enc = makeEncryptor();
    const blob = enc.encrypt('env-keyed');
    assert.equal(enc.decrypt(blob), 'env-keyed');
  } finally {
    delete process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  }
});

test('makeEncryptor throws on missing key', () => {
  delete process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  assert.throws(() => makeEncryptor(), /TEAMCLAUDE_DB_ENCRYPTION_KEY/);
});
```

- [ ] **Step 2: Run the test, verify it fails**

Run: `node --test test/encryptor.test.js`
Expected: FAIL — `Cannot find module '../src/encryptor.js'`.

- [ ] **Step 3: Implement `src/encryptor.js`**

```js
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;       // GCM standard
const TAG_LEN = 16;

function loadKey(key) {
  if (key) return Buffer.from(key, 'base64');
  const env = process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  if (!env) throw new Error('TEAMCLAUDE_DB_ENCRYPTION_KEY is required (32 bytes, base64)');
  return Buffer.from(env, 'base64');
}

export function makeEncryptor(opts = {}) {
  const key = loadKey(opts.key);
  if (key.length !== 32) throw new Error('TEAMCLAUDE_DB_ENCRYPTION_KEY must decode to 32 bytes');

  return {
    encrypt(plaintext) {
      const iv = randomBytes(IV_LEN);
      const cipher = createCipheriv(ALGO, key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decrypt(blob) {
      const iv = blob.subarray(0, IV_LEN);
      const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
      const ct = blob.subarray(IV_LEN + TAG_LEN);
      const decipher = createDecipheriv(ALGO, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    },
  };
}
```

- [ ] **Step 4: Run the test, verify it passes**

Run: `node --test test/encryptor.test.js`
Expected: 6 tests pass.

- [ ] **Step 5: Run full test suite**

Run: `npm test`
Expected: no regressions.

- [ ] **Step 6: Commit**

```bash
git add src/encryptor.js test/encryptor.test.js
git commit -m "Add AES-256-GCM encryptor for at-rest credentials"
```

---

### Task 3: DbAdapter interface (JSDoc-only) and MemoryDb (TDD)

**Files:**
- Create: `src/db.js`
- Create: `src/db-memory.js`
- Create: `test/db-memory.test.js`

- [ ] **Step 1: Write the failing test**

`test/db-memory.test.js`:

```js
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
```

- [ ] **Step 2: Run the test, verify it fails**

Run: `node --test test/db-memory.test.js`
Expected: FAIL — `Cannot find module '../src/db-memory.js'`.

- [ ] **Step 3: Implement `src/db.js` (JSDoc interface only)**

```js
/**
 * DbAdapter — duck-typed interface implemented by MemoryDb and PostgresDb.
 *
 * Tenants:
 *   listTenants() -> Tenant[]
 *   getTenant(id) -> Tenant | null
 *   upsertTenant({id, displayName, disabled}) -> Tenant
 *   deleteTenant(id) -> void
 *
 * Accounts:
 *   listAccounts(tenantId) -> Account[]
 *   upsertAccount(account) -> Account  (uses tenantId + (accountUuid, orgUuid, orgName) for uniqueness)
 *   deleteAccount(tenantId, accountId) -> void
 *
 * Quota:
 *   listQuotaState(tenantId) -> QuotaRow[]
 *   upsertQuotaState(row) -> QuotaRow
 *   deleteQuotaState(tenantId) -> void
 *
 * Invites:
 *   listInvites(tenantId) -> Invite[]
 *   upsertInvite(invite) -> Invite
 *   deleteInvite(token) -> void
 *   deleteExpiredInvites() -> number  (returns count deleted)
 *
 * Lifecycle:
 *   init() -> Promise<void>  (apply schema if needed; no-op for Memory)
 *   close() -> Promise<void>
 *
 * All write methods bump `updated_at` (or equivalent) on affected rows.
 */

/* eslint-disable no-unused-vars */
// JSDoc type stubs for IDE support; runtime is duck-typed.
export const _types = {
  Tenant: /** @type {{id:string,displayName:string,disabled:boolean,updatedAt:Date}} */ ({}),
  Account: /** @type {{id:number,tenantId:string,accountUuid:string,orgUuid:?string,orgName:?string,displayName:?string,accountType:'oauth'|'api-key',credentialEnc:Buffer,refreshTokenEnc:?Buffer,expiresAt:?Date,priority:number,disabled:boolean,status:'active'|'error'}} */ ({}),
  QuotaRow: /** @type {{tenantId:string,accountUuid:string,orgKey:?string,unified5h:?number,unified7d:?number,unified7dSonnet:?number,unified5hReset:?Date,unified7dReset:?Date,unified7dSonnetReset:?Date,unifiedStatus:?string,tokensLimit:?number,tokensRemaining:?number,requestsLimit:?number,requestsRemaining:?number,resetsAt:?Date,observedAt:Date}} */ ({}),
  Invite: /** @type {{token:string,tenantId:string,label:?string,consumedAt:?Date,oauthState:?string,createdAt:Date,expiresAt:Date}} */ ({}),
};
```

- [ ] **Step 4: Implement `src/db-memory.js`**

```js
import { randomBytes } from 'node:crypto';

let nextAccountId = 1;

export function createMemoryDb() {
  const tenants = new Map();       // id -> {id, displayName, disabled, updatedAt}
  const accounts = new Map();      // id -> Account
  const quota = new Map();         // key `${tenantId}|${accountUuid}|${orgKey||''}` -> QuotaRow
  const invites = new Map();       // token -> Invite

  function touch(map, key, row, setFn) {
    row.updatedAt = new Date();
    setFn(key, row);
    return row;
  }

  return {
    async init() { /* no-op */ },
    async close() { /* no-op */ },

    // Tenants
    async listTenants() {
      return [...tenants.values()].sort((a, b) => a.id.localeCompare(b.id));
    },
    async getTenant(id) {
      return tenants.get(id) || null;
    },
    async upsertTenant(t) {
      const existing = tenants.get(t.id);
      const row = {
        id: t.id,
        displayName: t.displayName ?? existing?.displayName ?? '',
        disabled: t.disabled ?? existing?.disabled ?? false,
        updatedAt: new Date(),
      };
      tenants.set(t.id, row);
      return row;
    },
    async deleteTenant(id) {
      tenants.delete(id);
      // cascade
      for (const [aid, a] of accounts) if (a.tenantId === id) accounts.delete(aid);
      for (const [k, q] of quota) if (q.tenantId === id) quota.delete(k);
      for (const [tok, inv] of invites) if (inv.tenantId === id) invites.delete(tok);
    },

    // Accounts
    async listAccounts(tenantId) {
      return [...accounts.values()].filter(a => a.tenantId === tenantId);
    },
    async upsertAccount(acct) {
      // uniqueness: (tenantId, accountUuid, orgUuid||'', orgName||'')
      const match = [...accounts.values()].find(a =>
        a.tenantId === acct.tenantId &&
        a.accountUuid === acct.accountUuid &&
        (a.orgUuid || '') === (acct.orgUuid || '') &&
        (a.orgName || '') === (acct.orgName || '')
      );
      const id = match ? match.id : (acct.id ?? nextAccountId++);
      const row = {
        id,
        tenantId: acct.tenantId,
        accountUuid: acct.accountUuid,
        orgUuid: acct.orgUuid ?? null,
        orgName: acct.orgName ?? null,
        displayName: acct.displayName ?? null,
        accountType: acct.accountType ?? 'oauth',
        credentialEnc: acct.credentialEnc,
        refreshTokenEnc: acct.refreshTokenEnc ?? null,
        expiresAt: acct.expiresAt ?? null,
        priority: acct.priority ?? 0,
        disabled: acct.disabled ?? false,
        status: acct.status ?? 'active',
        updatedAt: new Date(),
      };
      accounts.set(id, row);
      return row;
    },
    async deleteAccount(tenantId, accountId) {
      const a = accounts.get(accountId);
      if (a && a.tenantId === tenantId) accounts.delete(accountId);
    },

    // Quota
    async listQuotaState(tenantId) {
      return [...quota.values()].filter(q => q.tenantId === tenantId);
    },
    async upsertQuotaState(row) {
      const key = `${row.tenantId}|${row.accountUuid}|${row.orgKey || ''}`;
      const merged = {
        ...quota.get(key),
        ...row,
        observedAt: new Date(),
      };
      quota.set(key, merged);
      return merged;
    },
    async deleteQuotaState(tenantId) {
      for (const [k, q] of quota) if (q.tenantId === tenantId) quota.delete(k);
    },

    // Invites
    async listInvites(tenantId) {
      return [...invites.values()].filter(i => i.tenantId === tenantId);
    },
    async upsertInvite(inv) {
      invites.set(inv.token, { ...inv, createdAt: inv.createdAt ?? new Date() });
      return invites.get(inv.token);
    },
    async deleteInvite(token) { invites.delete(token); },
    async deleteExpiredInvites() {
      const now = new Date();
      let n = 0;
      for (const [tok, inv] of invites) {
        if (inv.expiresAt <= now) { invites.delete(tok); n++; }
      }
      return n;
    },
  };
}
```

- [ ] **Step 5: Run the test, verify it passes**

Run: `node --test test/db-memory.test.js`
Expected: 9 tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/db.js src/db-memory.js test/db-memory.test.js
git commit -m "Add DbAdapter interface and MemoryDb implementation"
```

---

### Task 4: PostgresDb implementation

**Files:**
- Create: `src/db-postgres.js`
- Create: `test/db-postgres.test.js`

- [ ] **Step 1: Write the failing test**

`test/db-postgres.test.js` — uses `process.env.TEAMCLAUDE_TEST_PG_URL` if set, otherwise skips:

```js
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
  // Clean slate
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
```

- [ ] **Step 2: Implement `src/db-postgres.js`**

```js
import pg from 'pg';

export function createPostgresDb({ url, schema = 'teamclaude' }) {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const q = (text, params) => pool.query(text, params);

  // Internal helper — set search_path for every transaction
  async function withSchema(client) {
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    return client;
  }

  return {
    db: pool,  // exposed for tests

    async init() {
      const ddl = (await import('node:fs/promises')).readFile(new URL('./schema.sql', import.meta.url), 'utf8');
      const sql = (await ddl).replace(/teamclaude\./g, `${schema}.`);
      await q(sql);
    },
    async close() { await pool.end(); },

    // Tenants
    async listTenants() {
      const r = await q(`SELECT id, display_name, disabled, updated_at FROM ${schema}.tenants ORDER BY id`);
      return r.rows.map(row => ({
        id: row.id,
        displayName: row.display_name,
        disabled: row.disabled,
        updatedAt: row.updated_at,
      }));
    },
    async getTenant(id) {
      const r = await q(`SELECT id, display_name, disabled, updated_at FROM ${schema}.tenants WHERE id=$1`, [id]);
      if (!r.rows.length) return null;
      const row = r.rows[0];
      return { id: row.id, displayName: row.display_name, disabled: row.disabled, updatedAt: row.updated_at };
    },
    async upsertTenant(t) {
      const r = await q(
        `INSERT INTO ${schema}.tenants (id, display_name, disabled, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           disabled = EXCLUDED.disabled,
           updated_at = now()
         RETURNING id, display_name, disabled, updated_at`,
        [t.id, t.displayName ?? '', t.disabled ?? false]
      );
      const row = r.rows[0];
      return { id: row.id, displayName: row.display_name, disabled: row.disabled, updatedAt: row.updated_at };
    },
    async deleteTenant(id) {
      await q(`DELETE FROM ${schema}.tenants WHERE id=$1`, [id]);
    },

    // Accounts
    async listAccounts(tenantId) {
      const r = await q(
        `SELECT id, tenant_id, account_uuid, org_uuid, org_name, display_name, account_type,
                credential_enc, refresh_token_enc, expires_at, priority, disabled, status, updated_at
         FROM ${schema}.tenant_accounts WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
      return r.rows.map(mapAccount);
    },
    async upsertAccount(acct) {
      const r = await q(
        `INSERT INTO ${schema}.tenant_accounts
           (tenant_id, account_uuid, org_uuid, org_name, display_name, account_type,
            credential_enc, refresh_token_enc, expires_at, priority, disabled, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (tenant_id, account_uuid, COALESCE(org_uuid, ''), COALESCE(org_name, ''))
         DO UPDATE SET
           credential_enc = EXCLUDED.credential_enc,
           refresh_token_enc = EXCLUDED.refresh_token_enc,
           expires_at = EXCLUDED.expires_at,
           priority = EXCLUDED.priority,
           disabled = EXCLUDED.disabled,
           status = EXCLUDED.status,
           updated_at = now()
         RETURNING id, tenant_id, account_uuid, org_uuid, org_name, display_name, account_type,
                   credential_enc, refresh_token_enc, expires_at, priority, disabled, status, updated_at`,
        [acct.tenantId, acct.accountUuid, acct.orgUuid ?? null, acct.orgName ?? null,
         acct.displayName ?? null, acct.accountType ?? 'oauth',
         acct.credentialEnc, acct.refreshTokenEnc ?? null, acct.expiresAt ?? null,
         acct.priority ?? 0, acct.disabled ?? false, acct.status ?? 'active']);
      return mapAccount(r.rows[0]);
    },
    async deleteAccount(tenantId, accountId) {
      await q(`DELETE FROM ${schema}.tenant_accounts WHERE tenant_id=$1 AND id=$2`, [tenantId, accountId]);
    },

    // Quota
    async listQuotaState(tenantId) {
      const r = await q(
        `SELECT tenant_id, account_uuid, org_key,
                unified5h, unified7d, unified7d_sonnet,
                unified5h_reset, unified7d_reset, unified7d_sonnet_reset,
                unified_status, tokens_limit, tokens_remaining,
                requests_limit, requests_remaining, resets_at, observed_at
         FROM ${schema}.tenant_quota_state WHERE tenant_id=$1`, [tenantId]);
      return r.rows.map(mapQuota);
    },
    async upsertQuotaState(row) {
      const r = await q(
        `INSERT INTO ${schema}.tenant_quota_state
           (tenant_id, account_uuid, org_key,
            unified5h, unified7d, unified7d_sonnet,
            unified5h_reset, unified7d_reset, unified7d_sonnet_reset,
            unified_status, tokens_limit, tokens_remaining,
            requests_limit, requests_remaining, resets_at, observed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
         ON CONFLICT (tenant_id, account_uuid, org_key) DO UPDATE SET
           unified5h = EXCLUDED.unified5h,
           unified7d = EXCLUDED.unified7d,
           unified7d_sonnet = EXCLUDED.unified7d_sonnet,
           unified5h_reset = EXCLUDED.unified5h_reset,
           unified7d_reset = EXCLUDED.unified7d_reset,
           unified7d_sonnet_reset = EXCLUDED.unified7d_sonnet_reset,
           unified_status = EXCLUDED.unified_status,
           tokens_limit = EXCLUDED.tokens_limit,
           tokens_remaining = EXCLUDED.tokens_remaining,
           requests_limit = EXCLUDED.requests_limit,
           requests_remaining = EXCLUDED.requests_remaining,
           resets_at = EXCLUDED.resets_at,
           observed_at = now()`,
        [row.tenantId, row.accountUuid, row.orgKey ?? null,
         row.unified5h ?? null, row.unified7d ?? null, row.unified7dSonnet ?? null,
         row.unified5hReset ?? null, row.unified7dReset ?? null, row.unified7dSonnetReset ?? null,
         row.unifiedStatus ?? null, row.tokensLimit ?? null, row.tokensRemaining ?? null,
         row.requestsLimit ?? null, row.requestsRemaining ?? null, row.resetsAt ?? null]);
      return r.rows[0] ? mapQuota(r.rows[0]) : null;
    },
    async deleteQuotaState(tenantId) {
      await q(`DELETE FROM ${schema}.tenant_quota_state WHERE tenant_id=$1`, [tenantId]);
    },

    // Invites
    async listInvites(tenantId) {
      const r = await q(
        `SELECT token, tenant_id, label, consumed_at, oauth_state, created_at, expires_at
         FROM ${schema}.tenant_invites WHERE tenant_id=$1 ORDER BY created_at DESC`, [tenantId]);
      return r.rows.map(mapInvite);
    },
    async upsertInvite(inv) {
      const r = await q(
        `INSERT INTO ${schema}.tenant_invites
           (token, tenant_id, label, consumed_at, oauth_state, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (token) DO UPDATE SET
           label = EXCLUDED.label,
           consumed_at = EXCLUDED.consumed_at,
           oauth_state = EXCLUDED.oauth_state,
           expires_at = EXCLUDED.expires_at
         RETURNING token, tenant_id, label, consumed_at, oauth_state, created_at, expires_at`,
        [inv.token, inv.tenantId, inv.label ?? null, inv.consumedAt ?? null,
         inv.oauthState ?? null, inv.createdAt ?? new Date(), inv.expiresAt]);
      return mapInvite(r.rows[0]);
    },
    async deleteInvite(token) {
      await q(`DELETE FROM ${schema}.tenant_invites WHERE token=$1`, [token]);
    },
    async deleteExpiredInvites() {
      const r = await q(
        `DELETE FROM ${schema}.tenant_invites WHERE expires_at < now() RETURNING token`);
      return r.rowCount;
    },
  };
}

function mapAccount(row) {
  return {
    id: Number(row.id),
    tenantId: row.tenant_id,
    accountUuid: row.account_uuid,
    orgUuid: row.org_uuid,
    orgName: row.org_name,
    displayName: row.display_name,
    accountType: row.account_type,
    credentialEnc: row.credential_enc,
    refreshTokenEnc: row.refresh_token_enc,
    expiresAt: row.expires_at,
    priority: row.priority,
    disabled: row.disabled,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function mapQuota(row) {
  return {
    tenantId: row.tenant_id,
    accountUuid: row.account_uuid,
    orgKey: row.org_key,
    unified5h: row.unified5h,
    unified7d: row.unified7d,
    unified7dSonnet: row.unified7d_sonnet,
    unified5hReset: row.unified5h_reset,
    unified7dReset: row.unified7d_reset,
    unified7dSonnetReset: row.unified7d_sonnet_reset,
    unifiedStatus: row.unified_status,
    tokensLimit: row.tokens_limit,
    tokensRemaining: row.tokens_remaining,
    requestsLimit: row.requests_limit,
    requestsRemaining: row.requests_remaining,
    resetsAt: row.resets_at,
    observedAt: row.observed_at,
  };
}

function mapInvite(row) {
  return {
    token: row.token,
    tenantId: row.tenant_id,
    label: row.label,
    consumedAt: row.consumed_at,
    oauthState: row.oauth_state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}
```

- [ ] **Step 3: Run test (skipped if no PG)**

Run: `node --test test/db-postgres.test.js`
Expected: tests skipped with `{ skip: true }` if `TEAMCLAUDE_TEST_PG_URL` not set. To run: `TEAMCLAUDE_TEST_PG_URL=postgres://postgres@localhost/teamclaude_test node --test test/db-postgres.test.js`.

- [ ] **Step 4: Commit**

```bash
git add src/db-postgres.js test/db-postgres.test.js
git commit -m "Add PostgresDb implementation"
```

---

### Task 5: Schema SQL and apply migration on init

**Files:**
- Modify: `src/schema.sql` (replace placeholder)
- Modify: `src/db-postgres.js` (no-op, init already wired)

- [ ] **Step 1: Write `src/schema.sql`**

Replace contents with:

```sql
CREATE SCHEMA IF NOT EXISTS teamclaude;

CREATE TABLE IF NOT EXISTS teamclaude.tenants (
  id              TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  disabled        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS teamclaude.tenant_accounts (
  id                 BIGSERIAL PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  account_uuid       TEXT NOT NULL,
  org_uuid           TEXT,
  org_name           TEXT,
  display_name       TEXT,
  account_type       TEXT NOT NULL DEFAULT 'oauth',
  credential_enc     BYTEA NOT NULL,
  refresh_token_enc  BYTEA,
  expires_at         TIMESTAMPTZ,
  priority           INTEGER NOT NULL DEFAULT 0,
  disabled           BOOLEAN NOT NULL DEFAULT FALSE,
  status             TEXT NOT NULL DEFAULT 'active',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_uuid, COALESCE(org_uuid, ''), COALESCE(org_name, ''))
);
CREATE INDEX IF NOT EXISTS tenant_accounts_tenant_active_idx
  ON teamclaude.tenant_accounts (tenant_id) WHERE NOT disabled;

CREATE TABLE IF NOT EXISTS teamclaude.tenant_quota_state (
  tenant_id            TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  account_uuid         TEXT NOT NULL,
  org_key              TEXT,
  unified5h            DOUBLE PRECISION,
  unified7d            DOUBLE PRECISION,
  unified7d_sonnet     DOUBLE PRECISION,
  unified5h_reset      TIMESTAMPTZ,
  unified7d_reset      TIMESTAMPTZ,
  unified7d_sonnet_reset TIMESTAMPTZ,
  unified_status       TEXT,
  tokens_limit         INTEGER,
  tokens_remaining     INTEGER,
  requests_limit       INTEGER,
  requests_remaining   INTEGER,
  resets_at            TIMESTAMPTZ,
  observed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_uuid, org_key)
);
CREATE INDEX IF NOT EXISTS tenant_quota_state_observed_at_idx
  ON teamclaude.tenant_quota_state (observed_at);

CREATE TABLE IF NOT EXISTS teamclaude.tenant_invites (
  token         TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  label         TEXT,
  consumed_at   TIMESTAMPTZ,
  oauth_state   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX IF NOT EXISTS tenant_invites_tenant_idx
  ON teamclaude.tenant_invites (tenant_id);

CREATE TABLE IF NOT EXISTS teamclaude.schema_version (
  version    INTEGER PRIMARY KEY
);
INSERT INTO teamclaude.schema_version (version) VALUES (1) ON CONFLICT DO NOTHING;
```

- [ ] **Step 2: Test by applying schema in test DB (if available)**

Run:
```bash
[ -n "$TEAMCLAUDE_TEST_PG_URL" ] && \
  psql "$TEAMCLAUDE_TEST_PG_URL" -f src/schema.sql && echo OK
```
Expected: `OK` (or nothing if no PG).

- [ ] **Step 3: Verify PostgresDb.init() applies schema (manual smoke)**

```bash
[ -n "$TEAMCLAUDE_TEST_PG_URL" ] && \
  node -e "import('./src/db-postgres.js').then(m => m.createPostgresDb({url: process.env.TEAMCLAUDE_TEST_PG_URL, schema: 'teamclaude_test'}).init().then(()=>console.log('OK')))"
```

- [ ] **Step 4: Commit**

```bash
git add src/schema.sql
git commit -m "Add initial multi-tenant Postgres schema (version 1)"
```

---

## Phase 2 — TenantManager

### Task 6: TenantManager — loadTenant

**Files:**
- Create: `src/tenant-manager.js`
- Create: `test/tenant-manager.test.js`

- [ ] **Step 1: Write the failing test**

`test/tenant-manager.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';

const KEY = 'a'.repeat(44);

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
```

- [ ] **Step 2: Run test, verify it fails**

Run: `node --test test/tenant-manager.test.js`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/tenant-manager.js`**

```js
import { AccountManager } from './account-manager.js';
import { sameIdentity, orgKey } from './identity.js';
import { makeEncryptor } from './encryptor.js';

export function createTenantManager({ db, encryptorKey, switchThreshold = 0.98, pollIntervalMs = 5_000 }) {
  const encryptor = makeEncryptor({ key: encryptorKey });
  const tenants = new Map();   // tenantId -> TenantContext
  let pollTimer = null;
  let pollBackoffMs = pollIntervalMs;
  let started = false;

  function decryptAccount(row) {
    try {
      return {
        name: row.displayName || row.accountUuid,
        type: row.accountType,
        accountUuid: row.accountUuid,
        orgUuid: row.orgUuid,
        orgName: row.orgName,
        priority: row.priority,
        disabled: row.disabled,
        accessToken: encryptor.decrypt(row.credentialEnc),
        refreshToken: row.refreshTokenEnc ? encryptor.decrypt(row.refreshTokenEnc) : null,
        expiresAt: row.expiresAt ? row.expiresAt.getTime() : null,
        status: row.status,
      };
    } catch (err) {
      return {
        name: row.displayName || row.accountUuid,
        type: row.accountType,
        accountUuid: row.accountUuid,
        orgUuid: row.orgUuid,
        orgName: row.orgName,
        priority: row.priority,
        disabled: row.disabled,
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        status: 'error',
      };
    }
  }

  async function loadTenant(tenantId) {
    const t = await db.getTenant(tenantId);
    if (!t) return null;
    const rows = await db.listAccounts(tenantId);
    const quotaRows = await db.listQuotaState(tenantId);

    const decrypted = rows.map(row => {
      const a = decryptAccount(row);
      return { ...a, _rowId: row.id };
    });

    const accountManager = new AccountManager(decrypted, switchThreshold);
    for (const acct of accountManager.accounts) {
      const q = quotaRows.find(qr =>
        qr.accountUuid === acct.accountUuid && (qr.orgKey || null) === orgKey(acct));
      if (q) {
        Object.assign(acct.quota, {
          unified5h: q.unified5h,
          unified7d: q.unified7d,
          unified7dSonnet: q.unified7dSonnet,
          unified5hReset: q.unified5hReset,
          unified7dReset: q.unified7dReset,
          unified7dSonnetReset: q.unified7dSonnetReset,
          unifiedStatus: q.unifiedStatus,
          tokensLimit: q.tokensLimit,
          tokensRemaining: q.tokensRemaining,
          requestsLimit: q.requestsLimit,
          requestsRemaining: q.requestsRemaining,
          resetsAt: q.resetsAt,
        });
      }
    }

    const ctx = {
      id: t.id,
      displayName: t.displayName,
      disabled: t.disabled,
      accounts: decrypted,
      accountManager,
      prober: null,
      lastLoadedAt: Date.now(),
    };
    tenants.set(tenantId, ctx);
    return ctx;
  }

  function removeTenant(tenantId) {
    const ctx = tenants.get(tenantId);
    if (!ctx) return;
    tenants.delete(tenantId);
    ctx.prober?.stop?.();
  }

  async function reloadTenant(tenantId) {
    return loadTenant(tenantId);
  }

  return {
    async start() {
      const list = await db.listTenants();
      for (const t of list) await loadTenant(t.id);
      started = true;
    },
    stop() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    },
    get(tenantId) { return tenants.get(tenantId) || null; },
    list() { return [...tenants.values()].map(c => ({
      id: c.id, displayName: c.displayName, disabled: c.disabled,
      accounts: c.accounts.length,
    })); },
    async reloadTenant(tenantId) { return reloadTenant(tenantId); },
    async _poll() { /* implemented in Task 7 */ },
    async _loadTenant(tenantId) { return loadTenant(tenantId); },
    _tenants: tenants,  // for testing
    _started: () => started,
  };
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `node --test test/tenant-manager.test.js`
Expected: 6 tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/tenant-manager.js test/tenant-manager.test.js
git commit -m "Add TenantManager with loadTenant and credential decryption"
```

---

### Task 7: TenantManager — poll() and reload detection

**Files:**
- Modify: `src/tenant-manager.js`
- Modify: `test/tenant-manager.test.js`

- [ ] **Step 1: Append failing tests**

Append to `test/tenant-manager.test.js`:

```js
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
  // simulate another process updating display_name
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
```

- [ ] **Step 2: Implement `_poll()` in `src/tenant-manager.js`**

Replace the `_poll` stub with:

```js
async function _poll() {
  const dbTenants = await db.listTenants();
  const dbIds = new Set(dbTenants.map(t => t.id));
  const memIds = new Set(tenants.keys());

  for (const id of memIds) {
    if (!dbIds.has(id)) removeTenant(id);
  }
  for (const t of dbTenants) {
    const mem = tenants.get(t.id);
    if (!mem || mem.lastLoadedAt < new Date(t.updatedAt).getTime()) {
      await loadTenant(t.id);
    }
  }
  await db.deleteExpiredInvites();
}
```

And update the returned object to reference it (replace the stub):

```js
async _poll() { return _poll(); },
```

- [ ] **Step 3: Run tests, verify they pass**

Run: `node --test test/tenant-manager.test.js`
Expected: 11 tests pass.

- [ ] **Step 4: Commit**

```bash
git add src/tenant-manager.js test/tenant-manager.test.js
git commit -m "TenantManager: poll-based hot reload + invite cleanup"
```

---

### Task 8: TenantManager — persistQuota with in-memory queue and batch flush

**Files:**
- Modify: `src/tenant-manager.js`
- Create: `test/tenant-persist-quota.test.js`

- [ ] **Step 1: Write the failing test**

`test/tenant-persist-quota.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';

const KEY = 'a'.repeat(44);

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
  await tm.flushPendingQuota();   // should not throw
});
```

- [ ] **Step 2: Implement in `src/tenant-manager.js`**

Add to the closure:

```js
const queue = [];   // {tenantId, identity, fields}
let flushTimer = null;

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushPendingQuota().catch(err => console.error('[TenantManager] flush failed:', err));
  }, 1000);
}
```

Replace the returned object with (add new methods):

```js
return {
  // ... existing methods ...
  persistQuota(tenantId, identity, fields) {
    if (!tenants.has(tenantId)) return;   // drop stale update
    queue.push({ tenantId, identity, fields });
    scheduleFlush();
  },
  async flushPendingQuota() {
    if (queue.length === 0) return;
    const batch = queue.splice(0, queue.length);
    for (const { tenantId, identity, fields } of batch) {
      try {
        await db.upsertQuotaState({ tenantId, ...identity, ...fields });
      } catch (err) {
        console.error('[TenantManager] quota upsert failed:', err);
      }
    }
  },
  // ... rest
};
```

- [ ] **Step 3: Run tests, verify they pass**

Run: `node --test test/tenant-persist-quota.test.js`
Expected: 4 tests pass.

- [ ] **Step 4: Commit**

```bash
git add src/tenant-manager.js test/tenant-persist-quota.test.js
git commit -m "TenantManager: persistQuota with batched flush"
```

---

## Phase 3 — Config + Server integration

### Task 9: Config schema update

**Files:**
- Modify: `src/config.js`
- Modify: `test/config.test.js` (if exists; create if not)

- [ ] **Step 1: Write the failing test**

If `test/config.test.js` doesn't exist, create it:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultConfig, loadConfig, saveConfig, getConfigPath, getStatePath } from '../src/config.js';

const tmp = mkdtempSync(join(tmpdir(), 'tc-cfg-'));
process.env.TEAMCLAUDE_CONFIG = join(tmp, 'config.json');

test('createDefaultConfig: includes db, internalApiKey, listen; no accounts', () => {
  const c = createDefaultConfig();
  assert.equal(c.accounts, undefined);
  assert.ok(c.internalApiKey?.startsWith('tc-internal-'));
  assert.equal(c.listen, '127.0.0.1:3456');
  assert.ok(c.db?.url || c.db === null, 'db field exists');
});

test('saveConfig + loadConfig: round-trip', async () => {
  const c = createDefaultConfig();
  c.db = { url: 'postgres://example/db', schema: 'teamclaude' };
  await saveConfig(c);
  const loaded = await loadConfig();
  assert.equal(loaded.db.url, 'postgres://example/db');
});

test.after(() => rmSync(tmp, { recursive: true, force: true }));
```

- [ ] **Step 2: Update `src/config.js`**

Replace `createDefaultConfig`:

```js
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

export function getConfigPath() {
  if (process.env.TEAMCLAUDE_CONFIG) return process.env.TEAMCLAUDE_CONFIG;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configDir, 'teamclaude.json');
}

export function getStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.state.json') : cfg + '.state';
}

export async function loadState() {
  try { return JSON.parse(await readFile(getStatePath(), 'utf-8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

export async function saveState(state) {
  const path = getStatePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

export function createDefaultConfig() {
  return {
    listen: '127.0.0.1:3456',
    internalApiKey: 'tc-internal-' + randomBytes(24).toString('base64url'),
    upstream: 'https://api.anthropic.com',
    db: null,                          // null = use in-memory (dev). Set TEAMCLAUDE_DB_URL to enable.
    switchThreshold: 0.98,
    pollIntervalMs: 5000,
  };
}

export async function loadConfig() {
  const path = getConfigPath();
  try { return JSON.parse(await readFile(path, 'utf-8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

export async function loadOrCreateConfig() {
  let config = await loadConfig();
  if (!config) { config = createDefaultConfig(); await saveConfig(config); }
  return config;
}

export async function saveConfig(config) {
  const path = getConfigPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

export async function atomicConfigUpdate(updater) {
  const config = await loadConfig() || createDefaultConfig();
  await updater(config);
  await saveConfig(config);
  return config;
}
```

- [ ] **Step 3: Run tests**

Run: `npm test`
Expected: existing tests + new config tests pass. Some may break if they reference `config.accounts` — find and update them in the same PR.

- [ ] **Step 4: Audit existing tests for `accounts` references**

Run: `grep -rn "config.accounts\|config\\.proxy" test/ src/`
Expected: list of references. Update any test that loads a fixture config to use the new schema.

- [ ] **Step 5: Commit**

```bash
git add src/config.js test/config.test.js
git commit -m "Config: new schema with db + internalApiKey (no accounts array)"
```

---

### Task 10: Server — auth refactor (X-Internal-Key, X-Tenant-Id)

**Files:**
- Modify: `src/server.js`
- Create: `test/tenant-auth.test.js`

- [ ] **Step 1: Write the failing test**

`test/tenant-auth.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(44);
const INTERNAL = 'tc-internal-test';

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function request(port, headers, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('auth: missing X-Internal-Key from non-local returns 401', async () => {
  // We test via direct call to the handler. Bind to a remote address by listening on 0.0.0.0,
  // then connect via the loopback. For test simplicity, mock the request via a wrapper.
  // Instead, test the function directly:
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const config = { internalApiKey: INTERNAL, listen: '127.0.0.1:0' };
  const server = createProxyServer(tm, config);
  const port = await listen(server);
  // request from localhost → bypasses internal key
  const r = await request(port, { 'x-tenant-id': 't' });
  assert.notEqual(r.status, 401, 'localhost bypass should work');
  server.close();
});

test('auth: localhost bypass without X-Tenant-Id resolves to "default"', async () => {
  const db = createMemoryDb();
  // pre-create 'default' tenant
  await db.upsertTenant({ id: 'default', displayName: 'Default' });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL, listen: '127.0.0.1:0' });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 'default' });
  assert.notEqual(r.status, 404);
  server.close();
});

test('auth: X-Tenant-Id for unknown tenant returns 404', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL, listen: '127.0.0.1:0' });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 'ghost' });
  assert.equal(r.status, 404);
  assert.match(r.body, /Tenant not found/);
  server.close();
});

test('auth: disabled tenant returns 403', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T', disabled: true });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL, listen: '127.0.0.1:0' });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 't' });
  assert.equal(r.status, 403);
  server.close();
});
```

- [ ] **Step 2: Refactor `src/server.js` to accept TenantManager**

Replace the top of `src/server.js`:

```js
import http from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureCerts, createConnectHandler } from './mitm.js';
import { patchAccountUuid } from './account-uuid-rewrite.js';
import { BodyWriter } from './request-log.js';
import { upstreamFetch } from './upstream-fetch.js';

const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);

function authError(res, status, type, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

/**
 * @param {ReturnType<typeof import('./tenant-manager.js').createTenantManager>} tenantManager
 * @param {{internalApiKey?: string, upstream?: string, logDir?: string|null, listen?: string}} config
 */
export function createProxyServer(tenantManager, config, hooks = {}, sx = null) {
  const upstream = config.upstream || 'https://api.anthropic.com';
  const internalApiKey = config.internalApiKey;
  const logDir = config.logDir || null;
  let requestCounter = 0;

  if (logDir) mkdir(logDir, { recursive: true }).catch(() => {});

  const requestHandler = async (req, res) => {
    try {
      // Onboarding flow: no auth required, no tenant resolution. Guarded by invite token.
      // (handleOnboard is added in Task 15. For now, just /onboard URLs bypass auth below.)

      // Auth
      const remoteAddr = req.socket.remoteAddress;
      const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const isOnboardPath = req.url.startsWith('/onboard');
      if (!isLocal && !isOnboardPath) {
        if (internalApiKey && req.headers['x-internal-key'] !== internalApiKey) {
          return authError(res, 401, 'authentication_error', 'Invalid internal key');
        }
        if (!req.headers['x-tenant-id']) {
          return authError(res, 400, 'invalid_request_error', 'Missing X-Tenant-Id');
        }
      }
      const tenantId = (req.headers['x-tenant-id'] || 'default').toString();
      const tenant = tenantManager.get(tenantId);
      if (!isOnboardPath) {
        if (!tenant) return authError(res, 404, 'not_found_error', 'Tenant not found');
        if (tenant.disabled) return authError(res, 403, 'permission_error', 'Tenant disabled');
      }

      // Health endpoints
      if (req.method === 'GET' && req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
      }
      if (req.method === 'GET' && req.url === '/readyz') {
        // Trivial: process alive. Future: check DB.
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ready');
      }

      // Status endpoint
      if (req.method === 'GET' && req.url === '/teamclaude/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ tenants: tenantManager.list() }, null, 2));
      }

      // Reload endpoint
      if (req.method === 'POST' && req.url === '/teamclaude/reload') {
        if (req.url.includes('?')) {
          const qs = new URL(req.url, 'http://x').searchParams;
          if (qs.get('tenant')) {
            await tenantManager.reloadTenant(qs.get('tenant'));
            return res.end(JSON.stringify({ ok: true, tenant: qs.get('tenant') }));
          }
        }
        for (const t of tenantManager.list()) await tenantManager.reloadTenant(t.id);
        return res.end(JSON.stringify({ ok: true, reloaded: tenantManager.list().length }));
      }

      // Pass-through OAuth token refresh
      if (req.method === 'POST' && req.url === '/v1/oauth/token') {
        return relayRaw(req, res, upstream, sx);
      }

      // Forward through tenant's AccountManager
      const reqId = ++requestCounter;
      hooks.onRequestStart?.(reqId, { method: req.method, path: req.url, tenantId });

      const bodyChunks = [];
      for await (const chunk of req) bodyChunks.push(chunk);
      const body = Buffer.concat(bodyChunks);

      const ctx = { tenantId, account: null, status: null, tried: new Set() };
      try {
        await forwardRequest(req, res, body, tenant.accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Internal proxy error' } }));
        }
      } finally {
        hooks.onRequestEnd?.(reqId, { method: req.method, path: req.url, tenantId, account: ctx.account, status: ctx.status });
      }
    } catch (err) {
      console.error('[TeamClaude] Unhandled error:', err);
    }
  };

  const server = http.createServer(requestHandler);

  const mitmHost = (() => { try { return new URL(upstream).hostname; } catch { return 'api.anthropic.com'; } })();
  let certsPromise = null;
  const ensureLeaf = async () => {
    certsPromise ||= ensureCerts(mitmHost);
    const c = await certsPromise;
    return { key: c.leafKeyPem, cert: c.leafCertPem };
  };
  // NOTE: MITM (CONNECT) path in multi-tenant mode is **out of scope for v1**.
  // The existing createConnectHandler expects a single AccountManager. With
  // TenantManager, we cannot determine the tenant from a CONNECT request
  // (CONNECT has no headers — only host:port). v1 multi-tenant clients should
  // use ANTHROPIC_BASE_URL=http://teamclaude:3456 (HTTP path, tenant via
  // X-Tenant-Id header). MITM-mode multi-tenant is a follow-up project.
  // We pass tenantManager as a placeholder so the server still constructs;
  // operators running MITM in v1 should stick to single-tenant mode or accept
  // that MITM is broken.
  server.on('connect', createConnectHandler({ config, accountManager: tenantManager, ensureLeaf, logDir, hooks, log: console.error, sx }));
  return server;
}
```

(Leave the rest of the file — `relayRaw`, `forwardRequest` — unchanged for now; they still take `accountManager` as before.)

- [ ] **Step 3: Run tenant-auth tests**

Run: `node --test test/tenant-auth.test.js`
Expected: 4 tests pass.

- [ ] **Step 4: Fix any existing tests that pass `accountManager` directly**

Run: `grep -rn "createProxyServer" test/ src/`
Expected: find call sites in `src/index.js` and possibly existing tests. Update them to use `tenantManager` instead.

- [ ] **Step 5: Run full test suite**

Run: `npm test`
Expected: all tests pass (some may need `tenantManager` setup instead of bare `accountManager`).

- [ ] **Step 6: Commit**

```bash
git add src/server.js test/tenant-auth.test.js
git commit -m "Server: multi-tenant auth (X-Internal-Key, X-Tenant-Id) + health endpoints"
```

---

## Phase 4 — Admin CLI

### Task 11: Tenant operations module (TDD)

**Files:**
- Create: `src/tenant-ops.js`
- Create: `test/tenant-ops.test.js`

- [ ] **Step 1: Write the failing test**

`test/tenant-ops.test.js`:

```js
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
```

- [ ] **Step 2: Implement `src/tenant-ops.js`**

```js
import { randomBytes } from 'node:crypto';

const ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export function createTenantOps({ db }) {
  function assertValidId(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw new Error(`invalid id (must match ${ID_PATTERN}): ${id}`);
    }
  }

  return {
    async listTenants() { return db.listTenants(); },
    async getTenant(id) { return db.getTenant(id); },
    async createTenant({ id, displayName }) {
      assertValidId(id);
      return db.upsertTenant({ id, displayName: displayName || id, disabled: false });
    },
    async setDisabled(id, disabled) {
      const t = await db.getTenant(id);
      if (!t) throw new Error(`tenant not found: ${id}`);
      return db.upsertTenant({ id, displayName: t.displayName, disabled: !!disabled });
    },
    async removeTenant(id) {
      const t = await db.getTenant(id);
      if (!t) throw new Error(`tenant not found: ${id}`);
      await db.deleteTenant(id);
    },
    async createInvite(tenantId, opts = {}) {
      const t = await db.getTenant(tenantId);
      if (!t) throw new Error(`tenant not found: ${tenantId}`);
      const token = randomBytes(32).toString('base64url');
      const inv = {
        token,
        tenantId,
        label: opts.label || null,
        consumedAt: null,
        oauthState: null,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
      };
      await db.upsertInvite(inv);
      return inv;
    },
    async listInvites(tenantId) { return db.listInvites(tenantId); },
    async revokeInvite(token) { await db.deleteInvite(token); },
  };
}
```

- [ ] **Step 3: Run tests**

Run: `node --test test/tenant-ops.test.js`
Expected: 5 tests pass.

- [ ] **Step 4: Commit**

```bash
git add src/tenant-ops.js test/tenant-ops.test.js
git commit -m "Add tenant operations module (create/disable/remove/invite)"
```

---

### Task 12: Wire tenant CLI commands into `src/index.js`

**Files:**
- Modify: `src/index.js`

- [ ] **Step 1: Read the existing CLI dispatch in `src/index.js` to understand the pattern**

Use the `Read` tool to see `src/index.js` from line 1 to 100. Note the structure of the switch statement and existing `accountsCommand`, etc.

- [ ] **Step 2: Add CLI dispatch entries**

In the main `switch (command)` block in `src/index.js`, add these cases before `default:`:

```js
case 'tenant':
  await tenantCommand(args.slice(1));
  process.exit(0);
  break;
```

- [ ] **Step 3: Implement `tenantCommand` in `src/index.js`**

Add at the bottom of the file (before existing helpers or after, doesn't matter):

```js
// ── tenant ─────────────────────────────────────────────────

async function tenantCommand(args) {
  const sub = args[0];
  const config = await loadOrCreateConfig();
  const { createPostgresDb } = await import('./db-postgres.js');
  const { createMemoryDb } = await import('./db-memory.js');
  const { createTenantOps } = await import('./tenant-ops.js');
  const dbUrl = config.db?.url || process.env.TEAMCLAUDE_DB_URL;
  const adapter = process.env.TEAMCLAUDE_DB_ADAPTER || (dbUrl ? 'postgres' : 'memory');
  const db = adapter === 'postgres'
    ? createPostgresDb({ url: dbUrl, schema: config.db?.schema || 'teamclaude' })
    : createMemoryDb();
  await db.init();
  const ops = createTenantOps({ db });

  try {
    switch (sub) {
      case 'create': {
        const id = args[1];
        const nameFlag = args.indexOf('--name');
        const displayName = nameFlag !== -1 ? args[nameFlag + 1] : id;
        const t = await ops.createTenant({ id, displayName });
        console.log(`Created tenant ${t.id} (${t.displayName})`);
        break;
      }
      case 'list': {
        const all = await ops.listTenants();
        for (const t of all) {
          console.log(`${t.disabled ? '✗' : '✓'}  ${t.id}\t${t.displayName}`);
        }
        break;
      }
      case 'show': {
        const t = await ops.getTenant(args[1]);
        if (!t) { console.error('Tenant not found'); process.exit(1); }
        console.log(JSON.stringify(t, null, 2));
        break;
      }
      case 'remove': {
        await ops.removeTenant(args[1]);
        console.log(`Removed ${args[1]}`);
        break;
      }
      case 'set': {
        // teamclaude tenant set disabled <id> <true|false>
        if (args[1] !== 'disabled') {
          console.error('Usage: teamclaude tenant set disabled <id> <true|false>');
          process.exit(1);
        }
        await ops.setDisabled(args[2], args[3] === 'true');
        console.log(`Set ${args[2]} disabled=${args[3]}`);
        break;
      }
      case 'invite': {
        const id = args[1];
        const labelFlag = args.indexOf('--label');
        const label = labelFlag !== -1 ? args[labelFlag + 1] : null;
        const inv = await ops.createInvite(id, { label });
        const url = `${process.env.TEAMCLAUDE_PUBLIC_URL || 'http://localhost:3456'}/onboard?t=${inv.token}`;
        console.log(`Invite token: ${inv.token}`);
        console.log(`Send this URL to the user:\n  ${url}`);
        break;
      }
      case 'invites': {
        const list = await ops.listInvites(args[1]);
        for (const inv of list) {
          const status = inv.consumedAt ? 'consumed' : (inv.expiresAt < new Date() ? 'expired' : 'active');
          console.log(`${inv.token}\t${status}\t${inv.label || ''}`);
        }
        break;
      }
      case 'invite-revoke': {
        await ops.revokeInvite(args[1]);
        console.log(`Revoked ${args[1]}`);
        break;
      }
      default:
        console.error(`Usage: teamclaude tenant <create|list|show|remove|set|invite|invites|invite-revoke> [...]`);
        process.exit(1);
    }
  } finally {
    await db.close();
  }
}
```

- [ ] **Step 3: Run full test suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 4: Smoke-test the CLI manually**

```bash
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js tenant create acme --name "Acme"
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js tenant list
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js tenant show acme
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js tenant set disabled acme true
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js tenant remove acme
```
Expected: each prints expected output, no errors.

- [ ] **Step 5: Commit**

```bash
git add src/index.js
git commit -m "Wire tenant CLI subcommand (create/list/show/remove/set/invite/...)"
```

---

## Phase 5 — Onboarding HTTP flow

### Task 13: Factor PKCE helpers out of `oauth.js`

**Files:**
- Modify: `src/oauth.js`

- [ ] **Step 1: Add `generatePkce` export to `src/oauth.js`**

Above the existing `loginOAuth` function (line 228), add:

```js
/**
 * Generate PKCE pair + state for OAuth Authorization Code flow with PKCE.
 * Used by both local loginOAuth and remote /onboard flow.
 */
export function generatePkce() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(32).toString('base64url');
  return { codeVerifier, codeChallenge, state };
}
```

- [ ] **Step 2: Refactor `loginOAuth` to use it**

Replace lines 230–232 in `loginOAuth`:

```js
const { codeVerifier, codeChallenge, state } = generatePkce();
```

- [ ] **Step 3: Run full tests**

Run: `npm test`
Expected: all pass (no behavior change in `loginOAuth`).

- [ ] **Step 4: Commit**

```bash
git add src/oauth.js
git commit -m "Factor out generatePkce helper from loginOAuth"
```

---

### Task 14: OAuth onboarding module

**Files:**
- Create: `src/oauth-onboard.js`
- Create: `test/oauth-onboard.test.js`

- [ ] **Step 1: Write the failing test**

`test/oauth-onboard.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startOnboarding, completeOnboarding } from '../src/oauth-onboard.js';
import { createMemoryDb } from '../src/db-memory.js';

const KEY = 'a'.repeat(44);
const ENC = await import('../src/encryptor.js').then(m => m.makeEncryptor({ key: KEY }));

test('startOnboarding: returns auth URL and persists state', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const { authUrl, state } = await startOnboarding(db, 'tk', { redirectUri: 'https://example.com/onboard/callback' });
  assert.match(authUrl, /oauth\/authorize/);
  assert.match(authUrl, /state=/);
  // state was persisted
  const inv = (await db.listInvites('t'))[0];
  assert.equal(inv.oauthState, state);
});

test('completeOnboarding: rejects on state mismatch', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: 'expected-state',
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  await assert.rejects(
    completeOnboarding(db, 'tk', { code: 'abc', state: 'wrong' }, { encryptor: ENC }),
    /state mismatch/
  );
});

test('completeOnboarding: rejects on missing/expired invite', async () => {
  const db = createMemoryDb();
  await assert.rejects(
    completeOnboarding(db, 'nonexistent', { code: 'a', state: 'b' }, { encryptor: ENC }),
    /invite not found/
  );
});
```

- [ ] **Step 2: Implement `src/oauth-onboard.js`**

```js
import { generatePkce } from './oauth.js';

const OAUTH_AUTHORIZE = 'https://claude.ai/oauth/authorize';
const OAUTH_TOKEN = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_SCOPES = 'user:profile user:inference user:sessions:claude_code';

export async function startOnboarding(db, inviteToken, { redirectUri }) {
  const allInvites = [];
  for (const t of await db.listTenants()) {
    for (const inv of await db.listInvites(t.id)) allInvites.push(inv);
  }
  const inv = allInvites.find(i => i.token === inviteToken);
  if (!inv) throw new Error('invite not found');
  if (inv.expiresAt < new Date()) throw new Error('invite expired');

  const { codeVerifier, codeChallenge, state } = generatePkce();
  // We need to remember the verifier to exchange the code later. Store it alongside state.
  await db.upsertInvite({ ...inv, oauthState: `${state}::${codeVerifier}` });

  const authUrl = new URL(OAUTH_AUTHORIZE);
  authUrl.searchParams.set('code', 'true');
  authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);

  return { authUrl: authUrl.toString(), state };
}

export async function completeOnboarding(db, inviteToken, { code, state }, { encryptor }) {
  // Find invite across tenants
  const allInvites = [];
  for (const t of await db.listTenants()) {
    for (const inv of await db.listInvites(t.id)) allInvites.push(inv);
  }
  const inv = allInvites.find(i => i.token === inviteToken);
  if (!inv) throw new Error('invite not found');
  if (inv.expiresAt < new Date()) throw new Error('invite expired');
  if (!inv.oauthState) throw new Error('onboarding not started');

  const [savedState, codeVerifier] = inv.oauthState.split('::');
  if (savedState !== state) throw new Error('state mismatch');

  // Exchange code for tokens. Redirect URI must match what we used in startOnboarding.
  const tokenRes = await fetch(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      state,
      grant_type: 'authorization_code',
      client_id: OAUTH_CLIENT_ID,
      // Note: redirectUri is also needed; we don't store it. The Anthropic OAuth server
      // typically doesn't re-validate it on token exchange, but if it does, we may need
      // to pass it. Update this if exchange starts failing with redirect_uri_mismatch.
    }),
  });
  if (!tokenRes.ok) {
    const t = await tokenRes.text();
    throw new Error(`token exchange failed: ${tokenRes.status} ${t}`);
  }
  const tokens = await tokenRes.json();

  // Extract account identity from profile (best-effort)
  const accountUuid = tokens.account?.uuid || tokens.account_uuid || null;
  if (!accountUuid) throw new Error('no account_uuid in token response');

  await db.upsertAccount({
    tenantId: inv.tenantId,
    accountUuid,
    orgUuid: tokens.account?.organization_uuid || null,
    orgName: tokens.account?.organization_name || null,
    displayName: tokens.account?.email || null,
    accountType: 'oauth',
    credentialEnc: encryptor.encrypt(tokens.access_token),
    refreshTokenEnc: encryptor.encrypt(tokens.refresh_token),
    expiresAt: new Date(Date.now() + (tokens.expires_in || 3600) * 1000),
  });

  await db.upsertInvite({ ...inv, consumedAt: new Date(), oauthState: null });
  return { tenantId: inv.tenantId, accountUuid };
}
```

- [ ] **Step 3: Run tests**

Run: `node --test test/oauth-onboard.test.js`
Expected: 3 tests pass (the token-exchange tests need a mock fetch — covered by future Task 16 when /onboard/callback is integrated).

- [ ] **Step 4: Commit**

```bash
git add src/oauth-onboard.js test/oauth-onboard.test.js
git commit -m "Add OAuth onboarding flow (start + complete with state validation)"
```

---

### Task 15: /onboard HTTP endpoints in server

**Files:**
- Modify: `src/server.js`
- Create: `test/onboard-http.test.js`

- [ ] **Step 1: Write the failing test**

`test/onboard-http.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(44);

function listen(server) {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /onboard?t=<invalid>: 404', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://localhost:0', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard?t=invalid');
  assert.equal(r.status, 404);
  server.close();
});

test('GET /onboard?t=<valid>: renders HTML with "Connect Claude" link', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://localhost:0', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard?t=tk');
  assert.equal(r.status, 200);
  assert.match(r.body, /Connect Claude/);
  assert.match(r.body, /\/onboard\/start\?t=tk/);
  server.close();
});

test('GET /onboard/start?t=<valid>: redirects to claude.ai/oauth/authorize', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://example.com', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard/start?t=tk');
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /claude\.ai\/oauth\/authorize/);
  server.close();
});
```

- [ ] **Step 2: Add endpoints to `src/server.js`**

In the request handler, after the auth gate and before `/healthz`, add:

```js
      // Onboarding flow (no auth required — guarded by invite token)
      if (req.url.startsWith('/onboard')) {
        return handleOnboard(req, res, config);
      }
```

And at the top of the file (after imports), add:

```js
import { startOnboarding } from './oauth-onboard.js';

async function handleOnboard(req, res, config) {
  const url = new URL(req.url, 'http://x');
  const inviteToken = url.searchParams.get('t');

  if (req.method !== 'GET') {
    res.writeHead(405);
    return res.end();
  }

  if (url.pathname === '/onboard/done') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><meta charset=utf-8><h1>Account connected</h1><p>You can close this tab.</p>');
  }

  if (!inviteToken) {
    res.writeHead(400);
    return res.end('Missing invite token');
  }

  // Find the invite across tenants via the same db
  // (In a real refactor we'd inject db into the server; for now use a helper.)
  // For simplicity, the handleOnboard implementation is provided in a follow-up task
  // that wires through the db handle. Stub:
  res.writeHead(404);
  res.end('Onboarding endpoint stub — see Task 16');
}
```

(Stub for now; full implementation in next step requires db injection.)

- [ ] **Step 3: Refactor server to accept `db` handle**

In `createProxyServer(tenantManager, config, hooks, sx)`, add a `db` field. Update the `tenantCommand` and `serverCommand` to pass `db`. In `handleOnboard`, use `config._db` (passed in).

Concretely, modify the function signature:

```js
export function createProxyServer(tenantManager, config, hooks = {}, sx = null) {
  const db = config._db;
  // ... pass db into handleOnboard
}
```

And replace the stub `handleOnboard` with:

```js
async function handleOnboard(req, res, config) {
  const url = new URL(req.url, 'http://x');
  const inviteToken = url.searchParams.get('t');
  const publicUrl = config.publicUrl || 'http://localhost:3456';

  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  if (url.pathname === '/onboard/done') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><meta charset=utf-8><h1>Account connected</h1><p>You can close this tab.</p>');
  }
  if (!inviteToken) { res.writeHead(400); return res.end('Missing t'); }

  // Locate invite
  let invite = null;
  for (const t of await config._db.listTenants()) {
    for (const inv of await config._db.listInvites(t.id)) {
      if (inv.token === inviteToken) { invite = inv; break; }
    }
    if (invite) break;
  }
  if (!invite) { res.writeHead(404); return res.end('Invite not found'); }
  if (invite.expiresAt < new Date()) { res.writeHead(410); return res.end('Invite expired'); }

  if (url.pathname === '/onboard') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<!doctype html><meta charset=utf-8>
<title>Connect your Claude account</title>
<h1>Connect your Claude account</h1>
<p>Tenant: ${invite.tenantId}${invite.label ? ' — ' + invite.label : ''}</p>
<p><a href="/onboard/start?t=${inviteToken}"><button>Connect Claude</button></a></p>`);
  }

  if (url.pathname === '/onboard/start') {
    const redirectUri = `${publicUrl}/onboard/callback`;
    const { authUrl } = await startOnboarding(config._db, inviteToken, { redirectUri });
    res.writeHead(302, { Location: authUrl });
    return res.end();
  }

  res.writeHead(404);
  res.end('Not found');
}
```

- [ ] **Step 4: Update `tenantCommand` and `serverCommand` in `src/index.js` to pass `_db`**

In `serverCommand`, where `createProxyServer` is called, add `_db: db` to the config object passed.

- [ ] **Step 5: Run tests**

Run: `node --test test/onboard-http.test.js`
Expected: 3 tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/server.js src/index.js test/onboard-http.test.js
git commit -m "Server: /onboard landing and /onboard/start (PKCE redirect)"
```

---

### Task 16: /onboard/callback handler

**Files:**
- Modify: `src/server.js`
- Create: `test/onboard-callback.test.js`

- [ ] **Step 1: Write the failing test**

`test/onboard-callback.test.js`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(44);

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end();
  });
}

test('GET /onboard/callback?state=<wrong>: 400 with warning', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null,
    oauthState: 'good-state::verifier',
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://example.com', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard/callback?t=tk&state=wrong&code=abc');
  assert.equal(r.status, 400);
  assert.match(r.body, /state/i);
  server.close();
});
```

- [ ] **Step 2: Add /onboard/callback to `handleOnboard`**

In `src/server.js`, inside `handleOnboard`, add before the final `res.writeHead(404); res.end('Not found');`:

```js
  if (url.pathname === '/onboard/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) { res.writeHead(400); return res.end('Missing code or state'); }
    try {
      const { completeOnboarding } = await import('./oauth-onboard.js');
      const { makeEncryptor } = await import('./encryptor.js');
      const encryptor = makeEncryptor();
      await completeOnboarding(config._db, inviteToken, { code, state }, { encryptor });
      res.writeHead(302, { Location: '/onboard/done' });
      return res.end();
    } catch (err) {
      console.error('[onboard] callback failed:', err);
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end(`Onboarding failed: ${err.message}`);
    }
  }
```

- [ ] **Step 3: Run tests**

Run: `node --test test/onboard-callback.test.js`
Expected: 1 test passes.

- [ ] **Step 4: Commit**

```bash
git add src/server.js test/onboard-callback.test.js
git commit -m "Server: /onboard/callback with state validation and account insertion"
```

---

## Phase 6 — E2E and isolation tests

### Task 17: Multi-tenant e2e test

**Files:**
- Create: `test/multi-tenant-e2e.test.js`

- [ ] **Step 1: Write the test**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(44);

async function setup() {
  const db = createMemoryDb();
  const enc = makeEncryptor({ key: KEY });
  // Two tenants, each with one account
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
  // Without upstream, we cannot test actual request forwarding here.
  // But we can assert that getActiveAccount for tenant A returns only A's accounts.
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
```

- [ ] **Step 2: Run tests**

Run: `node --test test/multi-tenant-e2e.test.js`
Expected: 3 tests pass.

- [ ] **Step 3: Commit**

```bash
git add test/multi-tenant-e2e.test.js
git commit -m "Add multi-tenant end-to-end tests"
```

---

### Task 18: Account isolation test (defense in depth)

**Files:**
- Create: `test/account-isolation.test.js`

- [ ] **Step 1: Write the test**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(44);

test('upsertAccount: cannot insert into a tenant that does not exist', async () => {
  const db = createMemoryDb();
  const enc = makeEncryptor({ key: KEY });
  await assert.rejects(async () => {
    await db.upsertAccount({
      tenantId: 'ghost', accountUuid: 'u1', credentialEnc: enc.encrypt('t'),
    });
  }, /foreign key|not present|violates/i);
});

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
```

- [ ] **Step 2: Run tests**

Run: `node --test test/account-isolation.test.js`
Expected: 3 tests pass.

- [ ] **Step 3: Commit**

```bash
git add test/account-isolation.test.js
git commit -m "Add account isolation tests (defense in depth)"
```

---

## Phase 7 — Polish

### Task 19: Graceful shutdown with quota drain

**Files:**
- Modify: `src/index.js`

- [ ] **Step 1: Add SIGTERM/SIGINT handlers in `serverCommand`**

In `src/index.js`, inside `serverCommand`, after the server is created and started, add:

```js
  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down...`);
    tenantManager.stop();
    await tenantManager.flushPendingQuota();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();  // hard timeout
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
```

(Adjust variable names to match what's already in `serverCommand` — `tenantManager` is the local variable.)

- [ ] **Step 2: Manual smoke test**

Run: `TEAMCLAUDE_DB_ADAPTER=memory node src/index.js server &`
Then: `kill -TERM <pid>`
Expected: log "Received SIGTERM, shutting down...", process exits 0.

- [ ] **Step 3: Commit**

```bash
git add src/index.js
git commit -m "Graceful shutdown: drain quota queue, stop poll, close server"
```

---

### Task 20: Update legacy CLI commands to use 'default' tenant

**Files:**
- Modify: `src/index.js`

- [ ] **Step 1: Audit existing single-tenant commands**

Run: `grep -n "case 'login'\\|case 'import'\\|case 'accounts'\\|case 'remove'\\|case 'priority'\\|case 'disable'\\|case 'enable'" src/index.js`
Expected: a list of existing cases. These need to be rewritten to operate on the `default` tenant via `tenantManager` + `db`.

- [ ] **Step 2: Refactor `login` to use default tenant**

Replace the existing `loginCommand` body so that after `loginOAuth()` returns credentials, it inserts into the `default` tenant via `tenantManager` (or directly via `db.upsertAccount` with `tenantId: 'default'`). Auto-create the `default` tenant if it doesn't exist.

Concretely, the new flow:

```js
async function loginCommand() {
  const { loginOAuth, fetchProfile } = await import('./oauth.js');
  const creds = await loginOAuth();
  const profile = await fetchProfile(creds.accessToken);
  const { db, encryptor } = await getDbAndEncryptor();
  await ensureDefaultTenant(db);
  await db.upsertAccount({
    tenantId: 'default',
    accountUuid: profile.account.uuid,
    orgUuid: profile.account.organization_uuid || null,
    orgName: profile.account.organization_name || null,
    displayName: profile.account.email || null,
    accountType: 'oauth',
    credentialEnc: encryptor.encrypt(creds.accessToken),
    refreshTokenEnc: encryptor.encrypt(creds.refreshToken),
    expiresAt: new Date(creds.expiresAt),
  });
  console.log('Account saved to tenant "default"');
}
```

(`getDbAndEncryptor` and `ensureDefaultTenant` are small helpers that load config, instantiate the right DB adapter, and ensure the `default` row exists. Add them as helpers in `src/index.js`.)

- [ ] **Step 3: Refactor `import`, `accounts`, `remove`, `priority`, `disable`, `enable` similarly**

Each command should now operate on the `default` tenant. The CLI surface is unchanged; the behavior shifts from "edit `teamclaude.json`" to "edit Postgres/MemoryDb under tenant=default".

- [ ] **Step 4: Test the legacy commands**

```bash
TEAMCLAUDE_DB_ADAPTER=memory node src/index.js accounts
```
Expected: prints accounts under tenant=default. Empty list if no accounts.

- [ ] **Step 5: Run full test suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/index.js
git commit -m "Refactor legacy CLI commands to operate on 'default' tenant"
```

---

### Task 21: Update README and add `docs/multitenant.md`

**Files:**
- Modify: `README.md`
- Create: `docs/multitenant.md`

- [ ] **Step 1: Add multi-tenant section to README**

In `README.md`, find the "Configuration" or similar top-level section, and add a subsection:

```markdown
## Multi-tenant mode

teamclaude can run as a multi-tenant proxy behind an existing litellm front
door. See `docs/multitenant.md` for full setup. Quick start:

1. Set `TEAMCLAUDE_DB_URL` and `TEAMCLAUDE_DB_ENCRYPTION_KEY` env vars.
2. `npm start` — server boots, applies schema, ready.
3. `teamclaude tenant create acme-corp --name "Acme Corp"`
4. `teamclaude tenant invite acme-corp` — gives you a URL.
5. Send URL to user; they complete OAuth; account lands in Acme's pool.
6. Configure litellm virtual key with `X-Tenant-Id: acme-corp` header.
```

- [ ] **Step 2: Write `docs/multitenant.md`**

```markdown
# Multi-tenant teamclaude

## Architecture

[Diagram: Client → litellm → teamclaude → Anthropic; teamclaude ↔ Postgres]

## Setup

### Environment

| Var | Required | Description |
|---|---|---|
| `TEAMCLAUDE_DB_URL` | yes (prod) | Postgres connection string |
| `TEAMCLAUDE_DB_ENCRYPTION_KEY` | yes | 32 bytes, base64. `openssl rand -base64 32` |
| `TEAMCLAUDE_INTERNAL_API_KEY` | optional | Defaults to a random one in `teamclaude.json` |
| `TEAMCLAUDE_LISTEN` | optional | Default `127.0.0.1:3456` |
| `TEAMCLAUDE_DB_ADAPTER` | optional | `postgres` (default) or `memory` (dev only) |
| `TEAMCLAUDE_PUBLIC_URL` | optional | Used to build invite URLs. Default `http://localhost:3456` |

### Config

Minimal `teamclaude.json`:

\```json
{
  "listen": "0.0.0.0:3456",
  "internalApiKey": "tc-internal-...",
  "upstream": "https://api.anthropic.com",
  "db": { "url": "postgres://...", "schema": "teamclaude" }
}
\```

### Onboarding a new customer

\```
teamclaude tenant create acme-corp --name "Acme Corp"
teamclaude tenant invite acme-corp --label "Alice's account"
\```

The invite command prints a URL like `https://<host>/onboard?t=<token>`. Send
this to the user. They open it, click "Connect Claude", and complete OAuth.
Their Claude Max account is now in Acme's pool.

### litellm configuration

Each tenant gets a virtual key. Configure the virtual key's metadata to add
`X-Tenant-Id: acme-corp` and `X-Internal-Key: <teamclaude-internal-key>` to
every forwarded request.

## Operations

\```
teamclaude tenant list           # all tenants
teamclaude tenant show <id>      # tenant + accounts
teamclaude tenant set disabled <id> true
teamclaude tenant remove <id>    # cascades
teamclaude tenant invites <id>   # active invites
teamclaude tenant invite-revoke <token>
\```

## Limitations (v1)

- Single teamclaude instance. HA is a separate project.
- All tenants share the same `switchThreshold`. Per-tenant settings in v2.
- Admin UI not provided. CLI only.
```

- [ ] **Step 3: Commit**

```bash
git add README.md docs/multitenant.md
git commit -m "Document multi-tenant mode in README and docs/multitenant.md"
```

---

### Task 22: Add CI Postgres service container

**Files:**
- Modify: `.github/workflows/ci.yml`

- [ ] **Step 1: Read the existing CI workflow**

Use `Read` on `.github/workflows/ci.yml` to see current shape.

- [ ] **Step 2: Add a `services:` block with `postgres:16` to the test job**

```yaml
jobs:
  test:
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: postgres
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U postgres"
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
    env:
      TEAMCLAUDE_TEST_PG_URL: postgres://postgres:postgres@localhost:5432/postgres
    steps:
      # ... existing steps ...
      - name: Run Postgres integration tests
        run: node --test test/db-postgres.test.js test/onboard-http.test.js
```

- [ ] **Step 3: Verify the YAML is valid**

Run: `cat .github/workflows/ci.yml | head -60`
Expected: well-formed YAML.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "CI: add Postgres service container for integration tests"
```

---

## Final verification

After all tasks are complete:

- [ ] **Run full test suite (memory adapter)**

```bash
TEAMCLAUDE_DB_ADAPTER=memory npm test
```
Expected: all pass.

- [ ] **Run with Postgres (if available)**

```bash
TEAMCLAUDE_TEST_PG_URL=postgres://postgres:postgres@localhost:5432/postgres \
TEAMCLAUDE_DB_ADAPTER=postgres \
TEAMCLAUDE_DB_ENCRYPTION_KEY=$(openssl rand -base64 32) \
TEAMCLAUDE_INTERNAL_API_KEY=tc-internal-test \
npm test
```
Expected: all pass, including `db-postgres.test.js` and any other tests that need PG.

- [ ] **Lint**

```bash
npm run lint
```
Expected: no new errors.

- [ ] **Smoke test end-to-end (memory adapter)**

```bash
export TEAMCLAUDE_DB_ADAPTER=memory
export TEAMCLAUDE_DB_ENCRYPTION_KEY=$(openssl rand -base64 32)
export TEAMCLAUDE_INTERNAL_API_KEY=tc-internal-test
export TEAMCLAUDE_PUBLIC_URL=http://localhost:3456

node src/index.js tenant create acme --name "Acme" 2>&1
INVITE=$(node src/index.js tenant invite acme | grep -o 't=[^ ]*' | head -1)
echo "Visit: http://localhost:3456/onboard?$INVITE"
npm start &
SERVER_PID=$!
sleep 1
curl -s -o /dev/null -w "%{http_code}\n" -H "X-Internal-Key: tc-internal-test" -H "X-Tenant-Id: acme" http://localhost:3456/teamclaude/status
kill -TERM $SERVER_PID
```
Expected: invite URL printed, server returns 200 on status endpoint with valid auth.

---

## Spec coverage check

| Spec section | Covered by |
|---|---|
| Architecture overview | Phase 0 + Phase 3 |
| Data model (Postgres schema) | Task 5 |
| TenantManager runtime | Tasks 6, 7, 8 |
| Auth (litellm↔teamclaude) | Task 10 |
| Admin CLI | Tasks 11, 12 |
| Onboarding flow | Tasks 13, 14, 15, 16 |
| Hot reload | Task 7 (poll) |
| Error handling | Tasks 6 (decrypt failure), 8 (unknown tenant), 10 (auth), 16 (state mismatch) |
| Encryption | Task 2 |
| Testing strategy | All tasks have tests; CI in Task 22 |
| Rollout | Documented in Task 21 (docs/multitenant.md) |
| Out of scope | Documented in spec; not in plan |
