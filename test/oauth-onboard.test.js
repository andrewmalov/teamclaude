import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startOnboarding, completeOnboarding } from '../src/oauth-onboard.js';
import { createMemoryDb } from '../src/db-memory.js';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(43);
const ENC = makeEncryptor({ key: KEY });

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
  const inv = (await db.listInvites('t'))[0];
  assert.equal(inv.oauthState, state);
});

test('completeOnboarding: rejects on state mismatch', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: 'expected-state',
    codeVerifier: 'some-verifier',
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  await assert.rejects(
    completeOnboarding(db, 'tk', { code: 'abc', state: 'wrong' }, { encryptor: ENC }),
    /state mismatch/
  );
});

test('startOnboarding: persists codeVerifier alongside state', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  await startOnboarding(db, 'tk', { redirectUri: 'https://example.com/cb' });
  const inv = (await db.listInvites('t'))[0];
  assert.ok(inv.codeVerifier, 'codeVerifier must be persisted');
  assert.ok(inv.codeVerifier.length > 20, 'codeVerifier should be a real PKCE verifier');
});

test('completeOnboarding: rejects on missing invite', async () => {
  const db = createMemoryDb();
  await assert.rejects(
    completeOnboarding(db, 'nonexistent', { code: 'a', state: 'b' }, { encryptor: ENC }),
    /invite not found/
  );
});
