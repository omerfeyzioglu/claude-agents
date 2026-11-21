import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthManager } from './auth.js';
import { config } from './config.js';
import { liveBus } from './live.js';
import { agentKey, parseCommand, type Command } from './parser.js';
import type { AgentRuntime, ProgressEvent } from './runtime.js';
import type { AgentRecord, Store } from './store.js';

/** What the orchestrator needs from a chat platform. WhatsApp is one implementation. */
export interface Media {
  kind: 'image' | 'document';
  mimetype: string;
  fileName?: string;
  download(): Promise<Buffer>;
}
export interface IncomingMessage {
  id: string;
  chatJid: string;
  isGroup: boolean;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
  quotedId?: string;
  quotedText?: string;
  media?: Media;
  quotedMedia?: Media;
  fromSelf: boolean;
}
export interface ChatTransport {
  send(chatJid: string, text: string, opts?: { mentions?: string[]; replyTo?: IncomingMessage }): Promise<string | undefined>;
  edit(chatJid: string, msgId: string, text: string): Promise<void>;
  react(msg: IncomingMessage, emoji: string): Promise<void>;
  typing(chatJid: string, on: boolean): Promise<void>;
}

interface Task { msg: IncomingMessage; text: string; }
interface Runner { queue: Task[]; busy: boolean; abort?: AbortController; }
interface HistoryLine { id: string; senderName: string; text: string; ts: number; }

const HELP = `🤖 *Claude Agents*

*Başlat:* \`@claude <isim> start\`
_Agent senin Claude hesabınla çalışır._

*İş ver:* \`@claude <isim> <görev>\`
_ya da agent'ın herhangi bir mesajına yanıt ver._
_Görsel/dosya da gönderebilirsin._

*Diğer:*
• \`@claude <isim> status\` — durum
• \`@claude <isim> stop\` — süren görevi durdur
• \`@claude <isim> kill\` — kapat _(sadece sahibi)_
• \`@claude list\` — çalışan agent'lar
• \`@claude logout\` — token'ını sil`;

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
  'text/plain': 'txt', 'text/csv': 'csv', 'application/json': 'json',
};

export class Orchestrator {
  private runners = new Map<string, Runner>();
  private seen = new Set<string>();
  private history = new Map<string, HistoryLine[]>();
  private delivered = new Map<string, Set<string>>(); // history ids each agent already got as context

  constructor(
    private store: Store,
    private auth: AuthManager,
    private runtime: AgentRuntime,
    private chat: ChatTransport,
    private selfId: () => string | undefined,
  ) {
    // Anything that was mid-task when we went down is idle now; its session resumes on the next task.
    for (const a of store.agents()) {
      if (a.state === 'TERMINATING') a.state = 'TERMINATED';
      else if (a.state === 'RUNNING' || a.state === 'INITIALIZING') a.state = 'IDLE';
    }
    store.save();
  }

