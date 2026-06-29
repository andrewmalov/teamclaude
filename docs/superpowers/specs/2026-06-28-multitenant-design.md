# Multi-tenant teamclaude — Design

**Date:** 2026-06-28
**Status:** Approved (pending user review of this doc)

## Goal

Turn teamclaude from a single-tenant CLI proxy into a multi-tenant SaaS backend that sits behind an existing **litellm** front door. Customers bring their own Claude accounts (BYO); the service multiplexes them per tenant and presents a single Anthropic-compatible endpoint to litellm.

**Why now:** moving from a single-team CLI utility to a hosted product with many customers, each needing their own Claude-account pool, their own API credentials, and isolated quota tracking.

## Non-goals

- Migration of existing single-tenant users — there are no existing users.
- Multi-instance HA / horizontal scaling of teamclaude — single instance only; scale-up is a separate project.
- Per-tenant budgets, rate-limits, virtual keys — handled by litellm.
- Admin UI — CLI only (`teamclaude tenant *`).
- Per-tenant `switchThreshold`, `quotaProbeSeconds` — global config for now.
- Audit log, observability dashboards — out of scope for v1.
- Support for OpenAI / other providers — Claude-only.

## Architecture overview

```
Client (Claude Code or app)
  ↓ Authorization: Bearer sk-litellm-<...>
litellm (existing front door)
  • virtual-key validation, per-tenant budget / rate-limit
  • rewrites headers, adds:
      X-Internal-Key: tc-internal-shared
      X-Tenant-Id: <id>
  ↓ (private network, plain HTTP)
teamclaude (single instance)
  • validates X-Internal-Key
  • resolves X-Tenant-Id → TenantContext
  • forwards request using that tenant's account pool
  • records quota from upstream response headers
  ↓
Postgres (existing, shared with litellm)
  schema `teamclaude`:
    tenants, tenant_accounts, tenant_quota_state,
    tenant_invites, schema_version
```

**Trust boundaries:**
1. Internet → litellm: TLS, OAuth / virtual keys.
2. litellm ↔ teamclaude: private network + shared `internalApiKey`. No HMAC, no mTLS — the network is the trust boundary.
3. teamclaude ↔ Postgres: private network, password-protected URL.
4. teamclaude → Anthropic: same as today (HTTPS, MITM proxy or ANTHROPIC_BASE_URL).

## Data model

All tables live in schema `teamclaude` in the existing Postgres. Credentials are stored encrypted at rest using AES-256-GCM (`node:crypto`) with a key from `TEAMCLAUDE_DB_ENCRYPTION_KEY`.

```sql
CREATE SCHEMA IF NOT EXISTS teamclaude;

CREATE TABLE teamclaude.tenants (
  id              TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  disabled        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE teamclaude.tenant_accounts (
  id              BIGSERIAL PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  account_uuid    TEXT NOT NULL,
  org_uuid        TEXT,
  org_name        TEXT,
  display_name    TEXT,
  account_type    TEXT NOT NULL,           -- 'oauth' | 'api-key'
  credential_enc  BYTEA NOT NULL,          -- AES-256-GCM(plaintext, key)
  refresh_token_enc BYTEA,
  expires_at      TIMESTAMPTZ,
  priority        INTEGER NOT NULL DEFAULT 0,
  disabled        BOOLEAN NOT NULL DEFAULT FALSE,
  status          TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'error'
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_uuid, COALESCE(org_uuid, ''), COALESCE(org_name, ''))
);
CREATE INDEX ON teamclaude.tenant_accounts (tenant_id) WHERE NOT disabled;

CREATE TABLE teamclaude.tenant_quota_state (
  tenant_id       TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  account_uuid    TEXT NOT NULL,
  org_key         TEXT,
  unified5h           DOUBLE PRECISION,
  unified7d           DOUBLE PRECISION,
  unified7d_sonnet    DOUBLE PRECISION,
  unified5h_reset     TIMESTAMPTZ,
  unified7d_reset     TIMESTAMPTZ,
  unified7d_sonnet_reset TIMESTAMPTZ,
  unified_status      TEXT,
  tokens_limit        INTEGER,
  tokens_remaining    INTEGER,
  requests_limit      INTEGER,
  requests_remaining  INTEGER,
  resets_at           TIMESTAMPTZ,
  observed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_uuid, org_key)
);
CREATE INDEX ON teamclaude.tenant_quota_state (observed_at);

CREATE TABLE teamclaude.tenant_invites (
  token           TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES teamclaude.tenants(id) ON DELETE CASCADE,
  label           TEXT,
  consumed_at     TIMESTAMPTZ,
  oauth_state     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX ON teamclaude.tenant_invites (tenant_id);

CREATE TABLE teamclaude.schema_version (
  version         INTEGER PRIMARY KEY
);
INSERT INTO teamclaude.schema_version (version) VALUES (1);
```

