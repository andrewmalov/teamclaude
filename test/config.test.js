import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/config.js';

const tmp = mkdtempSync(join(tmpdir(), 'tc-cfg-'));
process.env.TEAMCLAUDE_CONFIG = join(tmp, 'config.json');

test('createDefaultConfig: includes db field, internalApiKey, listen; no accounts', () => {
  const c = createDefaultConfig();
  assert.equal(c.accounts, undefined);
  assert.ok(c.internalApiKey?.startsWith('tc-internal-'));
  assert.equal(c.listen, '127.0.0.1:3456');
  assert.ok('db' in c, 'db field exists');
});

test('saveConfig + loadConfig: round-trip', async () => {
  const c = createDefaultConfig();
  c.db = { url: 'postgres://example/db', schema: 'teamclaude' };
  await saveConfig(c);
  const loaded = await loadConfig();
  assert.equal(loaded.db.url, 'postgres://example/db');
});

test.after(() => rmSync(tmp, { recursive: true, force: true }));