  async handle(msg: IncomingMessage) {
    if (this.seen.has(msg.id)) return; // WhatsApp can redeliver
    this.seen.add(msg.id);
    if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2000));

    if (!msg.isGroup) {
      if (/^\/token\b/.test(msg.text.trim())) return this.handleDirect(msg);
      this.remember(msg); // context only; nothing happens unless you summon an agent
      // Private chats: only the bot's own account (you) can start or talk to agents.
      // Whatever the other person writes, even "@claude ...", is ignored.
      if (!msg.fromSelf) return;
    } else {
      if (config.allowedGroups.length && !config.allowedGroups.includes(msg.chatJid)) return;
      this.remember(msg);
    }

    let cmd = parseCommand(msg.text, config.triggers);
    if (!cmd && msg.quotedId) {
      const target = this.store.agentForMessage(msg.quotedId);
      if (target && target.state !== 'TERMINATED' && target.groupJid === msg.chatJid && (msg.text.trim() || msg.media)) {
        cmd = { kind: 'task', agent: target.name, text: msg.text.trim() };
      }
    }
    if (!cmd) return;
    try {
      await this.dispatch(cmd, msg);
    } catch (e) {
      console.error('dispatch error', e);
      await this.chat.send(msg.chatJid, `❌ İç hata: ${String(e).slice(0, 300)}`, { replyTo: msg });
    }
  }

  /** Recent group chatter, so agents understand what people are talking about. */
  private remember(msg: IncomingMessage) {
    const h = this.history.get(msg.chatJid) ?? [];
    const text = (msg.media ? `[${msg.media.kind === 'image' ? 'görsel' : 'dosya'}] ` : '') + msg.text;
    h.push({ id: msg.id, senderName: msg.senderName, text: text.slice(0, 500), ts: msg.timestamp });
    if (h.length > 60) h.splice(0, h.length - 60);
    this.history.set(msg.chatJid, h);
  }

  // ---------------------------------------------------------------- private chat (token linking)
  private async handleDirect(msg: IncomingMessage) {
    const m = msg.text.trim().match(/^\/token\s+([0-9A-Fa-f]{6})\s+(\S+)\s*$/);
    if (!m) {
      if (/^\/token\b/.test(msg.text.trim())) await this.chat.send(msg.chatJid, 'Kullanım: `/token KOD sk-ant-...`');
      return;
    }
    const err = this.auth.redeem(m[1], m[2]);
    await this.chat.send(msg.chatJid, err ?? '✅ Claude hesabın bağlandı.\n_Token içeren mesajını sohbetten silebilirsin; şifreli saklanıyor._');
  }

  // ---------------------------------------------------------------- group commands
  private async dispatch(cmd: Command, msg: IncomingMessage) {
    const g = msg.chatJid;
    switch (cmd.kind) {
      case 'help':
        return this.chat.send(g, HELP, { replyTo: msg });
      case 'list': {
        const live = this.store.live(g);
        if (!live.length) return this.chat.send(g, '🤖 Çalışan agent yok.\nBaşlatmak için: `@claude <isim> start`', { replyTo: msg });
        const icon = (a: AgentRecord) => this.runners.get(a.id)?.busy ? '⚙️' : a.state === 'AUTHENTICATING' ? '🔐' : '🟢';
        return this.chat.send(g, `🤖 *Agent'lar*\n\n${live.map(a => `${icon(a)} *${a.name}* — ${a.ownerName}`).join('\n')}`, { replyTo: msg });
      }
      case 'logout':
        this.auth.remove(msg.senderId);
        return this.chat.send(g, `🔓 ${msg.senderName}, kayıtlı token'ın silindi.`, { replyTo: msg });
      case 'start':
        return this.start(cmd.agent, msg);
    }

    const agent = this.store.findLive(g, agentKey(cmd.agent));
    if (!agent) {
      return this.chat.send(g, `🤖 *${cmd.agent}* adında çalışan agent yok.\nBaşlatmak için: \`@claude ${cmd.agent} start\``, { replyTo: msg });
    }
    switch (cmd.kind) {
      case 'kill': return this.kill(agent, msg);
      case 'stop': {
        const r = this.runners.get(agent.id);
        if (!r?.busy) return this.notice(agent, 'Şu an süren bir görev yok.', msg);
        for (const t of r.queue) void this.chat.react(t.msg, '⏹️');
        r.queue = [];
        r.abort?.abort();
        return;
      }
      case 'status': return this.notice(agent, this.statusText(agent), msg);
      case 'task': return this.enqueue(agent, { msg, text: cmd.text });
    }
  }

  private async start(name: string, msg: IncomingMessage) {
    const existing = this.store.findLive(msg.chatJid, agentKey(name));
    if (existing) return this.notice(existing, `Zaten çalışıyor (sahibi: ${existing.ownerName}).`, msg);

    const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'agent'}-${crypto.randomBytes(3).toString('hex')}`;
    const workspace = path.join(config.dataDir, 'workspaces', id);
    fs.mkdirSync(path.join(workspace, 'public'), { recursive: true });
    const agent: AgentRecord = {
      id, name, key: agentKey(name), groupJid: msg.chatJid,
      ownerId: msg.senderId, ownerName: msg.senderName,
      state: 'CREATED', workspace, createdAt: Date.now(), usage: { costUsd: 0, turns: 0 },
      lastContextAt: msg.timestamp,
    };
    this.store.add(agent);

    if (!this.auth.has(msg.senderId) && msg.fromSelf && config.hostUsesLocalLogin) {
      this.auth.set(msg.senderId, { type: 'local' });
    }
    if (this.auth.has(msg.senderId)) return this.activate(agent, msg);

    agent.state = 'AUTHENTICATING';
    this.store.save();
    const code = this.auth.createLinkCode(msg.senderId, () => {
      for (const a of this.store.agents()) if (a.ownerId === msg.senderId && a.state === 'AUTHENTICATING') void this.activate(a);
    });
    const self = this.selfId()?.split('@')[0];
    await this.chat.send(msg.chatJid,
      `🔐 @${msg.senderId.split('@')[0]}, *${name}* senin Claude hesabınla çalışacak.\n\n` +
      `*1.* Bilgisayarında terminale yaz:\n\`claude setup-token\`\n\n` +
      `*2.* Çıkan token'ı bana *özelden* gönder${self ? ` (+${self})` : ''}:\n\`/token ${code} sk-ant-oat...\`\n\n` +
      `_API key de olur (sk-ant-api…). Kod 15 dk geçerli._`,
      { mentions: [msg.senderId], replyTo: msg });
  }

  private async activate(agent: AgentRecord, msg?: IncomingMessage) {
    agent.state = 'IDLE';
    this.store.save();
    await this.say(agent,
      `🟢 *${agent.name}* hazır · @${agent.ownerId.split('@')[0]} başlattı\n\n` +
      `_İş vermek için_ \`@claude ${agent.name} <görev>\` _yaz ya da bu mesajı yanıtla._`,
      msg, [agent.ownerId]);
  }

  private async kill(agent: AgentRecord, msg: IncomingMessage) {
    if (msg.senderId !== agent.ownerId) {
      return this.notice(agent, `⛔ Sadece sahibi (${agent.ownerName}) kapatabilir.`, msg);
    }
    agent.state = 'TERMINATING';
    this.store.save();
    const r = this.runners.get(agent.id);
    if (r) { for (const t of r.queue) void this.chat.react(t.msg, '⏹️'); r.queue = []; r.abort?.abort(); }
    this.runners.delete(agent.id);
    agent.state = 'TERMINATED';
    this.store.save();
    await this.notice(agent, `🔴 Kapatıldı · ${agent.usage.turns} görev · ${this.usageText(agent)}`, msg);
  }

  private statusText(a: AgentRecord) {
    const r = this.runners.get(a.id);
    const state = r?.busy ? '⚙️ çalışıyor' : a.state === 'AUTHENTICATING' ? '🔐 token bekliyor' : '🟢 boşta';
    return `${state}${r?.queue.length ? ` · ${r.queue.length} görev sırada` : ''}\n` +
      `👤 Sahibi: ${a.ownerName}\n📊 ${a.usage.turns} görev · ${this.usageText(a)}\n📁 ${config.publicUrl}/a/${a.id}/`;
  }

  /** Subscription logins have no per-use bill, so show tokens; API keys also show the $ estimate. */
  private usageText(a: AgentRecord) {
    const t = `${fmtTokens(a.usage.tokens ?? 0)} token`;
    return this.auth.get(a.ownerId)?.type === 'apikey' ? `${t} · ~$${a.usage.costUsd.toFixed(2)}` : t;
  }

  // ---------------------------------------------------------------- execution
  private enqueue(agent: AgentRecord, task: Task) {
    if (agent.state === 'AUTHENTICATING') {
      return this.notice(agent, `🔐 Sahibinin (${agent.ownerName}) Claude hesabını bağlaması bekleniyor.`, task.msg);
    }
    let r = this.runners.get(agent.id);
    if (!r) { r = { queue: [], busy: false }; this.runners.set(agent.id, r); }
    r.queue.push(task);
    if (r.busy) void this.chat.react(task.msg, '⏳');
    void this.pump(agent, r);
  }

  private async pump(agent: AgentRecord, r: Runner) {
    if (r.busy) return;
    r.busy = true;
    try {
      while (r.queue.length && !isDead(agent)) await this.runTask(agent, r, r.queue.shift()!);
    } finally {
      r.busy = false;
    }
  }

  private async buildPrompt(agent: AgentRecord, task: Task): Promise<string> {
    const parts: string[] = [];
    const since = Math.max(agent.lastContextAt ?? 0, Date.now() - 3 * 3600_000);
    const seen = this.delivered.get(agent.id) ?? new Set<string>();
    this.delivered.set(agent.id, seen);
    const ctx = (this.history.get(agent.groupJid) ?? [])
      .filter(h => h.ts >= since - 1000 && !seen.has(h.id) && h.id !== task.msg.id && !this.store.agentForMessage(h.id) && !parseCommand(h.text, config.triggers))
      .slice(-25);
    agent.lastContextAt = task.msg.timestamp;
    for (const h of ctx) seen.add(h.id);
    seen.add(task.msg.id);
    if (seen.size > 1000) this.delivered.set(agent.id, new Set([...seen].slice(-500)));
    if (ctx.length) {
      const hhmm = (t: number) => new Date(t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
      parts.push(`<grup_sohbeti açıklama="Son mesajından beri grupta yazılanlar; sana yazılmamış olabilir, bağlam için">\n` +
        ctx.map(h => `[${hhmm(h.ts)} ${h.senderName}]: ${h.text}`).join('\n') + `\n</grup_sohbeti>`);
    }
    if (task.msg.quotedText) parts.push(`(Yanıtladığı mesaj: "${task.msg.quotedText.slice(0, 800)}")`);

    const files: string[] = [];
    for (const [m, label] of [[task.msg.media, 'ek'], [task.msg.quotedMedia, 'yanıtlanan']] as const) {
      if (!m) continue;
      try {
        const buf = await m.download();
        const dir = path.join(agent.workspace, 'inbox');
        fs.mkdirSync(dir, { recursive: true });
        const name = m.fileName?.replace(/[^\w.\-]+/g, '_') || `${label}-${Date.now()}.${EXT[m.mimetype] ?? 'bin'}`;
        fs.writeFileSync(path.join(dir, name), buf);
        files.push(`./inbox/${name}`);
      } catch (e) {
        console.error('media download failed', e);
        parts.push(`(Bir ${m.kind === 'image' ? 'görsel' : 'dosya'} gönderildi ama indirilemedi.)`);
      }
    }
    if (files.length) parts.push(`Gönderilen dosyalar (Read aracıyla bakabilirsin): ${files.join(', ')}`);

    parts.push(`[${task.msg.senderName}]: ${task.text || '(mesaj yok, sadece dosya gönderdi)'}`);
    return parts.join('\n\n');
  }

  private async runTask(agent: AgentRecord, r: Runner, task: Task) {
    const credential = this.auth.get(agent.ownerId);
    if (!credential) {
      return this.notice(agent, `🔐 ${agent.ownerName}'in Claude hesabı bağlı değil. Sahibi agent'ı kill edip yeniden start etmeli.`, task.msg);
    }
    agent.state = 'RUNNING';
    this.store.save();
    r.abort = new AbortController();
    void this.chat.react(task.msg, '⚙️');
    const status = new LiveStatus(this.chat, agent, task.msg, (id) => this.store.indexMessage(id, agent.id));

    void this.chat.typing(agent.groupJid, true);
    const typing = setInterval(() => void this.chat.typing(agent.groupJid, true), 20_000);
    const started = Date.now();

    // Live design view: anything written under ./public shows up at /a/<id>/_live as it is generated.
    // Compare real paths: Claude Code may report /private/var/... for /var/... (macOS symlinks).
    const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
    const publicRoot = real(path.join(agent.workspace, 'public'));
    const inPublic = (f?: string) => {
      if (!f) return undefined;
      const abs = path.resolve(real(agent.workspace), f);
      const resolved = path.join(real(path.dirname(abs)), path.basename(abs));
      const rel = path.relative(publicRoot, resolved);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : undefined;
    };
    const liveUrl = `${config.publicUrl}/a/${agent.id}/_live`;
    liveBus.publish(agent.id, { type: 'activity', state: 'working', text: `${task.msg.senderName}: ${task.text.slice(0, 80)}` });
    const onEvent = (e: ProgressEvent) => {
      if (e.type === 'draft') {
        const rel = inPublic(e.file);
        if (rel && /\.html?$/.test(rel)) {
          liveBus.publish(agent.id, { type: 'draft', path: rel, content: e.content });
          status.setLive(liveUrl);
        }
        return;
      }
      if (e.type === 'tool') {
        liveBus.publish(agent.id, { type: 'activity', state: 'working', text: e.label });
        if (inPublic(e.file)) status.setLive(liveUrl);
      } else if (e.type === 'subagent_start') {
        liveBus.publish(agent.id, { type: 'activity', state: 'working', text: `🧩 ${e.description}` });
      }
      status.push(e);
    };

    let res;
    try {
      const prompt = await this.buildPrompt(agent, task);
      res = await this.runtime.runTurn({ agent, prompt, credential, signal: r.abort.signal, onEvent });
    } finally {
      clearInterval(typing);
      void this.chat.typing(agent.groupJid, false);
      r.abort = undefined;
    }
    const stopped = !res.ok && res.text.includes('Durduruldu');
    const outcome = res.ok ? 'done' : stopped ? 'stopped' : 'failed';
    liveBus.publish(agent.id, { type: 'activity', state: outcome, text: res.ok ? 'Tamamlandı' : res.text.slice(0, 120) });
    await status.finish(outcome, res.tokens);
    void this.chat.react(task.msg, res.ok ? '✅' : stopped ? '⏹️' : '❌');
    if (isDead(agent)) return; // killed while running

    if (res.sessionId) agent.sessionId = res.sessionId;
    if (res.costUsd !== undefined) agent.usage.costUsd = res.costUsd; // cumulative per session
    agent.usage.turns++;
    agent.usage.tokens = (agent.usage.tokens ?? 0) + (res.tokens ?? 0);
    agent.state = res.ok || agent.sessionId ? 'IDLE' : 'FAILED';
    this.store.save();
    if (stopped) return;

    let text = res.text;
    const links = this.changedPublicFiles(agent, started).filter(u => !text.includes(u));
    if (links.length) text += `\n\n${links.slice(0, 5).map(l => `🔗 ${l}`).join('\n')}`;
    await this.say(agent, `🤖 *${agent.name}*\n\n${text}`, task.msg);
  }

  private changedPublicFiles(agent: AgentRecord, since: number): string[] {
    const root = path.join(agent.workspace, 'public');
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.html') && fs.statSync(p).mtimeMs >= since - 1000) {
          out.push(`${config.publicUrl}/a/${agent.id}/${path.relative(root, p).split(path.sep).map(encodeURIComponent).join('/')}`);
        }
      }
    };
    walk(root);
    return out.sort((a, b) => Number(b.endsWith('/index.html')) - Number(a.endsWith('/index.html')));
  }

  /** Short one-line system message from an agent: "🤖 *X* · text" */
  private notice(agent: AgentRecord, text: string, replyTo?: IncomingMessage) {
    return this.say(agent, `🤖 *${agent.name}* · ${text}`, replyTo);
  }

  /** Send as the agent; every message is indexed so replies to it route back here. */
  private async say(agent: AgentRecord, text: string, replyTo?: IncomingMessage, mentions?: string[]) {
    for (const [i, c] of chunk(text, config.maxMessageChars).entries()) {
      const id = await this.chat.send(agent.groupJid, c, { replyTo: i === 0 ? replyTo : undefined, mentions });
      if (id) this.store.indexMessage(id, agent.id);
    }
  }
}

