import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Credential } from './auth.js';
import { config } from './config.js';
import type { AgentRecord } from './store.js';

export interface TurnInput {
  agent: AgentRecord;
  prompt: string;
  credential: Credential;
  signal: AbortSignal;
  onEvent: (e: ProgressEvent) => void;
}
export type ProgressEvent =
  | { type: 'tool'; label: string; file?: string }
  | { type: 'subagent_start'; description: string }
  | { type: 'subagent_done'; status: 'completed' | 'failed' | 'stopped'; summary: string }
  /** A Write tool call still being generated: the file content so far. */
  | { type: 'draft'; file: string; content: string };

/**
 * Pull file_path and the (possibly unfinished) "content" string out of a partial JSON
 * tool input such as {"file_path":"a.html","content":"<html><bo
 */
export function parsePartialWrite(json: string): { file?: string; content?: string } {
  const fm = json.match(/"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const file = fm ? JSON.parse(`"${fm[1]}"`) as string : undefined;
  const cm = /"content"\s*:\s*"/.exec(json);
  if (!cm) return { file };
  let raw = '';
  for (let i = cm.index + cm[0].length; i < json.length; i++) {
    const c = json[i];
    if (c === '\\') { if (i + 1 >= json.length) break; raw += c + json[++i]; continue; }
    if (c === '"') break;
    raw += c;
  }
  raw = raw.replace(/\\u[0-9a-fA-F]{0,3}$/, ''); // cut an unfinished \uXXXX escape
  try { return { file, content: JSON.parse(`"${raw}"`) }; } catch { return { file }; }
}

const short = (s: unknown, n = 60) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const base = (p: unknown) => String(p ?? '').split('/').pop();
const host = (u: unknown) => { try { return new URL(String(u)).hostname.replace(/^www\./, ''); } catch { return short(u, 40); } };

/** Turn a tool call into a short, human line for the WhatsApp status message. */
export function toolLabel(name: string, input: any): string | null {
  switch (name) {
    case 'WebSearch': return `🔎 Arıyor: ${short(input?.query)}`;
    case 'WebFetch': return `🌐 Okuyor: ${host(input?.url)}`;
    case 'Bash': return `💻 ${short(input?.description || input?.command)}`;
    case 'Write': return `📝 Yazıyor: ${base(input?.file_path)}`;
    case 'Edit': case 'MultiEdit': return `✏️ Düzenliyor: ${base(input?.file_path)}`;
    case 'Read': return `📖 Okuyor: ${base(input?.file_path)}`;
    case 'Glob': case 'Grep': return `🔍 Dosyalarda arıyor`;
    case 'TodoWrite': return `📋 Plan yaptı`;
    case 'Agent': case 'Task': return null; // reported via subagent events
    default: return `🔧 ${name.replace(/^mcp__/, '')}`;
  }
}
export interface TurnResult {
  ok: boolean;
  text: string;
  sessionId?: string;
  costUsd?: number;
  /** Tokens processed this turn (input + cache writes + output; cache reads excluded). */
  tokens?: number;
}

/** Anything that can execute one agent turn. Swap implementations without touching WhatsApp code. */
export interface AgentRuntime {
  runTurn(input: TurnInput): Promise<TurnResult>;
}

/** Hosts Bash may reach (package installs, CDNs). WebSearch/WebFetch are separate tools and unaffected. */
const SANDBOX_DOMAINS = [
  'registry.npmjs.org', '*.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'github.com', '*.githubusercontent.com', 'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com',
];

/** A path as written and as resolved (macOS: /var -> /private/var), since sandbox rules don't follow links. */
function spellings(...paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const clean = p.replace(/\/+$/, '');
    out.add(clean);
    try { out.add(fs.realpathSync(clean)); } catch {}
  }
  return [...out];
}

const CLAUDE_TMP = [`/tmp/claude-${process.getuid?.() ?? 0}`, `/private/tmp/claude-${process.getuid?.() ?? 0}`];

