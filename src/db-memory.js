let nextAccountId = 1;

export function createMemoryDb() {
  const tenants = new Map();       // id -> {id, displayName, disabled, updatedAt}
  const accounts = new Map();      // id -> Account
  const quota = new Map();         // key `${tenantId}|${accountUuid}|${orgKey||''}` -> QuotaRow
  const invites = new Map();       // token -> Invite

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
      // Bump the tenant's updatedAt so TenantManager._poll() detects the change.
      // Add 1ms to ensure it strictly exceeds any lastLoadedAt captured in the
      // same millisecond as the upsert.
      const t = tenants.get(acct.tenantId);
      if (t) t.updatedAt = new Date(row.updatedAt.getTime() + 1);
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