import { spawn, spawnSync } from 'node:child_process';

/**
 * Cloudflare quick tunnel: exposes the artifact server at https://<random>.trycloudflare.com,
 * so links work outside the home network and never reveal the machine's IP.
 * The URL changes on every restart.
 */
export async function startTunnel(port: number): Promise<string | null> {
  const bin = spawnSync('which', ['cloudflared']).stdout?.toString().trim();
  if (!bin) return null;
  const p = spawn(bin, ['tunnel', '--url', `http://localhost:${port}`, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'] });
  process.on('exit', () => p.kill());
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 30_000);
    const onData = (d: Buffer) => {
      const m = d.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', () => { clearTimeout(timer); resolve(null); });
  });
}