const AUTH_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'];

/**
 * Only these host env vars reach the agent. Everything else (AWS_*, GITHUB_TOKEN, API keys you exported…)
 * stays out, so `env` inside the agent shows nothing secret.
 */
const ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'NODE_EXTRA_CA_CERTS'];

/** Build the subprocess env so each agent runs strictly on its owner's credential. */
export function envFor(cred: Credential, ownerId: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (ENV_ALLOW.includes(k) || k.startsWith('LC_')) env[k] = v;
  if (cred.type === 'local') return env; // host's own `claude` login (keychain + ~/.claude)
  for (const k of AUTH_ENV) delete env[k];
  if (cred.type === 'oauth') env.CLAUDE_CODE_OAUTH_TOKEN = cred.token;
  else env.ANTHROPIC_API_KEY = cred.token;
  // Separate Claude config/session dir per owner: no shared login, no shared history.
  const dir = path.join(config.dataDir, 'users', crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 16), 'claude');
  fs.mkdirSync(dir, { recursive: true });
  env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

function systemAppend(agent: AgentRecord) {
  const base = `${config.publicUrl}/a/${agent.id}/`;
  return `
You are "${agent.name}", a Claude Code agent living in a WhatsApp group of friends. Started by ${agent.ownerName}.
- Each user message is prefixed with the sender's name, e.g. "[Ayşe]: ...". Several people may talk to you; keep track of who asked what.
- A <grup_sohbeti> block may precede the request: recent group messages that were not addressed to you. Use it to understand references like "the problem above", but only act on the final request.
- Images/files people send are saved under ./inbox/ and listed in the message; open them with the Read tool.
- People see a live status of your tool calls, so don't narrate steps; just give the result.
- Your final answer is posted to WhatsApp. Keep it readable on a phone: short paragraphs, WhatsApp formatting (*bold*, _italic_, \`code\`), no markdown tables or headings. Reply in the language the user wrote in.
- For long outputs (reports, code), write files into the workspace and summarise in chat.
- To share something people can open in a browser (HTML app, dashboard, diagram, report), put it under ./public/ — it is served at ${base}<path> (e.g. ./public/index.html -> ${base}index.html). This base URL can change between restarts; always use this one, not one from earlier in the conversation. Prefer self-contained static HTML (CDN scripts are fine). Include the URL in your answer.
- Friends watch web designs being built live: write a page with a single Write call, top to bottom (styles in <head> first, then the visible content in reading order), so it renders progressively. For changes to an existing page, prefer Edit.
- Use subagents (the Agent/Task tool) for parallelisable research or work when it helps or when asked.`;
}