/**
 * One WhatsApp message per task that is edited in place as the agent works:
 *
 *   ⚙️ *X* çalışıyor · 7 adım · 42sn
 *   🧩 Iceberg kaynakları ✅
 *   🔎 Arıyor: iceberg v2 release
 *   📝 Yazıyor: rapor.md
 */
class LiveStatus {
  private id?: string;
  private sentAt = 0;
  private steps = 0;
  private recent: string[] = [];
  private live?: string;
  private subagents: { desc: string; icon: string }[] = [];
  private started = Date.now();
  private lastEdit = 0;
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();

  constructor(private chat: ChatTransport, private agent: AgentRecord, private replyTo: IncomingMessage, private index: (id: string) => void) {}

  push(e: ProgressEvent) {
    if (e.type === 'tool') {
      this.steps++;
      this.recent.push(e.label);
      if (this.recent.length > 3) this.recent.shift();
    } else if (e.type === 'subagent_start') {
      this.steps++;
      this.subagents.push({ desc: e.description, icon: '⏳' });
    } else if (e.type === 'subagent_done') {
      const s = [...this.subagents].reverse().find(x => x.icon === '⏳');
      if (s) s.icon = e.status === 'completed' ? '✅' : e.status === 'failed' ? '❌' : '⏹️';
    }
    this.schedule();
  }

