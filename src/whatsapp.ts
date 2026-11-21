import path from 'node:path';
import makeWASocket, {
  DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, isJidGroup, jidNormalizedUser,
  normalizeMessageContent, useMultiFileAuthState, type proto, type WAMessage, type WAMessageKey, type WASocket,
} from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config } from './config.js';
import type { ChatTransport, IncomingMessage, Media } from './orchestrator.js';

type Handler = (m: IncomingMessage) => void | Promise<void>;
const logger = pino({ level: 'warn' }) as any;

/** WhatsApp Web (multi-device) adapter via Baileys. Unofficial: use a spare number. */
export class WhatsAppTransport implements ChatTransport {
  private sock?: WASocket;
  private raw = new Map<string, WAMessage>();        // incoming, for quoting + reactions
  private sentKeys = new Map<string, WAMessageKey>(); // outgoing, for edits; also "ignore our own output"
  private startedAt = Math.floor(Date.now() / 1000);

  constructor(private onMessage: Handler) {}

  selfId() { return this.sock?.user?.id ? jidNormalizedUser(this.sock.user.id) : undefined; }
  private selfUsers(): string[] {
    const u = this.sock?.user as { id?: string; lid?: string } | undefined;
    return [u?.id, u?.lid].filter(Boolean).map(j => jidNormalizedUser(j!).split('@')[0]);
  }

  async connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(config.dataDir, 'wa-auth'));
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined as any }));
    const sock = makeWASocket({ auth: state, version, logger, markOnlineOnConnect: false });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    if (process.env.PAIR_PHONE && !state.creds.registered) {
      setTimeout(async () => {
        const code = await sock.requestPairingCode(process.env.PAIR_PHONE!.replace(/\D/g, ''));
        console.log(`\n📱 WhatsApp > Bağlı cihazlar > Telefon numarasıyla bağla → kod: ${code}\n`);
      }, 3000);
    }

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr && !process.env.PAIR_PHONE) {
        console.log('\n📱 WhatsApp > Bağlı cihazlar > Cihaz bağla ile bu QR kodu okut:\n');
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') console.log(`✅ WhatsApp bağlandı: ${this.selfId()}`);
      if (connection === 'close') {
        const code = (lastDisconnect?.error as any)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          console.error('❌ WhatsApp oturumu kapatıldı. data/wa-auth klasörünü silip yeniden bağlan.');
          process.exit(1);
        }
        console.warn(`WhatsApp bağlantısı yenileniyor (${code})…`);
        setTimeout(() => void this.connect(), 2000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const m of messages) {
        try {
          const inc = this.toIncoming(m);
          if (inc) await this.onMessage(inc);
        } catch (e) { console.error('message handling failed', e); }
      }
    });
  }

  private mediaOf(msg: WAMessage, content: proto.IMessage | undefined): Media | undefined {
    if (!content) return undefined;
    const img = content.imageMessage, doc = content.documentMessage;
    if (!img && !doc) return undefined;
    const mimetype = (img?.mimetype || doc?.mimetype || 'application/octet-stream').split(';')[0];
    return {
      kind: img ? 'image' : 'document',
      mimetype,
      fileName: doc?.fileName ?? undefined,
      download: async () => downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: this.sock!.updateMediaMessage }) as Promise<Buffer>,
    };
  }

  private toIncoming(m: WAMessage): IncomingMessage | null {
    const id = m.key.id;
    const chatJid = m.key.remoteJid;
    if (!id || !chatJid || !m.message || chatJid === 'status@broadcast') return null;
    if (this.sentKeys.has(id)) return null;
    if (Number(m.messageTimestamp ?? 0) < this.startedAt - 30) return null; // history sync / old

    const content = normalizeMessageContent(m.message);
    if (!content || content.reactionMessage || content.protocolMessage) return null;
    const ext = content.extendedTextMessage;
    let text = content.conversation || ext?.text || content.imageMessage?.caption || content.videoMessage?.caption || content.documentMessage?.caption || '';
    const media = this.mediaOf(m, content);
    if (!text && !media) return null;
    const ctx = ext?.contextInfo ?? content.imageMessage?.contextInfo ?? content.documentMessage?.contextInfo ?? content.videoMessage?.contextInfo ?? undefined;

    // A real @mention of the bot shows up as "@<number>": treat it like "@claude".
    const selfUsers = this.selfUsers();
    for (const j of ctx?.mentionedJid ?? []) {
      const u = jidNormalizedUser(j).split('@')[0];
      if (selfUsers.includes(u)) text = text.replace(new RegExp(`@${u}\\b`), `@${config.triggers[0]}`);
    }

    const isGroup = !!isJidGroup(chatJid);
    const fromSelf = !!m.key.fromMe;
    const senderId = fromSelf ? this.selfId()! : jidNormalizedUser(isGroup ? m.key.participant! : chatJid);
    if (!senderId) return null;

    let quotedMedia: Media | undefined;
    const q = ctx?.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : undefined;
    if (q && ctx?.stanzaId) {
      const fake: WAMessage = { key: { remoteJid: chatJid, id: ctx.stanzaId, participant: ctx.participant }, message: ctx.quotedMessage! };
      quotedMedia = this.mediaOf(fake, q);
    }

    this.raw.set(id, m);
    if (this.raw.size > 2000) this.raw.delete(this.raw.keys().next().value!);

    return {
      id, chatJid, isGroup, senderId, fromSelf,
      senderName: m.pushName || senderId.split('@')[0],
      text,
      timestamp: Number(m.messageTimestamp ?? Date.now() / 1000) * 1000,
      quotedId: ctx?.stanzaId ?? undefined,
      quotedText: q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || undefined,
      media, quotedMedia,
    };
  }

  async send(chatJid: string, text: string, opts: { mentions?: string[]; replyTo?: IncomingMessage } = {}) {
    if (!this.sock) return undefined;
    const quoted = opts.replyTo ? this.raw.get(opts.replyTo.id) : undefined;
    try {
      const sent = await this.sock.sendMessage(chatJid, { text, mentions: opts.mentions }, quoted ? { quoted } : undefined);
      const key = sent?.key;
      if (key?.id) {
        this.sentKeys.set(key.id, key);
        if (this.sentKeys.size > 5000) this.sentKeys.delete(this.sentKeys.keys().next().value!);
      }
      return key?.id ?? undefined;
    } catch (e) {
      console.error('send failed', e);
      return undefined;
    }
  }

  async edit(chatJid: string, msgId: string, text: string) {
    const key = this.sentKeys.get(msgId);
    if (!this.sock || !key) return;
    await this.sock.sendMessage(chatJid, { text, edit: key }).catch(e => console.error('edit failed', e));
  }

  async react(msg: IncomingMessage, emoji: string) {
    const raw = this.raw.get(msg.id);
    if (!this.sock || !raw) return;
    await this.sock.sendMessage(msg.chatJid, { react: { text: emoji, key: raw.key } }).catch(() => {});
  }

  async typing(chatJid: string, on: boolean) {
    await this.sock?.sendPresenceUpdate(on ? 'composing' : 'paused', chatJid).catch(() => {});
  }
}
