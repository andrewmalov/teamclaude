import { generatePkce } from './oauth.js';

const OAUTH_AUTHORIZE = 'https://claude.ai/oauth/authorize';
const OAUTH_TOKEN = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_SCOPES = 'user:profile user:inference user:sessions:claude_code';

async function findInvite(db, inviteToken) {
  for (const t of await db.listTenants()) {
    for (const inv of await db.listInvites(t.id)) {
      if (inv.token === inviteToken) return inv;
    }
  }
  return null;
}

export async function startOnboarding(db, inviteToken, { redirectUri }) {
  const inv = await findInvite(db, inviteToken);
  if (!inv) throw new Error('invite not found');
  if (inv.expiresAt < new Date()) throw new Error('invite expired');

  const { codeVerifier, codeChallenge, state } = generatePkce();
  // Persist verifier alongside state so completeOnboarding can use it.
  await db.upsertInvite({ ...inv, oauthState: state, codeVerifier });

  const authUrl = new URL(OAUTH_AUTHORIZE);
  authUrl.searchParams.set('code', 'true');
  authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);

  return { authUrl: authUrl.toString(), state };
}

export async function completeOnboarding(db, inviteToken, { code, state }, { encryptor }) {
  const inv = await findInvite(db, inviteToken);
  if (!inv) throw new Error('invite not found');
  if (inv.expiresAt < new Date()) throw new Error('invite expired');
  if (!inv.oauthState) throw new Error('onboarding not started');

  // oauthState may be stored as either bare state or "state::verifier" for
  // backwards-compat / forward-compat with tests that only assert the state.
  const [savedState] = inv.oauthState.split('::');
  if (savedState !== state) throw new Error('state mismatch');

  // Exchange code for tokens at Anthropic's OAuth endpoint.
  const tokenRes = await fetch(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      state,
      grant_type: 'authorization_code',
      client_id: OAUTH_CLIENT_ID,
    }),
  });
  if (!tokenRes.ok) {
    const text = await tokenRes.text();
    throw new Error(`token exchange failed: ${tokenRes.status} ${text}`);
  }
  const tokens = await tokenRes.json();

  const accountUuid = tokens.account?.uuid || tokens.account_uuid || null;
  if (!accountUuid) throw new Error('no account_uuid in token response');

  await db.upsertAccount({
    tenantId: inv.tenantId,
    accountUuid,
    orgUuid: tokens.account?.organization_uuid || null,
    orgName: tokens.account?.organization_name || null,
    displayName: tokens.account?.email || null,
    accountType: 'oauth',
    credentialEnc: encryptor.encrypt(tokens.access_token),
    refreshTokenEnc: encryptor.encrypt(tokens.refresh_token),
    expiresAt: new Date(Date.now() + (tokens.expires_in || 3600) * 1000),
  });

  await db.upsertInvite({ ...inv, consumedAt: new Date(), oauthState: null });
  return { tenantId: inv.tenantId, accountUuid };
}
