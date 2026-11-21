/**
 * WhatsApp-free simulation of a group chat. Usage:
 *   npm run test:sim          -> fake runtime (no tokens spent), checks routing/ownership/kill
 *   REAL=1 npm run test:sim   -> one real Claude Code turn using this machine's login
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cagents-'));
process.env.DATA_DIR = dir;
process.env.PUBLIC_URL = 'http://localhost:8787';
const { AuthManager } = await import('../src/auth.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { ClaudeCodeRuntime } = await import('../src/runtime.js');
const { Store } = await import('../src/store.js');
const { parseCommand } = await import('../src/parser.js');
type IM = import('../src/orchestrator.js').IncomingMessage;
type RT = import('../src/runtime.js').AgentRuntime;

let ok = 0, fail = 0;
const check = (name: string, cond: boolean) => { cond ? ok++ : fail++; console.log(`${cond ? '✔' : '✘'} ${name}`); };

// ---- parser
const T = ['claude', 'cloud'];
check('parse start', JSON.stringify(parseCommand('@Claude X start', T)) === JSON.stringify({ kind: 'start', agent: 'X' }));
check('parse task', parseCommand('@cloud Researcher Iceberg araştır', T)?.kind === 'task');
check('parse kill', parseCommand('@claude Alpha kill', T)?.kind === 'kill');
check('parse list', parseCommand('@claude list', T)?.kind === 'list');
check('ignore others', parseCommand('@ahmet selam', T) === null);
check('ignore plain', parseCommand('selam millet', T) === null);

// ---- fake chat
const sent: { jid: string; text: string; id: string }[] = [];
let n = 0;
const edits: { id: string; text: string }[] = [];
const reactions: { id: string; emoji: string }[] = [];
const chat = {
  async send(jid: string, text: string) { const id = `out${++n}`; sent.push({ jid, text, id }); return id; },
  async edit(_jid: string, id: string, text: string) { edits.push({ id, text }); },
  async react(m: IM, emoji: string) { reactions.push({ id: m.id, emoji }); },
  async typing() {},
};
const last = () => sent[sent.length - 1]?.text ?? '';
const G = '123@g.us', A = 'a@s.whatsapp.net', B = 'b@s.whatsapp.net', SELF = 'self@s.whatsapp.net';
let mid = 0;
const msg = (from: string, name: string, text: string, extra: Partial<IM> = {}): IM =>
  ({ id: `in${++mid}`, chatJid: G, isGroup: true, senderId: from, senderName: name, text, timestamp: Date.now(), fromSelf: from === SELF, ...extra });
let lastPrompt = '';

const fakeRuntime: RT = {
  async runTurn({ agent, prompt, signal, credential, onEvent }) {
    lastPrompt = prompt;
    if (/uzun/.test(prompt)) {
      onEvent({ type: 'tool', label: '🔎 Arıyor: x' });
      onEvent({ type: 'subagent_start', description: 'kaynak tara' });
      await new Promise(r => setTimeout(r, 3500));
      onEvent({ type: 'subagent_done', status: 'completed', summary: 'ok' });
      onEvent({ type: 'tool', label: '📝 Yazıyor: rapor.md' });
    }
    await new Promise(r => setTimeout(r, 50));
    if (signal.aborted) return { ok: false, text: 'stopped' };
    return { ok: true, text: `echo(${agent.name},${credential.type}): ${prompt}`, sessionId: `sess-${agent.id}`, costUsd: 0.01, tokens: 12400 };
  },
};
const REAL = !!process.env.REAL;
const store = new Store(dir);
const auth = new AuthManager(dir);
const orch = new Orchestrator(store, auth, REAL ? new ClaudeCodeRuntime() : fakeRuntime, chat, () => SELF);
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));

if (!REAL) {
  // A starts X without a token -> asked to link
  await orch.handle(msg(A, 'Ali', '@claude X start'));
  check('auth requested', /setup-token/.test(last()));
  const code = last().match(/\/token ([0-9A-F]{6})/)![1];
  check('task blocked while authenticating', (await orch.handle(msg(B, 'Berk', '@claude X selam')), /bekleniyor/.test(last())));
  // A sends token in DM
  await orch.handle({ ...msg(A, 'Ali', `/token ${code} sk-ant-oat01-FAKE`), chatJid: 'a@s.whatsapp.net', isGroup: false });
  await settle();
  check('agent online', sent.some(s => /hazır ·/.test(s.text) && s.jid === G));
  check('token encrypted at rest', !fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8').includes('FAKE'));

  // B gives a task -> runs on A's credential
  await orch.handle(msg(B, 'Berk', '@claude X Iceberg araştır'));
  await settle();
  check('B task runs with owner cred', /echo\(X,oauth\): \[Berk\]: Iceberg araştır/.test(last()));

  // reply to agent's message routes to X without @claude
  const agentMsg = sent[sent.length - 1].id;
  await orch.handle(msg(B, 'Berk', 'daha detaylı anlat', { quotedId: agentMsg, quotedText: 'önceki' }));
  await settle();
  check('reply routes to agent', /\[Berk\]: daha detaylı anlat/.test(last()));

  // host (bot's own account) starts Researcher with local login, no token prompt
  await orch.handle(msg(SELF, 'Ömer', '@claude Researcher start'));
  check('host local login', /Researcher\* hazır/.test(last()));
  await orch.handle(msg(A, 'Ali', '@claude researcher selam'));
  await settle();
  check('second agent independent', /echo\(Researcher,local\)/.test(last()));

  // B can't kill A's agent; A can
  await orch.handle(msg(B, 'Berk', '@claude X kill'));
  check('non-owner kill refused', /Sadece sahibi/.test(last()));
  await orch.handle(msg(A, 'Ali', '@claude X kill'));
  check('owner kill', /Kapatıldı/.test(last()));
  check('kill shows tokens, no $', /token/.test(last()) && !/\$/.test(last()));
  await orch.handle(msg(B, 'Berk', '@claude X selam'));
  check('dead agent gets no tasks', /çalışan agent yok/.test(last()));
  await orch.handle(msg(B, 'Berk', '@claude list'));
  check('other agent survives kill', /Researcher/.test(last()) && !/\bX\b/.test(last()));

  // group context: chatter not addressed to the agent reaches it on the next task
  await orch.handle(msg(B, 'Berk', 'claude dün şu integral sorusunu çözdü: ∫x dx'));
  await orch.handle(msg(SELF, 'Ömer', '@claude Researcher doğru mu?'));
  await settle();
  check('group context in prompt', /<grup_sohbeti/.test(lastPrompt) && /integral/.test(lastPrompt));
  await orch.handle(msg(SELF, 'Ömer', '@claude Researcher ve şimdi?'));
  await settle();
  check('context not repeated', !/integral/.test(lastPrompt));

  // image reply to agent message without text
  const rid = sent[sent.length - 1].id;
  await orch.handle(msg(B, 'Berk', '', { quotedId: rid, media: { kind: 'image', mimetype: 'image/png', download: async () => Buffer.from('png') } }));
  await settle();
  check('image saved + passed', /\.\/inbox\/ek-\d+\.png/.test(lastPrompt));

  // live status message: one message, then edited, final state shown, reactions
  const before = sent.length;
  const t = msg(A, 'Ali', '@claude Researcher uzun bir iş yap');
  await orch.handle(t);
  await settle(4500);
  const statusMsgs = sent.slice(before).filter(s => /çalışıyor ·/.test(s.text));
  check('single status message', statusMsgs.length === 1);
  check('status edited to final', edits.some(e => /bitirdi · 3 adım · .* · 12\.4k token/.test(e.text) && /kaynak tara ✅/.test(e.text)));
  check('reactions ⚙️ then ✅', reactions.filter(r => r.id === t.id).map(r => r.emoji).join('') === '⚙️✅');

  // private chats: only you can summon; the other person can't, not even by replying
  const DM = 'friend@s.whatsapp.net';
  const dm = (from: string, name: string, text: string, extra: Partial<IM> = {}) => ({ ...msg(from, name, text, extra), chatJid: DM, isGroup: false });
  let dmBefore = sent.length;
  await orch.handle(dm(B, 'Berk', '@claude Z start'));
  check('DM: friend cannot start agent', sent.length === dmBefore);
  await orch.handle(dm(SELF, 'Ömer', '@claude Z start'));
  check('DM: you can start agent', /Z\* hazır/.test(last()) && sent[sent.length - 1].jid === DM);
  const zMsg = sent[sent.length - 1].id;
  dmBefore = sent.length;
  await orch.handle(dm(B, 'Berk', '@claude Z selam'));
  await orch.handle(dm(B, 'Berk', 'bunu yap', { quotedId: zMsg }));
  await settle();
  check('DM: friend messages/replies ignored', sent.length === dmBefore);
  await orch.handle(dm(SELF, 'Ömer', '@claude Z özet çıkar'));
  await settle();
  check('DM: your task runs with chat context', /echo\(Z,local\)/.test(last()) && /bunu yap/.test(lastPrompt));

  // queueing
  await orch.handle(msg(A, 'Ali', '@claude Researcher bir'));
  await orch.handle(msg(A, 'Ali', '@claude Researcher iki'));
  check('queued while busy', reactions.some(r => r.emoji === '⏳'));
  await settle(300);
  check('queue drained in order', /iki/.test(last()));
} else {
  await orch.handle(msg(SELF, 'Ömer', '@claude Tester start'));
  await orch.handle(msg(A, 'Ali', '@claude Tester ./public/index.html içine "Merhaba grup" yazan basit bir HTML sayfası oluştur, sonra tek cümleyle ne yaptığını söyle.'));
  const t0 = Date.now();
  while (!sent.some(s => /^🤖 \*Tester\*\n/.test(s.text) || /❌|⚠️/.test(s.text)) && Date.now() - t0 < 180_000) await settle(1000);
  for (const s of sent) console.log('  >', s.text.replace(/\n/g, ' | ').slice(0, 300));
  const a = store.agents()[0];
  check('real turn produced file', fs.existsSync(path.join(a.workspace, 'public', 'index.html')));
  check('session id saved', !!a.sessionId);
}

console.log(`\n${ok} passed, ${fail} failed  (data: ${dir})`);
process.exit(fail ? 1 : 0);