**Identity:** `(account_uuid, org_uuid, org_name)` matches the existing `identity.js` helpers — `sameIdentity`, `orgKey`. Existing account-equivalence semantics are preserved.

**Disabled semantics:** `tenants.disabled` halts request routing (returns 403). `tenant_accounts.disabled` removes the account from its pool's rotation but preserves history. `tenant_accounts.status = 'error'` is reserved for auth-rejection (400/401/403) — transient network errors do not mark an account as error.

## TenantManager runtime

`TenantManager` is a thin wrapper around per-tenant `AccountManager` instances. The existing `AccountManager` class is reused unchanged — one instance per tenant, owning its own account list, quota state, probing, and token-refresh coalescing.

```js
class TenantManager {
  constructor(db, config)
  async start()                  // initial load + start polling
  get(tenantId)                  // TenantContext | null
  list()                         // for /teamclaude/status
  async reloadTenant(tenantId)
  async poll()                   // 5-second background diff
  async persistQuota(tenantId, identity, fields)  // in-memory queue → batch flush
  async flushPendingQuota()
}
```

```js
TenantContext {
  id, displayName, disabled,
  accounts: AccountEntry[],          // decrypted, fed to AccountManager constructor
  accountManager: AccountManager,    // per-tenant rotation + refresh
  prober: Prober | null,             // opt-in per-tenant background quota probe
  lastLoadedAt,
}
```

**Atomic reload:** when a tenant changes (new account added, account disabled, credentials refreshed), build a new `TenantContext` and replace the map entry. In-flight requests hold a reference to the old context until they finish; new requests use the new one. Stale quota updates from finished in-flight requests on a now-removed tenant are dropped by `persistQuota`.

**Quota persistence:** after each request, the server enqueues a quota delta in an in-memory queue. A flush loop (1s interval or batch size 50) writes them in a single `INSERT ... ON CONFLICT DO UPDATE` statement. This keeps the hot path free of DB I/O.

**Prober:** v1 keeps the existing global `config.quotaProbeSeconds` (CLI `probe 300`). Per-tenant `quotaProbeSeconds` is a v2 concern (open question 4). Default off.

## Auth between litellm ↔ teamclaude

```js
const isLocal = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

if (!isLocal) {
  if (req.headers['x-internal-key'] !== config.internalApiKey)
    return 401 invalid internal key
  if (!req.headers['x-tenant-id'])
    return 400 missing X-Tenant-Id
}

const tenantId = req.headers['x-tenant-id'] || 'default';
const tenant = tenantManager.get(tenantId);
if (!tenant)         return 404 tenant not found
if (tenant.disabled) return 403 tenant disabled
// proceed with tenant.accountManager
```

