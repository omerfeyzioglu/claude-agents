const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** The "canlı izle" page: the design rendering live while the agent writes it. */
export function livePage(agentName: string, agentId: string) {
  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(agentName)} · canlı</title>
<style>
  :root { --bar: #0d1117; --fg: #e6edf3; --muted: #8b949e; --live: #3fb950; --warn: #d29922; --bad: #f85149; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #fff; font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  header { position: fixed; inset: 0 0 auto 0; height: 52px; z-index: 3; display: flex; align-items: center; gap: 10px;
           padding: 0 16px; padding-top: env(safe-area-inset-top); background: var(--bar); color: var(--fg); }
  .name { font-weight: 600; white-space: nowrap; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
          background: #21262d; color: var(--muted); font-size: 12px; white-space: nowrap; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .working .dot { background: var(--live); animation: pulse 1.2s infinite; }
  .working { color: var(--live); }
  .done .dot { background: var(--live); } .failed .dot, .stopped .dot { background: var(--bad); }
  .activity { flex: 1; min-width: 0; color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header a { color: var(--fg); font-size: 12px; text-decoration: none; opacity: .8; white-space: nowrap; }
  @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .25 } }
  .stage { position: fixed; inset: 52px 0 0 0; }
  iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; transition: opacity .15s; }
  .empty { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; color: #57606a; background: #f6f8fa; z-index: 2; }
  .empty b { display: block; font-size: 40px; margin-bottom: 8px; }
  .typing { position: fixed; right: 12px; bottom: 12px; z-index: 3; padding: 6px 12px; border-radius: 999px;
            background: rgba(13,17,23,.85); color: #fff; font-size: 12px; display: none; }
  .typing.on { display: block; }
</style>
</head>
<body>
<header>
  <span class="name">🤖 ${esc(agentName)}</span>
  <span id="pill" class="pill"><span class="dot"></span><span id="state">bağlanıyor</span></span>
  <span id="activity" class="activity"></span>
  <a id="open" href="./" target="_blank" rel="noopener">Aç ↗</a>
</header>
<div class="stage">
  <iframe id="f0" title="önizleme"></iframe>
  <iframe id="f1" title="önizleme" style="opacity:0"></iframe>
  <div id="empty" class="empty"><div><b>🎨</b>Tasarım bekleniyor…<br><small>Agent sayfayı yazmaya başlayınca burada canlı oluşacak.</small></div></div>
</div>
<div id="typing" class="typing">✍️ yazıyor…</div>
<script>
const base = '/a/${agentId}/';
const frames = [document.getElementById('f0'), document.getElementById('f1')];
let active = 0, busy = false, pending = null, scrollY = 0;
const $ = id => document.getElementById(id);
const labels = { working: 'canlı · çalışıyor', done: 'bitti', failed: 'hata', stopped: 'durduruldu' };

// Double-buffered iframe swap: the next frame loads hidden, then fades in. No white flashes.
function show(load) {
  if (busy) { pending = load; return; }
  busy = true;
  const cur = frames[active], next = frames[1 - active];
  try { scrollY = cur.contentWindow.scrollY || scrollY; } catch {}
  next.onload = () => {
    try { next.contentWindow.scrollTo(0, scrollY); } catch {}
    next.style.opacity = 1; cur.style.opacity = 0; next.style.zIndex = 1; cur.style.zIndex = 0;
    active = 1 - active; busy = false; $('empty').style.display = 'none';
    if (pending) { const p = pending; pending = null; show(p); }
  };
  load(next);
}
function showDraft(path, html) {
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  const withBase = '<base href="' + base + dir + '">' + html;
  const body = html.search(/<body[\s>]/i) >= 0;
  $('typing').textContent = (body ? '✍️ sayfa yazılıyor' : '🎨 stiller yazılıyor') + ' · ' + (html.length / 1000).toFixed(1) + 'k';
  $('typing').classList.add('on');
  show(f => { f.srcdoc = withBase; });
}
function showFile(path) {
  $('typing').classList.remove('on');
  $('open').href = base + path;
  show(f => { f.removeAttribute('srcdoc'); f.src = base + path + '?t=' + Date.now(); });
}

const es = new EventSource(base + '_events');
es.onmessage = m => {
  const e = JSON.parse(m.data);
  if (e.type === 'activity') {
    $('pill').className = 'pill ' + e.state;
    $('state').textContent = labels[e.state] || e.state;
    $('activity').textContent = e.text || '';
    if (e.state !== 'working') $('typing').classList.remove('on');
  } else if (e.type === 'draft') showDraft(e.path, e.content);
  else if (e.type === 'file') showFile(e.path);
};
es.onopen = () => { if ($('state').textContent !== labels.working) $('state').textContent = $('pill').className.includes(' ') ? $('state').textContent : 'bekliyor'; };
es.onerror = () => { $('state').textContent = 'yeniden bağlanıyor'; };
</script>
</body>
</html>`;
}