  /** Show the "watch live" link once the agent starts writing a web page. */
  setLive(url: string) {
    if (this.live) return;
    this.live = url;
    this.schedule();
  }

  private elapsed() {
    const s = Math.round((Date.now() - this.started) / 1000);
    return s < 60 ? `${s}sn` : `${Math.floor(s / 60)}dk ${s % 60}sn`;
  }

  private render(final?: 'done' | 'failed' | 'stopped', tokens?: number) {
    const head = final
      ? `${final === 'done' ? '✅' : final === 'failed' ? '❌' : '⏹️'} *${this.agent.name}* ${final === 'done' ? 'bitirdi' : final === 'failed' ? 'hata verdi' : 'durduruldu'} · ${this.steps} adım · ${this.elapsed()}${tokens ? ` · ${fmtTokens(tokens)} token` : ''}`
      : `⚙️ *${this.agent.name}* çalışıyor · ${this.steps} adım · ${this.elapsed()}`;
    const subs = this.subagents.slice(-6).map(s => `🧩 ${s.desc.slice(0, 50)} ${s.icon}`);
    const extra = this.subagents.length > 6 ? [`_+${this.subagents.length - 6} subagent daha_`] : [];
    const live = this.live && !final ? [`👀 *Canlı izle:* ${this.live}`] : [];
    const body = final ? subs : [...live, ...extra, ...subs, ...this.recent.map(r => `_${r}_`)];
    return [head, ...body].join('\n');
  }

  /** Throttle edits: WhatsApp doesn't like a flood of them. */
  private schedule() {
    if (this.timer) return;
    const wait = Math.max(0, 3000 - (Date.now() - this.lastEdit));
    this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, wait);
  }

  private flush(final?: 'done' | 'failed' | 'stopped', tokens?: number) {
    this.chain = this.chain.then(async () => {
      this.lastEdit = Date.now();
      const text = this.render(final, tokens);
      // Edits only work for ~15 min; after that start a fresh status message.
      if (this.id && Date.now() - this.sentAt < 12 * 60_000) return this.chat.edit(this.agent.groupJid, this.id, text);
      this.id = await this.chat.send(this.agent.groupJid, text, { replyTo: this.replyTo });
      this.sentAt = Date.now();
      if (this.id) this.index(this.id);
    });
    return this.chain;
  }

  async finish(result: 'done' | 'failed' | 'stopped', tokens?: number) {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Quick tasks never showed a status message: don't add noise afterwards.
    if (!this.id && this.steps < 2) return this.chain;
    return this.flush(result, tokens);
  }
}

function fmtTokens(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

const isDead = (a: AgentRecord) => a.state === 'TERMINATED' || a.state === 'TERMINATING';

function chunk(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}
