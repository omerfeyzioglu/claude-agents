import os from 'node:os';
import path from 'node:path';

function lanIp(): string {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return 'localhost';
}

const env = process.env;
const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);

export const config = {
  dataDir: path.resolve(env.DATA_DIR ?? './data'),
  /** Words that summon the platform: "@claude X ...". "cloud" is kept as an alias. */
  triggers: list(env.TRIGGERS ?? 'claude,cloud').map(t => t.toLowerCase()),
  /** Empty = every group the bot is in. Otherwise a comma list of group JIDs. */
  allowedGroups: list(env.ALLOWED_GROUPS),
  port: Number(env.PORT ?? 8787),
  publicUrl: (env.PUBLIC_URL ?? `http://${lanIp()}:${env.PORT ?? 8787}`).replace(/\/$/, ''),
  model: env.CLAUDE_MODEL || undefined,
  /** OS-level sandbox for the agent's Bash (macOS seatbelt / Linux bubblewrap). */
  sandbox: (env.SANDBOX ?? 'true') !== 'false',
  /** Let the bot's own WhatsApp account use this machine's existing `claude` login. */
  hostUsesLocalLogin: (env.HOST_USES_LOCAL_LOGIN ?? 'true') !== 'false',
  authCodeTtlMs: 15 * 60_000,
  maxMessageChars: 3500,
};
