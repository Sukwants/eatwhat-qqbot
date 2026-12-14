import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';

// All values, including queued login links and access tokens, are encrypted.
// Bind ciphertext to its row and expiry so it cannot be transplanted to another user.
export class Store {
  db: DatabaseSync;
  private key: Buffer;
  constructor(c: Config) {
    if (c.DB_FILE !== ':memory:') mkdirSync(dirname(c.DB_FILE), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(c.DB_FILE);
    this.key = createHmac('sha256', Buffer.from(c.BOT_STORAGE_KEY, 'hex'))
      .update(c.QQ_APP_ID + ':' + c.SITE_ORIGIN)
      .digest();
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, expiry INTEGER, data BLOB);
      CREATE INDEX IF NOT EXISTS expiry_idx ON kv(expiry);`);
    this.prune();
    if (!this.get('check')) this.set('check', true, Number.MAX_SAFE_INTEGER);
  }

  hash(input: string) {
    return createHmac('sha256', this.key)
      .update('id:' + input)
      .digest('hex');
  }

  set(k: string, value: unknown, expiry: number) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(k + ':' + expiry));
    const data = cipher.update(JSON.stringify(value), 'utf8');
    const blob = Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]);
    this.db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?,?)').run(k, expiry, blob);
  }

  get<T>(k: string): T | undefined {
    const row = this.db
      .prepare('SELECT expiry,data FROM kv WHERE k=? AND expiry>?')
      .get(k, Date.now()) as { expiry: number; data: Uint8Array } | undefined;
    if (!row) return;
    const blob = Buffer.from(row.data);
    const cipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    cipher.setAAD(Buffer.from(k + ':' + row.expiry));
    cipher.setAuthTag(blob.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(blob.subarray(12, -16)), cipher.final()]).toString());
  }

  entries<T>(prefix: string): [string, T][] {
    const rows = this.db
      .prepare('SELECT k FROM kv WHERE k GLOB ? AND expiry > ? ORDER BY rowid')
      .all(prefix + '*', Date.now());
    const result: [string, T][] = [];
    for (const row of rows) {
      const key = String(row.k);
      const value = this.get<T>(key);
      if (value !== undefined) result.push([key, value]);
    }
    return result;
  }
  delete(k: string) {
    this.db.prepare('DELETE FROM kv WHERE k=?').run(k);
  }
  prune() {
    this.db.prepare('DELETE FROM kv WHERE expiry<=?').run(Date.now());
  }

  transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
