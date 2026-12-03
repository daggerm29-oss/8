import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
// R1.24 manual probe (not the Accept test). Usage from packages/engine:
// node test/helpers/telemetry-probe.wip.ts <appDir> "<dev cmd>" <port> <file> "<code that breaks the build>"
import { Cdp } from '../../src/preview/browser.ts';
import { TelemetryCollector } from '../../src/preview/telemetry.ts';

const [, , appDir, cmd, portStr, file, breakWith] = process.argv;
const port = Number(portStr);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const server = spawn('bash', ['-lc', cmd], { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'c-'))}`, '--remote-debugging-port=9555', 'about:blank'], { stdio: 'ignore', detached: true });
try {
  for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.status < 500) break; } catch { /* not up */ } await sleep(500); }
  let pages: any[] = [];
  for (let i = 0; i < 50 && !pages.length; i++) { try { pages = (await (await fetch('http://127.0.0.1:9555/json/list')).json()).filter((p: any) => p.type === 'page'); } catch { await sleep(200); } }
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  const cdp = new Cdp(ws as never);
  await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable'].map((m) => cdp.send(m)));
  let lastAt = 0;
  const tel = new TelemetryCollector(cdp, { workspaceRoot: appDir, onProblems: (p) => { lastAt = Date.now(); console.log('[v0] problems', Date.now(), JSON.stringify(p.map(({ stack: _s, detail: _d, ...x }) => x))); } });
  await tel.install();
  await cdp.send('Page.navigate', { url: `http://${process.env.PROBE_HOST ?? '127.0.0.1'}:${port}/` });
  await sleep(Number(process.env.LOAD_MS ?? 6000));
  const t0 = Date.now();
  await cdp.send('Runtime.evaluate', { expression: `setTimeout(() => { const b = document.querySelector('button'); b && b.click(); }, 0)` });
  await sleep(1500);
  console.log('[v0] exception latency ms (from trigger):', lastAt - t0);
  console.log('[v0] vitals', JSON.stringify(await tel.metrics()));
  console.log('[v0] marks', JSON.stringify(tel.marks));
  if (file && breakWith) {
    const orig = readFileSync(join(appDir, file), 'utf8');
    writeFileSync(join(appDir, file), orig + breakWith);
    await sleep(8000);
    console.log('[v0] build', JSON.stringify(tel.build));
    const dump = await cdp.send<any>('Runtime.evaluate', { expression: `[...document.querySelectorAll('nextjs-portal, vite-error-overlay')].map(p => p.tagName + ': ' + (p.shadowRoot ? [...p.shadowRoot.querySelectorAll('[data-nextjs-dialog-header], #nextjs__container_errors_desc, [data-with-open-in-editor-link], [data-nextjs-codeframe], [data-nextjs-terminal], [data-nextjs-dialog]')].map(e => e.tagName + JSON.stringify([...e.attributes].map(a => a.name)) + ' => ' + e.textContent.slice(0, 300)).join(' || ') : '')).join('\\n----\\n')`, returnByValue: true });
    console.log('[v0] overlay DOM', String(dump.result.value).slice(0, 5000));
    writeFileSync(join(appDir, file), orig);
    await sleep(8000);
    console.log('[v0] build after fix', JSON.stringify(tel.build));
  }
  ws.close();
} finally {
  try { process.kill(-server.pid!, 'SIGKILL'); } catch { /* gone */ }
  try { process.kill(-chrome.pid!, 'SIGKILL'); } catch { /* gone */ }
  console.log('[v0] server log tail', log.slice(-600));
}
process.exit(0);
