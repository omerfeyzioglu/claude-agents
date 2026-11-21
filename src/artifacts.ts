import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { config } from './config.js';
import { liveBus, type LiveEvent } from './live.js';
import { livePage } from './live-page.js';
import type { Store } from './store.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.pdf': 'application/pdf',
};
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Most recently modified .html under public/, relative path (index.html wins ties). */
export function latestHtml(root: string): string | undefined {
  let best: { rel: string; t: number } | undefined;
  const walk = (dir: string) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.html?$/.test(e.name)) {
        const t = fs.statSync(p).mtimeMs + (e.name === 'index.html' ? 1 : 0);
        if (!best || t > best.t) best = { rel: path.relative(root, p).split(path.sep).join('/'), t };
      }
    }
  };
  walk(root);
  return best?.rel;
}

/** Watch an agent's public/ folder and publish saved pages to its live viewers. */
const watchers = new Map<string, fs.FSWatcher>();
function watchPublic(agentId: string, root: string) {
  if (watchers.has(agentId)) return;
  fs.mkdirSync(root, { recursive: true });
  let timer: NodeJS.Timeout | undefined;
  let changed: string | undefined;
  try {
    const w = fs.watch(root, { recursive: true }, (_ev, name) => {
      if (!name) return;
      const rel = String(name).split(path.sep).join('/');
      if (rel.startsWith('.') || rel.includes('node_modules')) return;
      // Prefer the html that changed; for css/js changes reload the latest page.
      changed = /\.html?$/.test(rel) ? rel : changed ?? latestHtml(root);
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (changed && fs.existsSync(path.join(root, changed))) liveBus.publish(agentId, { type: 'file', path: changed });
        changed = undefined;
      }, 300);
    });
    watchers.set(agentId, w);
  } catch (e) { console.error('watch failed', e); }
}

/** Serves each agent's ./public folder at /a/<agentId>/... plus a live view at /a/<agentId>/_live */
export function startArtifactServer(store: Store) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/a\/([a-z0-9-]+)(\/.*)?$/);
    const agent = m ? store.byId(m[1]) : undefined;
    if (!m || !agent) { res.writeHead(404).end('not found'); return; }
    if (!m[2]) { res.writeHead(302, { Location: `/a/${agent.id}/` }).end(); return; }
    const root = path.join(agent.workspace, 'public');

    if (m[2] === '/_live') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(livePage(agent.name, agent.id));
      return;
    }
    if (m[2] === '/_events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const send = (e: LiveEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      watchPublic(agent.id, root);
      const snap = liveBus.snapshot(agent.id);
      if (!snap.some(e => e.type === 'file' || e.type === 'draft')) {
        const latest = latestHtml(root);
        if (latest) send({ type: 'file', path: latest });
      }
      snap.forEach(send);
      liveBus.on(agent.id, send);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000); // keeps tunnels/proxies from closing it
      req.on('close', () => { clearInterval(ping); liveBus.off(agent.id, send); });
      return;
    }

    let file = path.join(root, decodeURIComponent(m[2]));
    if (!file.startsWith(root + path.sep) && file !== root) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      const index = path.join(file, 'index.html');
      if (fs.existsSync(index)) file = index;
      else {
        const items = fs.readdirSync(file).filter(f => !f.startsWith('.'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>${esc(agent.name)}</title>` +
          `<body style="font:16px system-ui;margin:24px"><h2>🤖 ${esc(agent.name)}</h2><p><a href="_live">👀 Canlı izle</a></p>` +
          `<ul>${items.map(f => `<li><a href="${encodeURIComponent(f)}">${esc(f)}</a>`).join('') || '<li>(henüz boş)'}</ul>`);
        return;
      }
    }
    if (!fs.existsSync(file)) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(config.port);
  return server;
}
