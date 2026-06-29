# Multi-tenant teamclaude

## Architecture

```
Client (Claude Code or app)
  ↓ Authorization: Bearer <litellm-virtual-key>
litellm (existing front door)
  • validates virtual key, per-tenant budget / rate-limit
  • adds: X-Internal-Key, X-Tenant-Id
  ↓
teamclaude (single instance, this project)
  • resolves X-Tenant-Id → tenant pool
  • forwards request via that pool's accounts
  • persists quota from upstream response headers
  ↓
Postgres (existing, shared with litellm)
  schema `teamclaude`:
    tenants, tenant_accounts, tenant_quota_state,
    tenant_invites, schema_version
```

Trust boundaries:
1. Internet → litellm: TLS, OAuth / virtual keys.
2. litellm ↔ teamclaude: private network + shared `internalApiKey`. No HMAC, no mTLS.
3. teamclaude ↔ Postgres: private network, password-protected URL.
4. teamclaude → Anthropic: same as today (HTTPS via ANTHROPIC_BASE_URL, or HTTPS_PROXY MITM in single-tenant).

## Environment

| Var | Required | Description |
|---|---|---|
| `TEAMCLAUDE_DB_URL` | yes (prod) | Postgres connection string |
| `TEAMCLAUDE_DB_ENCRYPTION_KEY` | yes | 32 bytes base64. `openssl rand -base64 32` |
| `TEAMCLAUDE_INTERNAL_API_KEY` | optional | Falls back to `teamclaude.json`'s `internalApiKey` |
| `TEAMCLAUDE_LISTEN` | optional | Default `127.0.0.1:3456` |
| `TEAMCLAUDE_DB_ADAPTER` | optional | `postgres` (default) or `memory` (dev only) |
| `TEAMCLAUDE_PUBLIC_URL` | optional | Used to build invite URLs. Default `http://localhost:3456` |

## Config

Minimal `teamclaude.json`:

```json
{
  "listen": "0.0.0.0:3456",
  "internalApiKey": "tc-internal-...",
  "upstream": "https://api.anthropic.com",
  "db": { "url": "postgres://...", "schema": "teamclaude" }
}
```

The `accounts[]` array previously stored in this file is gone. Accounts live in
Postgres under their tenant.

## Onboarding a customer

```
teamclaude tenant create acme-corp --name "Acme Corp"
teamclaude tenant invite acme-corp --label "Alice's account"
```

The invite command prints a URL like `https://<host>/onboard?t=<token>`. Send
this to the user. They open it, click "Connect Claude", and complete the OAuth
flow at claude.ai. Their Claude Max account is now in Acme's pool.

## Operations

```
teamclaude tenant list                        # all tenants
teamclaude tenant show <id>                   # tenant + accounts
teamclaude tenant set disabled <id> true      # pause routing
teamclaude tenant remove <id>                 # cascades delete
teamclaude tenant invites <id>                # active invites
teamclaude tenant invite-revoke <token>       # invalidate unused invite
```

Legacy commands (`login`, `import`, `accounts`, `remove`, `priority`, `disable`,
`enable`) target the `default` tenant. Useful for single-tenant mode and local
development.

## Limitations (v1)

- Single teamclaude instance. HA is a separate project.
- All tenants share the same `switchThreshold`. Per-tenant settings in v2.
- Admin UI not provided. CLI only.
- MITM (`HTTPS_PROXY`) mode in v1 supports only single-tenant. Use
  `ANTHROPIC_BASE_URL=http://teamclaude-host:3456` for multi-tenant.
- Self-service onboarding not supported; tenants are created by the operator.

## Security

- Credentials are stored encrypted at rest using AES-256-GCM (`node:crypto`).
- Encryption key is supplied via env var only. Never logged.
- Backup of Postgres dumps does not leak credentials (they're encrypted).
- If `TEAMCLAUDE_DB_ENCRYPTION_KEY` is lost, all credentials become
  unrecoverable. Store securely.