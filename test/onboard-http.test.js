import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(43);

function listen(server) {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /onboard?t=<invalid>: 404', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://localhost:0', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard?t=invalid');
  assert.equal(r.status, 404);
  server.close();
});

test('GET /onboard?t=<valid>: renders HTML with "Connect Claude" link', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://localhost:0', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard?t=tk');
  assert.equal(r.status, 200);
  assert.match(r.body, /Connect Claude/);
  assert.match(r.body, /\/onboard\/start\?t=tk/);
  server.close();
});

test('GET /onboard/start?t=<valid>: redirects to claude.ai/oauth/authorize', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T' });
  await db.upsertInvite({
    token: 'tk', tenantId: 't', label: null, consumedAt: null, oauthState: null,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
  });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: 'k', listen: '127.0.0.1:0', publicUrl: 'http://example.com', _db: db });
  const port = await listen(server);
  const r = await get(port, '/onboard/start?t=tk');
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /claude\.ai\/oauth\/authorize/);
  server.close();
});