/**
 * Live design demo without WhatsApp: starts the web server + a real agent, prints the live URL,
 * waits a few seconds (open the URL), then asks for a design.  Usage: npx tsx test/live-demo.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cagents-live-'));
process.env.DATA_DIR = dir;
process.env.PORT = process.env.PORT ?? '8790';
process.env.PUBLIC_URL = `http://localhost:${process.env.PORT}`;
const { startArtifactServer } = await import('../src/artifacts.js');
const { AuthManager } = await import('../src/auth.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { ClaudeCodeRuntime } = await import('../src/runtime.js');
const { Store } = await import('../src/store.js');

const store = new Store(dir);
const auth = new AuthManager(dir);
let n = 0;
const chat = {
  async send(_j: string, text: string) { console.log(`[send] ${text.replace(/\n/g, ' | ').slice(0, 200)}`); return `o${++n}`; },
  async edit(_j: string, _id: string, text: string) { console.log(`[edit] ${text.replace(/\n/g, ' | ').slice(0, 200)}`); },
  async react(_m: unknown, e: string) { console.log(`[react] ${e}`); },
  async typing() {},
};
const orch = new Orchestrator(store, auth, new ClaudeCodeRuntime(), chat, () => 'self@s.whatsapp.net');
startArtifactServer(store);
const msg = (text: string, i: number) => ({ id: `in${i}`, chatJid: 'g@g.us', isGroup: true, senderId: 'self@s.whatsapp.net', senderName: 'Ömer', text, timestamp: Date.now(), fromSelf: true });

await orch.handle(msg('@claude Tasarimci start', 1));
const a = store.agents()[0];
console.log(`LIVE_URL ${process.env.PUBLIC_URL}/a/${a.id}/_live`);
await new Promise(r => setTimeout(r, Number(process.env.WAIT_MS ?? 12000)));
await orch.handle(msg(process.env.TASK ?? '@claude Tasarimci bir kahve dükkanı için tek sayfalık şık bir açılış sayfası tasarla: hero, menü kartları, iletişim. ./public/index.html', 2));
// stay up until the answer arrives, then a bit longer for viewers
const t0 = Date.now();
while (Date.now() - t0 < 300_000 && !fs.existsSync(path.join(dir, 'DONE'))) {
  await new Promise(r => setTimeout(r, 1000));
  if (store.agents()[0].usage.turns > 0) { console.log('TASK_DONE'); await new Promise(r => setTimeout(r, 60_000)); break; }
}
process.exit(0);
