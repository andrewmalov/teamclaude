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

ALTER TABLE teamclaude.tenant_invites ADD COLUMN IF NOT EXISTS code_verifier TEXT;

CREATE TABLE IF NOT EXISTS teamclaude.schema_version (
  version    INTEGER PRIMARY KEY
);
INSERT INTO teamclaude.schema_version (version) VALUES (1) ON CONFLICT DO NOTHING;