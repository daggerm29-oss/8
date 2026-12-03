import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { Cdp, findChrome } from '../src/preview/browser.ts';
import { TelemetryCollector, type BrowserProblem } from '../src/preview/telemetry.ts';
import { Db } from '../src/storage/db.ts';
import { listProblems, recordBrowserProblems } from '../src/workspace/problems.ts';

// R1.24 Accept (F-PRV-3, FR-22): real Vite and Next.js dev servers from fixtures/m1/frameworks, a real headless
// Chrome over CDP, and the TelemetryCollector feeding the workspace Problems store.
const FIXTURES = resolve(import.meta.dirname, '../../../fixtures/m1/frameworks');
const chrome = findChrome();
const hasPnpm = spawnSync('pnpm', ['--version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); });
  });
}

async function until<T>(fn: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

interface App { name: 'vite' | 'next'; dir: string; dev: (port: number) => string[]; file: string; throwLine: number; breakWith: string; brokenLine: number }

function prepare(name: 'vite' | 'next'): App {
  const dir = mkdtempSync(join(tmpdir(), `helix-tel-${name}-`));
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  if (name === 'vite') {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'app.ts'), [
      'export function boom(label: string): never {',
      '  throw new Error(`boom from ${label}`);',
      '}',
      "performance.mark('helix-app-ready');",
      "const b = document.createElement('button');",
      "b.textContent = 'Crash';",
      "b.addEventListener('click', () => boom('vite'));",
      'document.body.append(b);',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'index.html'), `${readFileSync(join(dir, 'index.html'), 'utf8')}<script type="module" src="/src/app.ts"></script>\n`);
  } else {
    writeFileSync(join(dir, 'app', 'crash.tsx'), [
      "'use client';",
      "if (typeof window !== 'undefined') performance.mark('helix-app-ready');",
      'export function Crash() {',
      "  return <button onClick={() => { throw new Error('boom from next'); }}>Crash</button>;",
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'app', 'page.tsx'), "import { Crash } from './crash';\nexport default function Page() { return <main><h1>Hello next</h1><Crash /></main>; }\n");
  }
  const install = spawnSync('pnpm', ['install', '--ignore-workspace', '--ignore-scripts', '--prefer-offline', '--silent'], { cwd: dir, encoding: 'utf8', timeout: 240_000 });
  assert.equal(install.status, 0, `pnpm install in ${name} fixture failed: ${install.stderr?.slice(-500)}`);
  return name === 'vite'
    ? { name, dir, dev: (p) => ['exec', 'vite', '--port', String(p), '--strictPort', '--host', '127.0.0.1'], file: 'src/app.ts', throwLine: 2, breakWith: '\nconst broken = ;\n', brokenLine: 10 }
    : { name, dir, dev: (p) => ['exec', 'next', 'dev', '-p', String(p), '-H', '127.0.0.1'], file: 'app/crash.tsx', throwLine: 4, breakWith: '\nconst broken = ;\n', brokenLine: 7 };
}

const kill = (p?: ChildProcess) => { try { if (p?.pid) process.kill(-p.pid, 'SIGKILL'); } catch { /* already gone */ } };

