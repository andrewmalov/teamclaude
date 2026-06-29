import pg from 'pg';

export function createPostgresDb({ url, schema = 'teamclaude' }) {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const q = (text, params) => pool.query(text, params);

  return {
    db: pool,

    async init() {
      const { readFile } = await import('node:fs/promises');
      const { fileURLToPath } = await import('node:url');
      const sqlPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
      const raw = await readFile(sqlPath, 'utf8');
      const sql = raw.replace(/teamclaude\./g, `${schema}.`);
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
      await q(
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
    },
    async deleteQuotaState(tenantId) {
      await q(`DELETE FROM ${schema}.tenant_quota_state WHERE tenant_id=$1`, [tenantId]);
    },

    // Invites
    async listInvites(tenantId) {
      const r = await q(
        `SELECT token, tenant_id, label, consumed_at, oauth_state, code_verifier, created_at, expires_at
         FROM ${schema}.tenant_invites WHERE tenant_id=$1 ORDER BY created_at DESC`, [tenantId]);
      return r.rows.map(mapInvite);
    },
    async upsertInvite(inv) {
      const r = await q(
        `INSERT INTO ${schema}.tenant_invites
           (token, tenant_id, label, consumed_at, oauth_state, code_verifier, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (token) DO UPDATE SET
           label = EXCLUDED.label,
           consumed_at = EXCLUDED.consumed_at,
           oauth_state = EXCLUDED.oauth_state,
           code_verifier = EXCLUDED.code_verifier,
           expires_at = EXCLUDED.expires_at
         RETURNING token, tenant_id, label, consumed_at, oauth_state, code_verifier, created_at, expires_at`,
        [inv.token, inv.tenantId, inv.label ?? null, inv.consumedAt ?? null,
         inv.oauthState ?? null, inv.codeVerifier ?? null, inv.createdAt ?? new Date(), inv.expiresAt]);
      return mapInvite(r.rows[0]);
    },
    async deleteInvite(token) {
      await q(`DELETE FROM ${schema}.tenant_invites WHERE token=$1`, [token]);
    },
    async deleteExpiredInvites() {
      const r = await q(`DELETE FROM ${schema}.tenant_invites WHERE expires_at < now() RETURNING token`);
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
    codeVerifier: row.code_verifier,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}
