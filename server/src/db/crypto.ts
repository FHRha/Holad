import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { resolveDbPath, type SqliteDatabase } from './connection.js';

const KEY_HEX_REGEX = /^[0-9a-f]{64}$/i;

// Helper to generate user_id
export function generateUserId(login: string, passwordHash: string): string {
  return crypto.createHash('sha256').update(`${login}:${passwordHash}`).digest('hex');
}

let inMemoryFallbackKey: Buffer | null = null;

export function getEncryptionKeyPath(): string {
  return path.join(path.dirname(resolveDbPath()), '.encryption_key');
}

// Secure Encryption helpers for integration tokens
export function getMasterEncryptionKey(): Buffer {
  if (process.env.ENCRYPTION_KEY) {
    return crypto.createHash('sha256').update(String(process.env.ENCRYPTION_KEY)).digest();
  }
  const keyFilePath = getEncryptionKeyPath();
  try {
    if (fs.existsSync(keyFilePath)) {
      const savedKey = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (KEY_HEX_REGEX.test(savedKey)) {
        return Buffer.from(savedKey, 'hex');
      }
    }
    const newKey = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
    fs.writeFileSync(keyFilePath, newKey.toString('hex'), { mode: 0o600 });
    return newKey;
  } catch (err) {
    if (!inMemoryFallbackKey) {
      console.warn('[CRYPTO] Warning: Could not persist encryption key to disk, using ephemeral in-memory key.');
      inMemoryFallbackKey = crypto.randomBytes(32);
    }
    return inMemoryFallbackKey;
  }
}

export function safeTimingCompare(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const GCM_IV_LENGTH = 12;

export function encryptWithKey(text: string, key: Buffer): string {
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `gcm:${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decryptWithKey(text: string, key: Buffer): string | null {
  try {
    if (text.startsWith('gcm:')) {
      const parts = text.split(':');
      if (parts.length !== 4) return null;
      const ivHex = parts[1];
      const tagHex = parts[2];
      const dataHex = parts[3];
      if (!ivHex || !tagHex || !dataHex || tagHex.length !== 32) return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), { authTagLength: 16 });
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      let decryptedStr = decipher.update(dataHex, 'hex', 'utf8');
      decryptedStr += decipher.final('utf8');
      return decryptedStr;
    }
    // Backward compatibility with legacy aes-256-cbc format
    const textParts = text.split(':');
    if (textParts.length < 2) return null;
    const ivHex = textParts.shift()!;
    if (ivHex.length !== 32 || !/^[0-9a-f]+$/i.test(ivHex)) return null;
    const iv = Buffer.from(ivHex, 'hex');
    const encryptedHex = textParts.join(':');
    if (!/^[0-9a-f]+$/i.test(encryptedHex)) return null;
    const encryptedText = Buffer.from(encryptedHex, 'hex');
    try {
      const decipher = crypto.createDecipheriv('aes-256-cbc', key.subarray(0, 32), iv);
      let decrypted = decipher.update(encryptedText);
      decrypted = Buffer.concat([decrypted, decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      return null;
    }
  } catch (e) {
    return null;
  }
}

export function encrypt(text: string): string {
  return encryptWithKey(text, getMasterEncryptionKey());
}

export function decrypt(text: string): string | null {
  return decryptWithKey(text, getMasterEncryptionKey());
}

export interface MigrateEncryptionKeyOptions {
  newKeyPath?: string;
  oldKeyPath?: string;
}

export function migrateEncryptionKeyIfNeeded(
  database: SqliteDatabase,
  options?: MigrateEncryptionKeyOptions
): void {
  if (process.env.ENCRYPTION_KEY) {
    return;
  }

  const newKeyPath = options?.newKeyPath ?? getEncryptionKeyPath();
  const oldKeyPath = options?.oldKeyPath ?? path.resolve(process.cwd(), '.encryption_key');

  if (path.resolve(newKeyPath) === path.resolve(oldKeyPath)) {
    return;
  }
  if (fs.existsSync(newKeyPath) || !fs.existsSync(oldKeyPath)) {
    return;
  }

  const rawOldKey = fs.readFileSync(oldKeyPath, 'utf8').trim();
  if (!KEY_HEX_REGEX.test(rawOldKey)) {
    console.warn(
      '[CRYPTO] Warning: Legacy .encryption_key has invalid format; leaving database untouched and creating a new key.'
    );
    const newKey = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(newKeyPath), { recursive: true });
    fs.writeFileSync(newKeyPath, newKey.toString('hex'), { mode: 0o600 });
    return;
  }

  const oldKey = Buffer.from(rawOldKey, 'hex');
  const newKey = crypto.randomBytes(32);
  let undecryptableCount = 0;

  const reencryptAll = database.transaction(() => {
    const accounts = database
      .prepare('SELECT id, token, salt, pass FROM navidrome_accounts')
      .all() as Array<{ id: number; token: string | null; salt: string | null; pass: string | null }>;
    const updateAccount = database.prepare(
      'UPDATE navidrome_accounts SET token = ?, salt = ?, pass = ? WHERE id = ?'
    );

    for (const row of accounts) {
      let changed = false;
      const fields: Array<string | null> = [row.token, row.salt, row.pass];
      for (let i = 0; i < fields.length; i++) {
        const val = fields[i];
        if (typeof val === 'string' && val.length > 0) {
          const plain = decryptWithKey(val, oldKey);
          if (plain === null) {
            undecryptableCount++;
          } else {
            fields[i] = encryptWithKey(plain, newKey);
            changed = true;
          }
        }
      }
      if (changed) {
        updateAccount.run(fields[0], fields[1], fields[2], row.id);
      }
    }

    const integrations = database
      .prepare('SELECT user_id, integration_name, encrypted_token FROM integrations')
      .all() as Array<{ user_id: string; integration_name: string; encrypted_token: string | null }>;
    const updateIntegration = database.prepare(
      'UPDATE integrations SET encrypted_token = ? WHERE user_id = ? AND integration_name = ?'
    );

    for (const row of integrations) {
      if (typeof row.encrypted_token === 'string' && row.encrypted_token.length > 0) {
        const plain = decryptWithKey(row.encrypted_token, oldKey);
        if (plain === null) {
          undecryptableCount++;
        } else {
          updateIntegration.run(
            encryptWithKey(plain, newKey),
            row.user_id,
            row.integration_name
          );
        }
      }
    }
  });

  reencryptAll();

  if (undecryptableCount > 0) {
    console.warn(
      `[CRYPTO] Warning: Could not decrypt ${undecryptableCount} field(s) with legacy key during migration; left untouched.`
    );
  }

  fs.mkdirSync(path.dirname(newKeyPath), { recursive: true });
  fs.writeFileSync(newKeyPath, newKey.toString('hex'), { mode: 0o600 });
  fs.renameSync(oldKeyPath, `${oldKeyPath}.migrated`);
}

export function safeEncrypt(val: string | null | undefined): string | null {
  if (!val) return null;
  if (val.startsWith('gcm:')) return val;
  const plain = safeDecrypt(val);
  return encrypt(plain || val);
}

export function safeDecrypt(val: string | null | undefined): string | undefined {
  if (!val) return undefined;
  if (val.startsWith('gcm:')) {
    const decrypted = decrypt(val);
    if (decrypted !== null) return decrypted;
    return val;
  }
  const decrypted = decrypt(val);
  if (decrypted !== null) return decrypted;
  return val;
}
