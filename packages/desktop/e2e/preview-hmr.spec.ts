import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktop, '../..');
const VITE_FIXTURE = join(repoRoot, 'fixtures/m1/frameworks/vite');
const EDITS = 10;
const BUDGET_MS = 1000;

let app: ElectronApplication;
let page: Page;
let display: ChildProcess | undefined;
let root: string;
let viteRepo: string;
let nodeRepo: string;
const errors: string[] = [];
type DesktopEvent = { event: string; tabId?: string; kind?: string; receivedAt?: number | null; appliedAt?: number; latencyMs?: number | null; paths?: string[]; url?: string };
const events: DesktopEvent[] = [];

/** Accepts updates to `msg.js` in place (no reload) and stamps when each text is painted. */
const MAIN_JS = `import { text } from './msg.js';
const el = document.getElementById('t');
window.__boot ??= performance.timeOrigin;
window.__seen ??= {};
const render = (value) => { el.textContent = value; requestAnimationFrame(() => requestAnimationFrame(() => { window.__seen[value] = Date.now(); })); };
render(text);
if (import.meta.hot) import.meta.hot.accept('./msg.js', (mod) => mod && render(mod.text));
`;

const NODE_SERVER = `require('node:http').createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><title>second</title><h1>second</h1>');
}).listen(process.env.PORT || 3000, '0.0.0.0');
`;

function workspace(dir: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  execFileSync('git', ['init', '-q', '-b', 'fixture'], { cwd: dir });
}

/** Evaluate in every preview webContents whose URL is on a `*.localhost` per-port origin. */
async function inPreviews<T>(expression: string): Promise<{ url: string; value: T }[]> {
  return app.evaluate(async ({ webContents }, expr) => {
    const out = [];
    for (const wc of webContents.getAllWebContents()) {
      const url = wc.getURL();
      if (!/^http:\/\/p\d+-[a-z0-9-]+\.localhost:\d+\//.test(url)) continue;
      out.push({ url, value: await wc.executeJavaScript(expr) });
    }
    return out;
  }, expression);
}

async function openWorkspace(path: string, file: string) {
  await page.getByLabel('Workspace path', { exact: true }).fill(path);
  await page.getByRole('button', { name: 'Open workspace', exact: true }).click();
  await expect(page.getByRole('button', { name: file, exact: true })).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'helix-r1-22b-'));
  viteRepo = join(root, 'vite-app');
  nodeRepo = join(root, 'node-app');
  mkdirSync(viteRepo, { recursive: true });
  for (const f of ['index.html', 'package.json']) copyFileSync(join(VITE_FIXTURE, f), join(viteRepo, f));
  workspace(viteRepo, { 'main.js': MAIN_JS, 'msg.js': `export const text = 'edit-0';\n` });
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: viteRepo, stdio: 'ignore', timeout: 300_000 });
  workspace(nodeRepo, { 'package.json': JSON.stringify({ name: 'second', scripts: { dev: 'node server.js' } }), 'server.js': NODE_SERVER });

  const env: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')), HELIX_HOME: join(root, 'home'), HELIX_DESKTOP_HEADLESS: '1' };
  if (process.platform === 'linux' && !env.DISPLAY) {
    const displayNumber = 100 + ((process.pid + 7) % 500);
    env.DISPLAY = `:${displayNumber}`;
    display = spawn('Xvfb', [env.DISPLAY, '-screen', '0', '1440x1000x24', '-nolisten', 'tcp'], { stdio: 'pipe' });
    await expect.poll(() => existsSync(`/tmp/.X11-unix/X${displayNumber}`)).toBe(true);
  }
  const executablePath = process.platform === 'linux' ? join(desktop, 'release/linux-unpacked/helix') : process.platform === 'darwin' ? join(desktop, 'release/mac/Helix.app/Contents/MacOS/Helix') : join(desktop, 'release/win-unpacked/helix.exe');
  app = await electron.launch({ executablePath, args: process.platform === 'linux' ? ['--no-sandbox'] : [], env, timeout: 60_000 });
  let buffered = '';
  app.process().stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    let nl;
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (line.startsWith('helix-desktop ')) { try { events.push(JSON.parse(line.slice('helix-desktop '.length))); } catch { /* partial */ } }
    }
  });
  page = await app.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await expect(page.locator('#engine-status')).toHaveText('Engine connected');
});

