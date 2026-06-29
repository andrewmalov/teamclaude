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

// JSDoc type stubs for IDE support; runtime is duck-typed.
export const _types = {
  Tenant: /** @type {{id:string,displayName:string,disabled:boolean,updatedAt:Date}} */ ({}),
  Account: /** @type {{id:number,tenantId:string,accountUuid:string,orgUuid:?string,orgName:?string,displayName:?string,accountType:'oauth'|'api-key',credentialEnc:Buffer,refreshTokenEnc:?Buffer,expiresAt:?Date,priority:number,disabled:boolean,status:'active'|'error'}} */ ({}),
  QuotaRow: /** @type {{tenantId:string,accountUuid:string,orgKey:?string,unified5h:?number,unified7d:?number,unified7dSonnet:?number,unified5hReset:?Date,unified7dReset:?Date,unified7dSonnetReset:?Date,unifiedStatus:?string,tokensLimit:?number,tokensRemaining:?number,requestsLimit:?number,requestsRemaining:?number,resetsAt:?Date,observedAt:Date}} */ ({}),
  Invite: /** @type {{token:string,tenantId:string,label:?string,consumedAt:?Date,oauthState:?string,createdAt:Date,expiresAt:Date}} */ ({}),
};