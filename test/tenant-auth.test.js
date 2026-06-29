import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMemoryDb } from '../src/db-memory.js';
import { createTenantManager } from '../src/tenant-manager.js';
import { createProxyServer } from '../src/server.js';

const KEY = 'a'.repeat(43);
const INTERNAL = 'tc-internal-test';

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function request(port, headers, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Variant that lets the test target an arbitrary path.
function requestPath(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('auth: localhost bypass without X-Internal-Key resolves to "default"', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 'default', displayName: 'Default' });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 'default' });
  // shouldn't be 401/404 — auth passed
  assert.ok(r.status !== 401 && r.status !== 404, `unexpected status ${r.status}: ${r.body}`);
  server.close();
});

test('auth: X-Tenant-Id for unknown tenant returns 404', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 'ghost' });
  assert.equal(r.status, 404);
  assert.match(r.body, /Tenant not found/);
  server.close();
});

test('auth: disabled tenant returns 403', async () => {
  const db = createMemoryDb();
  await db.upsertTenant({ id: 't', displayName: 'T', disabled: true });
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL });
  const port = await listen(server);
  const r = await request(port, { 'x-tenant-id': 't' });
  assert.equal(r.status, 403);
  server.close();
});

test('health: GET /healthz returns 200 always', async () => {
  const db = createMemoryDb();
  const tm = createTenantManager({ db, encryptorKey: KEY });
  await tm.start();
  const server = createProxyServer(tm, { internalApiKey: INTERNAL });
  const port = await listen(server);
  const r = await requestPath(port, '/healthz');
  assert.equal(r.status, 200);
  assert.match(r.body, /ok/);
  server.close();
});
