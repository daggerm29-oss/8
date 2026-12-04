import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Cdp } from '../../src/preview/browser.ts';

/**
 * Headless Chrome on the host driven over CDP, for tests of page-level components (PageSession, TelemetryCollector)
 * that do not depend on the contained browser's sandbox (which needs a private /proc, unavailable on some hosts).
 */
export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); });
  });
}

export async function launchChrome(chrome: string, viewport = { width: 1280, height: 800 }): Promise<{ cdp: Cdp; close: () => void }> {
  const port = await freePort();
  const proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'helix-chrome-'))}`, `--remote-debugging-port=${port}`, 'about:blank'], { stdio: 'ignore', detached: true });
  const close = () => { try { if (proc.pid) process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ } };
  try {
    let page: { type: string; webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 200 && !page; i++) {
      try { page = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((p) => p.type === 'page'); } catch { /* not up yet */ }
      if (!page) await new Promise((r) => setTimeout(r, 100));
    }
    if (!page) throw new Error('Chrome did not expose a page target');
    const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    const cdp = new Cdp(ws);
    await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable', 'Accessibility.enable'].map((m) => cdp.send(m)));
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
    return { cdp, close: () => { ws.close(); close(); } };
  } catch (e) {
    close();
    throw e;
  }
}