for (const name of ['vite', 'next'] as const) {
  test(`${name}: uncaught error source-maps to file:line and reaches Problems ≤ 500 ms; Web Vitals, marks and dev-overlay build errors recorded (F-PRV-3, FR-22)`, { skip: chrome && hasPnpm ? false : 'needs Chrome/Chromium and pnpm', timeout: 420_000 }, async () => {
    const app = prepare(name);
    const port = await freePort(), cdpPort = await freePort();
    const server = spawn('pnpm', app.dev(port), { cwd: app.dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, BROWSER: 'none', NEXT_TELEMETRY_DISABLED: '1' } });
    let log = '';
    server.stdout!.on('data', (d) => { log += d; });
    server.stderr!.on('data', (d) => { log += d; });
    const browser = spawn(chrome!, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'helix-tel-chrome-'))}`, `--remote-debugging-port=${cdpPort}`, 'about:blank'], { stdio: 'ignore', detached: true });
    const db = new Db(join(mkdtempSync(join(tmpdir(), 'helix-tel-db-')), 'helix.sqlite'));
    let ws: WebSocket | undefined;
    try {
      await until(async () => { try { return (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) })).status < 500; } catch { return false; } }, 180_000, `${name} dev server`).catch((e: Error) => { throw new Error(`${e.message} (log: ${log.slice(-800)})`); });
      const page = await until(async () => { try { return ((await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>).find((p) => p.type === 'page'); } catch { return undefined; } }, 20_000, 'Chrome CDP');
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((r, j) => { ws!.once('open', r); ws!.once('error', j); });
      const cdp = new Cdp(ws as never);
      await Promise.all(['Page.enable', 'Runtime.enable'].map((m) => cdp.send(m)));
      const updates: Array<{ at: number; problems: BrowserProblem[] }> = [];
      const tel = new TelemetryCollector(cdp, { workspaceRoot: app.dir, onProblems: (problems) => { recordBrowserProblems(db, 'ws1', problems); updates.push({ at: Date.now(), problems }); } });
      await tel.install();
      // Per-port origin as served by DevServers (§17.3); Next 16 blocks HMR from a bare 127.0.0.1 origin.
      const origin = `http://p${port}-ws1.localhost:${port}`;
      await cdp.send('Page.navigate', { url: `${origin}/` });
      const evaluate = async (expression: string) => (await cdp.send<{ result: { value?: unknown } }>('Runtime.evaluate', { expression, returnByValue: true })).result.value;
      await until(() => evaluate(`!!document.querySelector('button') && document.readyState === 'complete'`), 90_000, 'app hydrated');
      await sleep(name === 'next' ? 1500 : 300);

      // Uncaught error → Problems within 500 ms, source-mapped to the original file:line.
      const thrownAt = Number(await evaluate(`(() => { const t = Date.now(); setTimeout(() => document.querySelector('button').click(), 0); return t; })()`));
      const hit = await until(() => updates.find((u) => u.problems.some((p) => p.kind === 'exception' && /boom from/.test(p.message))), 3000, 'exception in Problems');
      const latency = hit.at - thrownAt;
      const exc = hit.problems.find((p) => p.kind === 'exception')!;
      console.log(`[telemetry] ${name} exception→Problems ${latency} ms at ${exc.file}:${exc.line}`);
      assert.ok(latency <= 500, `Problems updated ${latency} ms after the error (budget 500 ms)`);
      assert.equal(exc.file, app.file, `stack maps to the original source (got ${exc.file}; detail ${exc.detail})`);
      assert.equal(exc.line, app.throwLine);
      assert.ok(exc.stack?.some((f) => f.mapped && f.file === app.file), 'stack frames are source-mapped');
      assert.ok(listProblems(db, 'ws1').some((d) => d.source === 'browser' && d.file === app.file && d.line === app.throwLine), 'Problems store lists the mapped error');

      // Web Vitals and performance marks.
      await until(() => tel.vitals.ttfb !== undefined && tel.vitals.lcp !== undefined, 10_000, 'Web Vitals');
      const metrics = await tel.metrics();
      assert.ok(typeof metrics.ttfb === 'number' && typeof metrics.lcp === 'number' && typeof metrics.cls === 'number', `vitals ${JSON.stringify(metrics)}`);
      assert.ok(typeof metrics.JSHeapUsedSize === 'number', 'CDP Performance.getMetrics merged');
      assert.ok(tel.marks.some((m) => m.kind === 'mark' && m.name === 'helix-app-ready'), `marks ${JSON.stringify(tel.marks.slice(0, 5))}`);

      // Dev-overlay build error → structured event, then cleared after the fix.
      const src = join(app.dir, app.file);
      const orig = readFileSync(src, 'utf8');
      const brokeAt = Date.now();
      writeFileSync(src, orig + app.breakWith);
      const build = await until(() => (tel.build.status === 'error' ? tel.build.errors[0] : undefined), 30_000, `${name} build-error overlay`);
      console.log(`[telemetry] ${name} build error ${Date.now() - brokeAt} ms after save: ${JSON.stringify({ source: build.source, file: build.file, line: build.line, message: build.message })}`);
      assert.equal(build.kind, 'build');
      assert.equal(build.source, `${name}-overlay`);
      assert.equal(build.code, 'BUILD_ERROR');
      assert.equal(build.file, app.file);
      assert.equal(build.line, app.brokenLine);
      assert.ok(build.message.length > 0 && !/^Build Error/.test(build.message));
      assert.ok(listProblems(db, 'ws1').some((d) => d.source === `${name}-overlay` && d.file === app.file), 'Problems store lists the build error');
      writeFileSync(src, orig);
      await until(() => tel.build.status === 'ok', 30_000, 'build error cleared after the fix');
    } finally {
      ws?.close();
      kill(server);
      kill(browser);
    }
  });
}