test.afterAll(async () => {
  console.log('[v0] desktop events', JSON.stringify(events.filter((e) => !String(e.event).startsWith('ipc.ok')).slice(-40)));
  const timer = setTimeout(() => app?.process().kill('SIGKILL'), 10_000);
  try {
    await app?.close();
  } finally {
    clearTimeout(timer);
    display?.kill('SIGTERM');
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test('R1.22b: Vite HMR edits visible <= 1 s after the dev server reports the rebuild (p95 of 10, no reload); two ports get distinct origins with separate cookies', async () => {
  const panel = page.getByRole('region', { name: 'Application preview', exact: true });
  const address = panel.getByRole('combobox', { name: 'Preview URL', exact: true });
  const hmr = () => events.filter((e) => e.event === 'preview.hmr');
  const latencies: { edit: number; visibleMs: number; appliedMs: number }[] = [];

  await test.step('Vite preview loads on a p<port>-<wsid>.localhost origin', async () => {
    await openWorkspace(viteRepo, 'msg.js');
    await page.getByRole('button', { name: 'Preview', exact: true }).first().click();
    await panel.getByRole('button', { name: 'Start preview', exact: true }).click();
    await expect(panel.getByRole('tab')).toHaveCount(1, { timeout: 90_000 });
    await expect.poll(async () => (await inPreviews<string>(`document.getElementById('t')?.textContent ?? ''`)).map((v) => v.value), { timeout: 30_000 }).toEqual(['edit-0']);
    const [first] = await inPreviews<string>('location.origin');
    expect(first.value).toMatch(/^http:\/\/p5173-ws-[a-z0-9-]+\.localhost:\d+$/);
    await page.waitForTimeout(1000);
  });

  const [{ value: boot }] = await inPreviews<number>('window.__boot');
  const navigationsBefore = events.filter((e) => e.event === 'preview.navigated').length;

  await test.step(`${EDITS} edits are applied by HMR and measured`, async () => {
    for (let i = 1; i <= EDITS; i++) {
      const before = hmr().filter((e) => e.kind === 'update').length;
      writeFileSync(join(viteRepo, 'msg.js'), `export const text = 'edit-${i}';\n`);
      await expect.poll(() => hmr().filter((e) => e.kind === 'update').length, { timeout: 10_000 }).toBeGreaterThan(before);
      await expect.poll(async () => (await inPreviews<number | null>(`window.__seen['edit-${i}'] ?? null`))[0]?.value ?? null, { timeout: 10_000 }).not.toBeNull();
      const update = hmr().filter((e) => e.kind === 'update').at(-1)!;
      expect(update.paths).toContain('/msg.js');
      expect(update.receivedAt).toEqual(expect.any(Number));
      const [{ value: visibleAt }] = await inPreviews<number>(`window.__seen['edit-${i}']`);
      latencies.push({ edit: i, visibleMs: visibleAt - update.receivedAt!, appliedMs: update.latencyMs! });
      await page.waitForTimeout(300);
    }
  });

  const sorted = latencies.map((l) => l.visibleMs).sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];

  await test.step('no full reload happened', async () => {
    expect(hmr().filter((e) => e.kind === 'full-reload')).toEqual([]);
    expect(events.filter((e) => e.event === 'preview.navigated').length).toBe(navigationsBefore);
    const [{ value: bootAfter }] = await inPreviews<number>('window.__boot');
    expect(bootAfter).toBe(boot);
  });

  await test.step('a second forwarded port gets a distinct origin; cookies stay separate in the same browser context', async () => {
    await openWorkspace(nodeRepo, 'server.js');
    if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Preview', exact: true }).first().click();
    await panel.getByRole('button', { name: 'Start preview', exact: true }).click();
    const second = panel.getByText(/^http:\/\/p3000-ws-[a-z0-9-]+\.localhost:\d+\/$/);
    await expect(second).toBeVisible({ timeout: 90_000 });
    await address.fill((await second.textContent())!.trim());
    await panel.getByRole('button', { name: 'New tab', exact: true }).click();
    await expect(panel.getByRole('tab')).toHaveCount(2, { timeout: 30_000 });
    const contexts = await panel.getByRole('tab').evaluateAll((tabs) => tabs.map((t) => t.getAttribute('data-context')));
    expect(new Set(contexts).size).toBe(1);
    await expect.poll(async () => (await inPreviews<string>('location.origin')).length, { timeout: 30_000 }).toBe(2);
    const origins = (await inPreviews<string>('location.origin')).map((v) => v.value);
    expect(new Set(origins).size).toBe(2);
    expect(new Set(origins.map((o) => new URL(o).hostname)).size).toBe(2);
    await inPreviews(`document.cookie = 'who=' + location.hostname.split('.')[0] + '; Path=/'`);
    const cookies = await inPreviews<string>('document.cookie');
    for (const c of cookies) expect(c.value).toBe(`who=${new URL(c.url).hostname.split('.')[0]}`);
  });

  const artifact = join(repoRoot, 'evals/results', `r1-22b-preview-hmr-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(artifact), { recursive: true });
  writeFileSync(artifact, JSON.stringify({ task: 'R1.22b', framework: 'vite', edits: EDITS, budgetMs: BUDGET_MS, p95VisibleMs: p95, maxVisibleMs: sorted.at(-1), latencies, fullReloads: 0 }, null, 2));
  console.log(`R1.22b p95 visible latency ${p95} ms over ${EDITS} edits; artifact ${artifact}`);
  expect(latencies).toHaveLength(EDITS);
  expect(p95).toBeLessThanOrEqual(BUDGET_MS);
  expect(errors).toEqual([]);
});
