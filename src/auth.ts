import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Per-user Claude credentials, encrypted at rest (AES-256-GCM).
 *
 *  - oauth:  token from `claude setup-token` (uses the person's Claude Pro/Max plan)
 *  - apikey: Anthropic Console API key (pay-as-you-go)
 *  - local:  this machine's existing `claude` login (only for the bot's own account)
 */
export type Credential =
  | { type: 'oauth'; token: string }
  | { type: 'apikey'; token: string }
  | { type: 'local' };

interface Sealed { iv: string; tag: string; data: string; }

export function classifyToken(raw: string): Credential | null {
  const t = raw.trim();
  if (/^sk-ant-oat\S+$/.test(t)) return { type: 'oauth', token: t };
  if (/^sk-ant-api\S+$/.test(t)) return { type: 'apikey', token: t };
  return null;
}

export class AuthManager {
  private key: Buffer;
  private file: string;
  private sealed: Record<string, Sealed>;
  private pending = new Map<string, { userId: string; expires: number; onLinked: () => void }>();

  constructor(private dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.key = this.loadMasterKey();
    this.file = path.join(dataDir, 'credentials.json');
    this.sealed = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  private loadMasterKey(): Buffer {
    if (process.env.MASTER_KEY) return crypto.createHash('sha256').update(process.env.MASTER_KEY).digest();
    const f = path.join(this.dataDir, '.master.key');
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
  }

  has(userId: string) { return userId in this.sealed; }

  get(userId: string): Credential | null {
    const s = this.sealed[userId];
    if (!s) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(s.iv, 'base64'));
    d.setAuthTag(Buffer.from(s.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]).toString('utf8');
    return JSON.parse(plain);
  }

  set(userId: string, cred: Credential) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(cred), 'utf8'), c.final()]);
    this.sealed[userId] = { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
    this.persist();
  }

  remove(userId: string) { delete this.sealed[userId]; this.persist(); }

  private persist() {
    fs.writeFileSync(this.file, JSON.stringify(this.sealed, null, 2), { mode: 0o600 });
  }

  /**
   * One-time code that ties a private-chat token to the group identity that asked for it.
   * (WhatsApp may show the same person with different IDs in groups vs. DMs, so we don't rely on matching them.)
   */
  createLinkCode(userId: string, onLinked: () => void): string {
    for (const [code, p] of this.pending) if (p.userId === userId || p.expires < Date.now()) this.pending.delete(code);
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    this.pending.set(code, { userId, expires: Date.now() + 15 * 60_000, onLinked });
    return code;
  }

  /** Returns an error message, or null on success. */
  redeem(code: string, rawToken: string): string | null {
    const p = this.pending.get(code.toUpperCase());
    if (!p || p.expires < Date.now()) return 'Kod geçersiz ya da süresi dolmuş. Grupta tekrar `@claude <isim> start` yaz.';
    const cred = classifyToken(rawToken);
    if (!cred) return 'Token tanınmadı. `claude setup-token` çıktısı (sk-ant-oat…) ya da bir API key (sk-ant-api…) olmalı.';
    this.pending.delete(code.toUpperCase());
    this.set(p.userId, cred);
    p.onLinked();
    return null;
  }
}
