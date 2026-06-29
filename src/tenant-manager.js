import { AccountManager } from './account-manager.js';
import { orgKey } from './identity.js';
import { makeEncryptor } from './encryptor.js';

export function createTenantManager({ db, encryptorKey, switchThreshold = 0.98, pollIntervalMs: _pollIntervalMs = 5_000 }) {
  const encryptor = makeEncryptor({ key: encryptorKey });
  const tenants = new Map();   // tenantId -> TenantContext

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
    } catch {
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
      // If decryption failed, decryptAccount left status='error' but the
      // AccountManager constructor hard-codes status='active'. Mark these
      // accounts as disabled+error here so they're never selected.
      const source = decrypted[acct.index];
      if (source && source.status === 'error') {
        acct.status = 'error';
        acct.disabled = true;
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

  return {
    async start() {
      const list = await db.listTenants();
      for (const t of list) await loadTenant(t.id);
    },
    stop() { /* implemented in Task 7 */ },
    get(tenantId) { return tenants.get(tenantId) || null; },
    list() { return [...tenants.values()].map(c => ({
      id: c.id, displayName: c.displayName, disabled: c.disabled,
      accounts: c.accounts.length,
    })); },
    async reloadTenant(tenantId) { return loadTenant(tenantId); },
    async _poll() { /* implemented in Task 7 */ },
    async _loadTenant(tenantId) { return loadTenant(tenantId); },
    _tenants: tenants,
  };
}