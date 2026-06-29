import { AccountManager } from './account-manager.js';
import { orgKey } from './identity.js';
import { makeEncryptor } from './encryptor.js';

export function createTenantManager({ db, encryptorKey, switchThreshold = 0.98, pollIntervalMs: _pollIntervalMs = 5_000 }) {
  const encryptor = makeEncryptor({ key: encryptorKey });
  const tenants = new Map();   // tenantId -> TenantContext
  const queue = [];   // {tenantId, identity, fields}
  let flushTimer = null;

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPendingQuota().catch(err => console.error('[TenantManager] flush failed:', err));
    }, 1000);
  }

  async function flushPendingQuota() {
    if (queue.length === 0) return;
    const batch = queue.splice(0, queue.length);
    for (const { tenantId, identity, fields } of batch) {
      try {
        await db.upsertQuotaState({ tenantId, ...identity, ...fields });
      } catch (err) {
        console.error('[TenantManager] quota upsert failed:', err);
      }
    }
  }

  function decryptAccount(row) {
    let accessToken = null;
    let refreshToken = null;
    let accessOk = false;
    let refreshOk = true;   // true if no refresh token OR refresh decrypts

    try { accessToken = encryptor.decrypt(row.credentialEnc); accessOk = true; }
    catch { /* keep null */ }

    if (row.refreshTokenEnc) {
      try { refreshToken = encryptor.decrypt(row.refreshTokenEnc); }
      catch { refreshOk = false; }
    } else {
      refreshOk = true;     // null refresh is valid (api-key accounts)
    }

    return {
      name: row.displayName || row.accountUuid,
      type: row.accountType,
      accountUuid: row.accountUuid,
      orgUuid: row.orgUuid,
      orgName: row.orgName,
      priority: row.priority,
      disabled: row.disabled,
      accessToken,
      refreshToken,
      expiresAt: row.expiresAt ? row.expiresAt.getTime() : null,
      status: (accessOk && refreshOk) ? row.status : 'error',
    };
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
      if (!q) continue;
      // I1: only overwrite quota fields with non-null/non-undefined values
      // and only those that exist on acct.quota — skip identity columns and
      // nullable DB columns that haven't been populated yet.
      for (const [k, v] of Object.entries(q)) {
        if (v === null || v === undefined) continue;
        if (k === 'tenantId' || k === 'accountUuid' || k === 'orgKey') continue;
        if (k in acct.quota) acct.quota[k] = v;
      }
    }
    // C3: Reconcile any decrypt-failure status that AccountManager reset to 'active'.
    // Iterate decrypted[] directly (not via acct.index) so this doesn't rely on
    // AccountManager preserving parallel-array indices.
    for (let i = 0; i < decrypted.length; i++) {
      const a = accountManager.accounts[i];
      if (decrypted[i].status === 'error') {
        a.status = 'error';
        a.disabled = true;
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
    async _poll() { return _poll(); },
    async _loadTenant(tenantId) { return loadTenant(tenantId); },
    _tenants: tenants,

    persistQuota(tenantId, identity, fields) {
      if (!tenants.has(tenantId)) return;   // drop stale update for removed tenant
      queue.push({ tenantId, identity, fields });
      scheduleFlush();
    },

    flushPendingQuota,
  };
}