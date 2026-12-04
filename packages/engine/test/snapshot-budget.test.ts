import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { estimateTokens, findChrome, flatten, formatSnapshot, screenshotTokens, SNAPSHOT_DIFF_TOKENS, SNAPSHOT_FULL_TOKENS, type EnvironmentSnapshot } from '../src/preview/browser.ts';
import { phashDistance, phashPng } from '../src/preview/phash.ts';
import { PageSession, type BrowserAction } from '../src/preview/session.ts';
import { TelemetryCollector } from '../src/preview/telemetry.ts';
import { AUTOMATION_PAGE } from './support/automation-scenario.ts';
import { freePort, launchChrome } from './support/raw-chrome.ts';

// R1.25 Accept (F-PRV-4, PERF-10): Environment Snapshots on fixture apps (the R1.23 automation fixture, the
// fixtures/m1 web-hello server, a real Vite dev server with an injected build error) in a real headless Chrome.
const FIXTURES = resolve(import.meta.dirname, '../../../fixtures');
const chrome = findChrome();
const hasPnpm = spawnSync('pnpm', ['--version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kill = (p?: ChildProcess) => { try { if (p?.pid) process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } };
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function until<T>(fn: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const refOf = (s: EnvironmentSnapshot, role: string, name: string) => {
  const n = [...flatten(s.ui.tree).values()].find((x) => x.role === role && (x.name ?? '').startsWith(name));
  assert.ok(n, `${role} "${name}" in snapshot`);
  return n.ref;
};

test('pHash distance is the fraction of differing bits', () => {
  assert.equal(phashDistance('ffffffffffffffff', 'ffffffffffffffff'), 0);
  assert.equal(phashDistance('0000000000000000', 'ffffffffffffffff'), 1);
  assert.equal(phashDistance('000000000000000f', '0000000000000000'), 4 / 64);
});

test('formatSnapshot enforces the full (1,500) and diff (400) token caps on oversized pages', () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ ref: `@e${i.toString(16).padStart(6, '0')}`, role: 'link', name: `Product number ${i} with a fairly long accessible name` }));
  const base: EnvironmentSnapshot = { v: 1, seq: 2, at: '', page: { url: 'http://x/', title: 't', viewport: { w: 1280, h: 800 }, scroll: { y: 0, maxY: 0 } }, build: { status: 'ok' }, ui: { tree: many, textDigest: 'abc' }, visual: { phash: '0'.repeat(16), changedFromPrev: 0 }, console: { newErrors: Array.from({ length: 9 }, (_, i) => ({ level: 'error', text: `err ${i} `.repeat(60), source: 'console' as const, count: 1 })), newWarnings: 0 }, network: { failed: [], slow: [], pending: 0 } };
  const full = formatSnapshot(base);
  assert.ok(estimateTokens(full) <= SNAPSHOT_FULL_TOKENS, `full ${estimateTokens(full)} tokens`);
  assert.match(full, /more node line\(s\) cut/);
  const diff = formatSnapshot({ ...base, diff: { since: 1, added: many, removed: [], changed: [] } });
  assert.ok(estimateTokens(diff) <= SNAPSHOT_DIFF_TOKENS, `diff ${estimateTokens(diff)} tokens`);
  assert.match(diff, /more change line\(s\) cut/);
});

