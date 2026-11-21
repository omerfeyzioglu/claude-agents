import { startArtifactServer } from './artifacts.js';
import { AuthManager } from './auth.js';
import { config } from './config.js';
import { Orchestrator } from './orchestrator.js';
import { ClaudeCodeRuntime } from './runtime.js';
import { Store } from './store.js';
import { startTunnel } from './tunnel.js';
import { WhatsAppTransport } from './whatsapp.js';

const store = new Store(config.dataDir);
const auth = new AuthManager(config.dataDir);
let orchestrator: Orchestrator;
const wa = new WhatsAppTransport(m => orchestrator.handle(m));
orchestrator = new Orchestrator(store, auth, new ClaudeCodeRuntime(), wa, () => wa.selfId());

startArtifactServer(store);

// Public links: explicit PUBLIC_URL > Cloudflare tunnel (hides your IP, works anywhere) > LAN address.
if (!process.env.PUBLIC_URL && process.env.TUNNEL !== 'false') {
  console.log('🚇 Tünel açılıyor…');
  const url = await startTunnel(config.port);
  if (url) config.publicUrl = url;
  else console.warn('⚠️ Tünel açılamadı (cloudflared kurulu mu?). Linkler sadece ev ağında açılır ve IP adresini gösterir.');
}
console.log(`🌐 Linkler: ${config.publicUrl}/a/<agent>/`);

await wa.connect();

const shutdown = () => { store.flush(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
