import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEncryptor } from '../src/encryptor.js';

const KEY = 'a'.repeat(43); // 32 bytes base64 (44 chars of 'a' = 33 bytes, so 43 chars for 32)

test('encrypt then decrypt round-trips a string', () => {
  const enc = makeEncryptor({ key: KEY });
  const blob = enc.encrypt('hello world');
  const plain = enc.decrypt(blob);
  assert.equal(plain, 'hello world');
});

test('encrypt produces different ciphertext for same plaintext (random IV)', () => {
  const enc = makeEncryptor({ key: KEY });
  const a = enc.encrypt('same input');
  const b = enc.encrypt('same input');
  assert.notEqual(a.toString('hex'), b.toString('hex'));
});

test('decrypt fails on tampered ciphertext', () => {
  const enc = makeEncryptor({ key: KEY });
  const blob = enc.encrypt('secret');
  blob[blob.length - 1] ^= 0xff;
  assert.throws(() => enc.decrypt(blob));
});

test('decrypt fails with wrong key', () => {
  const enc1 = makeEncryptor({ key: KEY });
  const blob = enc1.encrypt('secret');
  const enc2 = makeEncryptor({ key: 'b'.repeat(43) });
  assert.throws(() => enc2.decrypt(blob));
});

test('makeEncryptor reads key from env when no key passed', () => {
  process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY = KEY;
  try {
    const enc = makeEncryptor();
    const blob = enc.encrypt('env-keyed');
    assert.equal(enc.decrypt(blob), 'env-keyed');
  } finally {
    delete process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  }
});

test('makeEncryptor throws on missing key', () => {
  delete process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  assert.throws(() => makeEncryptor(), /TEAMCLAUDE_DB_ENCRYPTION_KEY/);
});