export class ClaudeCodeRuntime implements AgentRuntime {
  async runTurn({ agent, prompt, credential, signal, onEvent }: TurnInput): Promise<TurnResult> {
    const abortController = new AbortController();
    signal.addEventListener('abort', () => abortController.abort(), { once: true });

    // Private temp dir inside the workspace, since the shared temp folders are denied below.
    const tmp = path.join(agent.workspace, '.tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const options: Options = {
      cwd: agent.workspace,
      resume: agent.sessionId,
      env: { ...envFor(credential, agent.ownerId), TMPDIR: tmp + '/', CLAUDE_CODE_TMPDIR: tmp },
      abortController,
      model: config.model,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // No user/project settings: the agent can't add hooks, MCP servers or permission rules by writing
      // a .claude/settings.json into its own workspace, and your ~/.claude config (MCP servers etc.) isn't loaded.
      settingSources: [],
      settings: {
        permissions: {
          // File tools (Read/Grep/Glob/Write/Edit) are refused outside the agent's workspace in every mode,
          // and the sandbox applies the same rule to Bash.
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          denyInsteadOfPrompting: true, // nobody to ask on WhatsApp: anything that would prompt is denied
        },
      },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend(agent) },
      includePartialMessages: true, // stream Write contents for the live design view
      sandbox: {
        enabled: config.sandbox,
        failIfUnavailable: true,         // never silently run Bash unsandboxed
        allowUnsandboxedCommands: false, // the model can't opt a command out of the sandbox
        autoAllowBashIfSandboxed: true,
        network: { allowedDomains: SANDBOX_DOMAINS },
        // The sandbox already hides your home folder; also hide the bot's own data (tokens, other agents)
        // and the shared temp folders, then re-open only this agent's workspace.
        filesystem: {
          denyRead: spellings(config.dataDir, os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'),
          allowRead: spellings(agent.workspace),
          // + write-only access to /tmp/claude-<uid>, where Claude Code's shell drops its cwd-tracking file.
          // It stays unreadable, so other Claude sessions' temp files remain hidden.
          allowWrite: [...spellings(agent.workspace), ...CLAUDE_TMP],
        },
      },
    };

    let sessionId = agent.sessionId;
    // A Write tool call currently streaming in (top-level agent only).
    let writing: { json: string; lastEmit: number; lastLen: number } | null = null;
    const emitDraft = (force: boolean) => {
      if (!writing) return;
      if (!force && Date.now() - writing.lastEmit < 400) return;
      const { file, content } = parsePartialWrite(writing.json);
      if (!file || content === undefined || content.length === writing.lastLen) return;
      writing.lastEmit = Date.now();
      writing.lastLen = content.length;
      onEvent({ type: 'draft', file, content });
    };

    try {
      for await (const msg of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
        if ('session_id' in msg && msg.session_id) sessionId = msg.session_id;

        if (msg.type === 'stream_event' && msg.parent_tool_use_id === null) {
          const ev = msg.event;
          if (ev.type === 'content_block_start' && ev.content_block.type === 'tool_use' && ev.content_block.name === 'Write') {
            writing = { json: '', lastEmit: 0, lastLen: -1 };
          } else if (ev.type === 'content_block_delta' && ev.delta.type === 'input_json_delta' && writing) {
            writing.json += ev.delta.partial_json;
            emitDraft(false);
          } else if (ev.type === 'content_block_stop' && writing) {
            emitDraft(true);
            writing = null;
          }
        } else if (msg.type === 'assistant' && msg.parent_tool_use_id === null) {
          for (const block of msg.message.content) {
            if (block.type !== 'tool_use') continue;
            const label = toolLabel(block.name, block.input);
            const file = (block.input as any)?.file_path;
            if (label) onEvent({ type: 'tool', label, file: typeof file === 'string' ? file : undefined });
          }
        } else if (msg.type === 'system' && msg.subtype === 'task_started') {
          onEvent({ type: 'subagent_start', description: msg.description });
        } else if (msg.type === 'system' && msg.subtype === 'task_notification') {
          onEvent({ type: 'subagent_done', status: msg.status, summary: msg.summary ?? '' });
        } else if (msg.type === 'result') {
          const cost = msg.total_cost_usd;
          const u = msg.usage;
          const tokens = (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.output_tokens ?? 0);
          if (msg.subtype === 'success') return { ok: true, text: msg.result || '(boş yanıt)', sessionId, costUsd: cost, tokens };
          return { ok: false, text: `⚠️ Görev tamamlanamadı (${msg.subtype}).`, sessionId, costUsd: cost, tokens };
        }
      }
      return { ok: false, text: '⚠️ Claude Code sonuç döndürmeden kapandı.', sessionId };
    } catch (err: any) {
      if (signal.aborted) return { ok: false, text: '⏹️ Durduruldu.', sessionId };
      const m = String(err?.message ?? err);
      const authHint = /auth|401|login|credential|api key|token/i.test(m)
        ? '\nGiriş bilgisi geçersiz olabilir. Sahibi `@claude logout` yazıp yeniden token bağlayabilir.' : '';
      return { ok: false, text: `❌ Hata: ${m.slice(0, 400)}${authHint}`, sessionId };
    }
  }
}