**Localhost bypass** is preserved for `teamclaude run`, admin CLI, and tests. In multi-tenant mode, localhost requests without `X-Tenant-Id` resolve to the `default` tenant (auto-created on first use, same semantics as today's single-tenant mode).

**Response format** matches Anthropic's error envelope so litellm can parse uniformly:

| Scenario | Status | Body |
|---|---|---|
| Internal key mismatch | 401 | `{"type":"error","error":{"type":"authentication_error","message":"Invalid internal key"}}` |
| Missing X-Tenant-Id (network) | 400 | `{"type":"error","error":{"type":"invalid_request_error","message":"Missing X-Tenant-Id"}}` |
| Tenant not found | 404 | `{"type":"error","error":{"type":"not_found_error","message":"Tenant not found"}}` |
| Tenant disabled | 403 | `{"type":"error","error":{"type":"permission_error","message":"Tenant disabled"}}` |

## Admin CLI & onboarding flow

### CLI surface (new)

```bash
teamclaude tenant create <id> [--name <display>]
teamclaude tenant list
teamclaude tenant show <id>
teamclaude tenant invite <id> [--label <text>]
teamclaude tenant invites <id>
teamclaude tenant invite-revoke <token>
teamclaude tenant set disabled <id> <true|false>
teamclaude tenant remove <id>
```

Legacy commands (`login`, `import`, `accounts`, `remove`, `priority`, `disable`, `enable`) remain as sugar for the `default` tenant. This keeps single-tenant developer workflows working.

For API-key accounts (which can't be obtained via OAuth), the operator uses `teamclaude tenant add-api-key <tenant-id>`, which prompts for (or reads from stdin) the raw Anthropic API key, encrypts it, and inserts it under the given tenant. This command is in scope for v1 but is documented separately from the OAuth invite flow because the flow is different (no browser, no callback).

### Onboarding flow

1. Operator runs `teamclaude tenant create acme-corp --name "Acme Corp"`.
2. Operator runs `teamclaude tenant invite acme-corp --label "Alice's account"`. CLI prints `https://<host>/onboard?t=<token>`.
3. Operator sends URL to the user (email, Slack, etc.).
4. User opens URL → simple HTML page → "Connect Claude" button.
5. teamclaude starts PKCE flow with `claude.ai/oauth/authorize`, stores `state` in `tenant_invites.oauth_state`, redirects user to Anthropic.
6. Anthropic redirects to `/onboard/callback?code=...&state=...`.
7. teamclaude validates `state`, looks up tenant, exchanges code for tokens, encrypts, INSERTs into `tenant_accounts`, marks invite consumed.
8. Background poll picks up the new tenant account within 5 seconds.

### Onboarding HTTP endpoints (added to `server.js`)

| Method + Path | Purpose |
|---|---|
| `GET /onboard?t=<token>` | Render minimal HTML with "Connect Claude" button |
| `GET /onboard/start?t=<token>` | Begin PKCE: persist state, redirect to Anthropic |
| `GET /onboard/callback?code=...&state=...` | Complete OAuth, persist account |
| `GET /onboard/done` | Success page |

These endpoints do **not** require `X-Internal-Key` — they are public onboarding, guarded by the one-time token. They must be reachable from the user's browser, which means teamclaude must be exposed via TLS (reverse proxy) — documented in rollout.

## Hot reload

```js
async poll() {
  const dbTenants = await this.db.listTenants();
  const dbIds = new Set(dbTenants.map(t => t.id));

  for (const id of this.tenants.keys())
    if (!dbIds.has(id)) this.removeTenant(id);

  for (const t of dbTenants) {
    const mem = this.tenants.get(t.id);
    if (!mem || mem.lastLoadedAt < t.updated_at) await this.loadTenant(t.id);
  }
}
```

- Interval: `config.pollIntervalMs`, default 5000ms.
- Lightweight: only `SELECT id, display_name, disabled, updated_at FROM tenants` each tick (~200 rows for the target scale).
- Triggered reload: `tenant create`/`remove`/`invite` CLI commands call `POST /teamclaude/reload?tenant=<id>` for immediate pickup.
- Triggered reload also fires when an account's `ensureTokenFresh` writes new credentials to the DB.
- DB write triggers (`UPDATE tenant_accounts SET updated_at = now()`) are added via Postgres trigger so poll can detect changes.

**Why polling over LISTEN/NOTIFY:** LISTEN/NOTIFY needs persistent connections and reconnect handling. At 200 tenants / 5s / 200-row queries, the load is negligible (~40 qps) — far below the proxy's main traffic. Simpler wins.

## Error handling

| Scenario | Behavior |
|---|---|
| DB unavailable at start | teamclaude exits non-zero with a clear log message. No DB → no tenants → no point serving. |
| DB down at runtime | Requests continue with stale in-memory state. `persistQuota` failures are logged and dropped (eventual consistency acceptable). Poll backs off (5s → 60s, exponential). New tenants aren't picked up; existing tenants keep working. |
| Tenant removed mid-request | Request finishes on the old `AccountManager`. `persistQuota` drops updates for unknown tenants. |
| Account pool exhausted | 529 (preserves today's behavior). |
| Account gets 401/403 from upstream | `status='error'`, removed from rotation, persisted to DB. Operator can re-enable via admin CLI. |
| `TEAMCLAUDE_DB_ENCRYPTION_KEY` lost | All credentials unreadable. Accounts marked `status='error'`. teamclaude refuses to start if it can't decrypt a credential on load. |
| Corrupted `credential_enc` blob | Treated as auth-error; account disabled, logged with `account_id`. |
| Expired invite | Detected by background poll; expired invites are deleted. |
| Onboarding `state` mismatch | 400 with warning log (potential CSRF). |
| SIGTERM | Stop poll timer, stop all probers, drain pending quota queue, close HTTP server. |

**Logging:** structured JSON with `tenantId` context — `log.info({ tenantId, accountUuid, status, ms }, 'forwarded')`. Concrete library (`pino` vs. hand-rolled) decided at implementation time.

## Encryption

`src/encryptor.js` exposes:

```js
function makeEncryptor() {
  const key = requireEnv('TEAMCLAUDE_DB_ENCRYPTION_KEY');   // 32 bytes base64
  return {
    encrypt(plain) { return aesGcmEncrypt(plain, key); },
    decrypt(blob)  { return aesGcmDecrypt(blob, key); },
  };
}
```

AES-256-GCM via `node:crypto` (built-in). Both `PostgresDb` and `MemoryDb` use the same encryptor; tests therefore exercise the same encryption path as production. No `pgcrypto` extension required — the cipher is applied on the Node side before storage.

**Key handling:**
- Key is supplied via env var only. Never written to config files, never logged.
- On first start, if `TEAMCLAUDE_DB_ENCRYPTION_KEY` is missing, teamclaude refuses to start with a clear message.
- Key rotation is out of scope for v1 (would require versioning ciphertexts with a key id).

## Testing strategy

**`DbAdapter` interface** abstracts storage with two implementations:

- `PostgresDb` — production, uses native `pg` driver.
- `MemoryDb` — tests, `Map<key, value>` underneath, identical API surface.

`process.env.TEAMCLAUDE_DB_ADAPTER` selects at runtime: `postgres` (default, prod) or `memory` (dev/tests). One new runtime dep: `pg`.

**Test suites added under `test/`:**

| File | Coverage | Infra |
|---|---|---|
| `tenant-manager.test.js` | CRUD, polling, atomic reload, removed-tenant handling | MemoryDb |
| `tenant-auth.test.js` | X-Internal-Key, X-Tenant-Id lookup, localhost bypass | MemoryDb, mock HTTP |
| `tenant-oauth.test.js` | `/onboard/start` → callback → INSERT, state validation, expired invite | MemoryDb, mock Anthropic OAuth |
| `tenant-persist-quota.test.js` | Flush queue, batching, graceful shutdown drain | MemoryDb |
| `encryption.test.js` | Encrypt/decrypt round-trip, env-key loading | unit |
| `multi-tenant-e2e.test.js` | 3 tenants, distinct pools, isolated quota, no cross-tenant leakage | MemoryDb |
| `account-isolation.test.js` | Tenant A's account never used for tenant B's request, even with crafted payloads | unit |

**CI:** existing `ci.yml` adds a `postgres:16` service container to one job for integration tests. Most tests remain MemoryDb-based and stay fast.

**Local-dev without Postgres:** `TEAMCLAUDE_DB_ADAPTER=memory teamclaude server` runs against MemoryDb — useful for dev / debugging / onboarding new contributors.

## Rollout

**Stage 0 — prep:** create `teamclaude` schema in existing Postgres; generate and store `TEAMCLAUDE_INTERNAL_API_KEY` and `TEAMCLAUDE_DB_ENCRYPTION_KEY` in secret manager; deploy teamclaude with minimal config; verify `/teamclaude/status` returns empty tenants.

**Stage 1 — pilot with one customer:** create one tenant, complete one invite flow, set up corresponding litellm virtual key, observe for several days.

**Stage 2 — rollout:** add tenants one at a time via `tenant create` + invite. Update README and add `docs/multitenant.md` with admin instructions.

**Health endpoints:**
- `GET /healthz` — always 200 while process is alive.
- `GET /readyz` — 200 if DB is reachable and recent poll succeeded; used by K8s readiness probe.

**Docker:** multi-stage build (existing pattern in `.github/workflows/publish.yml`). Env vars: `TEAMCLAUDE_INTERNAL_API_KEY`, `TEAMCLAUDE_DB_ENCRYPTION_KEY`, `TEAMCLAUDE_DB_URL`, `TEAMCLAUDE_DB_ADAPTER`, `TEAMCLAUDE_LISTEN`. Healthcheck via `/readyz`.

## Risks

| Risk | Mitigation |
|---|---|
| Encryption key lost → all accounts dead | Document "store in secret manager"; on startup warn if key matches a known-default. |
| Postgres down → quota updates lost | Eventual consistency acceptable; quota re-learns in 1–2 requests after recovery. |
| Single teamclaude instance crashes → no proxy | Acceptable for pilot. Add HA (second instance + LB) in a follow-up project. |
| One tenant floods teamclaude | litellm rate-limits per virtual key. teamclaude does not add per-tenant limits in v1. |
| Operator creates tenant but forgets litellm virtual key | Easy to detect via `/teamclaude/status` (tenant listed, traffic=0). No harm done. |
| Misconfigured upstream | Logged; litellm retry policy mitigates user impact. |

## Open questions

These can be resolved during implementation without blocking the spec:

1. **Tenant-id format:** slug-style (`acme-corp`) or UUID? Recommend slug with auto-generation fallback.
2. **OAuth state storage:** in `tenant_invites.oauth_state` (TEXT) vs. separate `tenant_invite_sessions` table. Recommend the inline column for simplicity at this scale.
3. **`/teamclaude/status` detail level per tenant:** minimal (`id, accounts, last_seen`) vs. extended (per-account quota). Decide at implementation, mind the localhost guard to avoid leaking internal state.
4. **Per-tenant `quotaProbeSeconds`:** column on `tenants` vs. separate `tenant_settings` table. Decide when the need arises; v1 keeps it global.