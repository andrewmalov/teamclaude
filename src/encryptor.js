import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;       // GCM standard
const TAG_LEN = 16;

function loadKey(key) {
  if (key) return Buffer.from(key, 'base64');
  const env = process.env.TEAMCLAUDE_DB_ENCRYPTION_KEY;
  if (!env) throw new Error('TEAMCLAUDE_DB_ENCRYPTION_KEY is required (32 bytes, base64)');
  return Buffer.from(env, 'base64');
}

export function makeEncryptor(opts = {}) {
  const key = loadKey(opts.key);
  if (key.length !== 32) throw new Error('TEAMCLAUDE_DB_ENCRYPTION_KEY must decode to 32 bytes');

  return {
    encrypt(plaintext) {
      const iv = randomBytes(IV_LEN);
      const cipher = createCipheriv(ALGO, key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decrypt(blob) {
      const iv = blob.subarray(0, IV_LEN);
      const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
      const ct = blob.subarray(IV_LEN + TAG_LEN);
      const decipher = createDecipheriv(ALGO, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    },
  };
}