test('snapshots on fixture apps: build status + pHash, full ≤ 1,500 / diff ≤ 400 tokens, ≥ 50% fewer tokens than screenshot-every-step, p95 ≤ 400 ms (F-PRV-4, PERF-10)', { skip: chrome && hasPnpm ? false : 'needs Chrome/Chromium and pnpm', timeout: 300_000 }, async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'helix-snapbudget-'));
  const { cdp, close } = await launchChrome(chrome!);
  const timings: number[] = [];
  const obs: Array<{ app: string; step: string; mode: 'full' | 'diff'; tokens: number; baseline: number }> = [];
  const observe = (app: string, step: string, s: EnvironmentSnapshot, full = false) => {
    const mode = full || !s.diff ? 'full' : 'diff';
    const tokens = estimateTokens(formatSnapshot(s, { full: mode === 'full' }));
    obs.push({ app, step, mode, tokens, baseline: screenshotTokens(s.page.viewport.w, s.page.viewport.h) });
    return s;
  };
  const snap = async (app: string, step: string, opts: { visual?: boolean; visualTask?: boolean; full?: boolean } = {}) => {
    const t0 = performance.now();
    const s = await session.snapshot(opts);
    timings.push(performance.now() - t0);
    return observe(app, step, s, opts.full);
  };
  const act = async (app: string, a: BrowserAction) => {
    const r = await session.act(a);
    assert.equal(r.status, 'ok', `${app} ${a.action}: ${JSON.stringify(r).slice(0, 300)}`);
    if (r.status === 'ok' && r.snapshot) observe(app, a.action, r.snapshot);
    return r;
  };

  const shop = createServer((_q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8'); s.end(AUTOMATION_PAGE); });
  await new Promise<void>((r) => shop.listen(0, '127.0.0.1', () => r()));
  let hello: ChildProcess | undefined;
  // A failed install must release Chrome and the servers, or the open handles hang the whole test run.
  const install = (dir: string, label: string) => {
    let r = spawnSync('pnpm', ['install', '--ignore-workspace', '--ignore-scripts', '--prefer-offline'], { cwd: dir, timeout: 240_000, encoding: 'utf8' });
    if (r.status !== 0) r = spawnSync('pnpm', ['install', '--ignore-workspace', '--ignore-scripts'], { cwd: dir, timeout: 240_000, encoding: 'utf8' });
    if (r.status === 0) return;
    close(); shop.close(); kill(hello);
    assert.fail(`${label} fixture install exited ${r.status}: ${`${r.stderr}\n${r.stdout}`.trim().slice(-2000)}`);
  };
  const helloPort = await freePort();
  const helloDir = mkdtempSync(join(tmpdir(), 'helix-snap-hello-'));
  cpSync(join(FIXTURES, 'm1/web-hello'), helloDir, { recursive: true, filter: (f) => !f.includes('node_modules') });
  install(helloDir, 'web-hello');
  hello = spawn(process.execPath, ['server.js'], { cwd: helloDir, env: { ...process.env, PORT: String(helloPort) }, stdio: 'ignore', detached: true });
  const viteDir = mkdtempSync(join(tmpdir(), 'helix-snap-vite-'));
  cpSync(join(FIXTURES, 'm1/frameworks/vite'), viteDir, { recursive: true });
  mkdirSync(join(viteDir, 'src'));
  writeFileSync(join(viteDir, 'src/app.ts'), "const n: number = 1;\ndocument.getElementById('t')!.textContent = `Hello vite ${n}`;\n");
  writeFileSync(join(viteDir, 'index.html'), `${readFileSync(join(viteDir, 'index.html'), 'utf8')}<script type="module" src="/src/app.ts"></script>\n`);
  install(viteDir, 'vite');
  const vitePort = await freePort();
  const tel = new TelemetryCollector(cdp, { workspaceRoot: viteDir });
  await tel.install();
  const session = new PageSession(cdp, { outDir, build: () => tel.build });
  const vite = spawn('pnpm', ['exec', 'vite', '--port', String(vitePort), '--strictPort', '--host', '127.0.0.1'], { cwd: viteDir, stdio: 'ignore', detached: true });
  try {
    // 1. Automation fixture: a scripted multi-step browser task, observing after every step.
    const shopUrl = `http://127.0.0.1:${(shop.address() as { port: number }).port}/`;
    await session.navigate(shopUrl);
    const first = await snap('shop', 'load', { full: true });
    assert.equal(first.build.status, 'ok');
    assert.match(first.visual.phash, /^[0-9a-f]{16}$/);
    assert.equal(first.visual.imageRef, undefined, 'no image without a request');
    await act('shop', { action: 'fill', ref: refOf(first, 'textbox', 'Item'), value: 'Kiwi' });
    await act('shop', { action: 'press', key: 'Enter', ref: refOf(first, 'textbox', 'Item') });
    await act('shop', { action: 'select', ref: refOf(first, 'combobox', 'Size'), value: 'Large' });
    await act('shop', { action: 'hover', ref: refOf(first, 'button', 'Hover me') });
    await act('shop', { action: 'click', ref: refOf(first, 'button', 'Load') });
    await act('shop', { action: 'wait_for', condition: { text: 'Loaded' }, timeoutMs: 3000 });
    const beforeRemove = await snap('shop', 'check');
    await act('shop', { action: 'click', ref: refOf(first, 'button', 'Remove me') });
    const afterRemove = await snap('shop', 'check-removed');
    assert.ok(afterRemove.visual.changedFromPrev >= 0 && afterRemove.visual.changedFromPrev <= 1);
    const same = await snap('shop', 'unchanged');
    assert.equal(same.visual.changedFromPrev, 0, 'unchanged page → identical pHash');
    assert.notEqual(beforeRemove.visual.phash, first.visual.phash, 'visible change moves the pHash');
    await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0, document.documentElement.scrollHeight)' });
    await sleep(100);
    const scrolled = await snap('shop', 'visual-task', { visualTask: true });
    assert.ok(scrolled.visual.changedFromPrev > 0.1, `scroll changes the viewport pHash beyond θ (${scrolled.visual.changedFromPrev})`);
    assert.ok(scrolled.visual.imageRef && existsSync(scrolled.visual.imageRef.path), 'visual task + change > θ attaches the image');
    const asked = await snap('shop', 'visual-request', { visual: true });
    assert.ok(asked.visual.imageRef && existsSync(asked.visual.imageRef.path), 'explicit visual request attaches the image');
    assert.equal(phashPng(readFileSync(asked.visual.imageRef.path)).length, 16);

    // 2. web-hello (fixtures/m1): load, re-observe.
    await until(async () => { try { return (await fetch(`http://127.0.0.1:${helloPort}/`)).ok; } catch { return false; } }, 15_000, 'web-hello');
    await act('hello', { action: 'navigate', url: `http://127.0.0.1:${helloPort}/` });
    await snap('hello', 'load', { full: true });
    for (let i = 0; i < 3; i++) await snap('hello', `recheck-${i}`);

    // 3. Vite dev server: build status follows the dev overlay.
    await until(async () => { try { return (await fetch(`http://127.0.0.1:${vitePort}/`)).ok; } catch { return false; } }, 60_000, 'vite');
    await act('vite', { action: 'navigate', url: `http://localhost:${vitePort}/` });
    await act('vite', { action: 'wait_for', condition: { text: 'Hello vite 1' }, timeoutMs: 10_000 });
    const viteOk = await snap('vite', 'load', { full: true });
    assert.equal(viteOk.build.status, 'ok');
    writeFileSync(join(viteDir, 'src/app.ts'), "const n: number = ;\n");
    await until(() => tel.build.status === 'error', 20_000, 'vite overlay');
    const broken = await snap('vite', 'build-error');
    assert.equal(broken.build.status, 'error', 'snapshot reports the build error');
    assert.equal(broken.build.errors?.[0]?.file, 'src/app.ts');
    assert.match(formatSnapshot(broken), /build: error · src\/app\.ts:1 /);
    writeFileSync(join(viteDir, 'src/app.ts'), "const n: number = 2;\ndocument.getElementById('t')!.textContent = `Hello vite ${n}`;\n");
    await until(() => tel.build.status === 'ok', 20_000, 'vite overlay cleared');
    await act('vite', { action: 'wait_for', condition: { text: 'Hello vite 2' }, timeoutMs: 10_000 });
    assert.equal((await snap('vite', 'fixed')).build.status, 'ok');

    // PERF-10: ≥ 20 timed generations.
    for (let i = 0; i < 12; i++) await snap('vite', `perf-${i}`);

    const fulls = obs.filter((o) => o.mode === 'full'), diffs = obs.filter((o) => o.mode === 'diff');
    const total = obs.reduce((n, o) => n + o.tokens, 0), baseline = obs.reduce((n, o) => n + o.baseline, 0);
    const report = { observations: obs.length, full: { max: Math.max(...fulls.map((o) => o.tokens)), median: median(fulls.map((o) => o.tokens)) }, diff: { max: Math.max(...diffs.map((o) => o.tokens)), median: median(diffs.map((o) => o.tokens)) }, snapshotTokens: total, screenshotTokens: baseline, reduction: Math.round((1 - total / baseline) * 1000) / 10, p95ms: Math.round(p95(timings)), samples: timings.length };
    console.log(`[snapshot-budget] ${JSON.stringify(report)}`);
    for (const o of fulls) assert.ok(o.tokens <= SNAPSHOT_FULL_TOKENS, `${o.app}/${o.step} full ${o.tokens} tokens`);
    for (const o of diffs) assert.ok(o.tokens <= SNAPSHOT_DIFF_TOKENS, `${o.app}/${o.step} diff ${o.tokens} tokens`);
    assert.ok(diffs.length >= 10 && fulls.length >= 3);
    assert.ok(total <= baseline * 0.5, `snapshot observations ${total} tokens vs screenshot-every-step ${baseline}`);
    assert.ok(timings.length >= 20 && p95(timings) <= 400, `snapshot generation p95 ${p95(timings)} ms`);
  } finally {
    close();
    shop.close();
    kill(hello);
    kill(vite);
  }
});
