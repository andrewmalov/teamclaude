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
