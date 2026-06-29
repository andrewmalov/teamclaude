import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(43);
process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY = KEY;

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /onboard/callback?state=<wrong>: 400 with warning', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null,
    oauthState: 'good-state',
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, {
    internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://example.com', _db: db,
  });
  const port = await listen(server);
  // Note: this will try to call fetch() to exchange the code, but state mismatch will be caught first.
  const r = await get(port, '/onboard/callback?t=tk&state=wrong&code=abc');
  assert.equal(r.status, 400);
  assert.match(r.body, /state/i);
  server.close();
});
