import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
let app: ElectronApplication;
let page: Page;
let display: ChildProcess | undefined;
let root: string;
let repo: string;
const errors: string[] = [];

/** Real workspace dev server: every new browser session gets its own `sid` cookie; routes are indexed from source. */
const SERVER = `const http = require('node:http');
const handlers = {};
const app = { get(path, fn) { handlers[path] = fn; } };
let next = 0;
const page = (title) => (req, res) => {
  const sid = /sid=([\\w-]+)/.exec(req.headers.cookie || '')?.[1];
  if (!sid) res.setHeader('set-cookie', 'sid=s' + (++next) + '; Path=/');
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + '</title></head><body><h1>' + title + '</h1></body></html>');
};
app.get('/', page('Home'));
app.get('/alpha', page('Alpha'));
app.get('/beta', page('Beta'));
http.createServer((req, res) => (handlers[new URL(req.url, 'http://x').pathname] || page('Not found'))(req, res)).listen(process.env.PORT || 3000, '0.0.0.0');
`;

type View = { url: string; cookie: string; innerWidth: number; dark: boolean; light: boolean; ua: string };

async function views(): Promise<View[]> {
  return app.evaluate(async ({ webContents }) => {
    const out = [];
    for (const wc of webContents.getAllWebContents()) {
      const url = wc.getURL();
      if (!/\/(alpha|beta)$/.test(url)) continue;
      const state = await wc.executeJavaScript(`({ cookie: document.cookie, innerWidth: window.innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches, light: matchMedia('(prefers-color-scheme: light)').matches, ua: navigator.userAgent })`);
      out.push({ url, ...state });
    }
    return out;
  });
}
const view = async (route: string) => (await views()).find((v) => v.url.endsWith(route));

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'helix-r1-22-'));
  repo = join(root, 'workspace');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fx', scripts: { dev: 'node server.js' } }));
  writeFileSync(join(repo, 'server.js'), SERVER);
  execFileSync('git', ['init', '-b', 'fixture'], { cwd: repo });
  const env: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')), HELIX_HOME: join(root, 'home'), HELIX_DESKTOP_HEADLESS: '1' };
  if (process.platform === 'linux' && !env.DISPLAY) {
    const displayNumber = 100 + (process.pid % 500);
    env.DISPLAY = `:${displayNumber}`;
    display = spawn('Xvfb', [env.DISPLAY, '-screen', '0', '1440x1000x24', '-nolisten', 'tcp'], { stdio: 'pipe' });
    await expect.poll(() => existsSync(`/tmp/.X11-unix/X${displayNumber}`)).toBe(true);
  }
  const executablePath = process.platform === 'linux' ? join(desktop, 'release/linux-unpacked/helix') : process.platform === 'darwin' ? join(desktop, 'release/mac/Helix.app/Contents/MacOS/Helix') : join(desktop, 'release/win-unpacked/helix.exe');
  app = await electron.launch({ executablePath, args: process.platform === 'linux' ? ['--no-sandbox'] : [], env, timeout: 60_000 });
  expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true);
  page = await app.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await expect(page.locator('#engine-status')).toHaveText('Engine connected');
  await page.getByLabel('Workspace path', { exact: true }).fill(repo);
  await page.getByRole('button', { name: 'Open workspace', exact: true }).click();
  await expect(page.getByRole('button', { name: 'server.js', exact: true })).toBeVisible();
});

test.afterAll(async () => {
  const timer = setTimeout(() => app?.process().kill('SIGKILL'), 10_000);
  try {
    await app?.close();
  } finally {
    clearTimeout(timer);
    display?.kill('SIGTERM');
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test('R1.22: two preview tabs on two routes with separate sessions; viewport, device and color-scheme emulation; route suggestions', async () => {
  const panel = page.getByRole('region', { name: 'Application preview', exact: true });
  const address = panel.getByRole('combobox', { name: 'Preview URL', exact: true });
  await test.step('URL bar suggests routes from the domain index', async () => {
    await page.getByRole('button', { name: 'Preview', exact: true }).first().click();
    await expect(panel.locator('#preview-routes option')).toHaveCount(3, { timeout: 30_000 });
    expect(await panel.locator('#preview-routes option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value).sort())).toEqual(['/', '/alpha', '/beta']);
  });
  await test.step('two tabs on two routes, each in its own browser session', async () => {
    await panel.getByRole('button', { name: 'Start preview', exact: true }).click();
    await expect(panel.getByRole('tab')).toHaveCount(1, { timeout: 45_000 });
    await address.fill('/alpha');
    await address.press('Enter');
    await expect(panel.getByRole('tab', { name: 'Tab 1: /alpha', exact: true })).toBeVisible();
    await address.fill('/beta');
    await panel.getByRole('button', { name: 'New isolated session', exact: true }).click();
    await expect(panel.getByRole('tab', { name: 'Tab 2: /beta', exact: true })).toHaveAttribute('aria-selected', 'true');
    const contexts = await panel.getByRole('tab').evaluateAll((tabs) => tabs.map((t) => t.getAttribute('data-context')));
    expect(new Set(contexts).size).toBe(2);
    await expect.poll(async () => (await views()).length).toBe(2);
    const [alpha, beta] = [await view('/alpha'), await view('/beta')];
    expect(alpha!.cookie).toMatch(/^sid=s\d+$/);
    expect(beta!.cookie).toMatch(/^sid=s\d+$/);
    expect(alpha!.cookie).not.toBe(beta!.cookie);
  });
  await test.step('viewport presets and device emulation change window.innerWidth', async () => {
    await panel.getByLabel('Viewport', { exact: true }).selectOption('mobile');
    await expect.poll(async () => (await view('/beta'))!.innerWidth).toBe(375);
    await panel.getByLabel('Viewport', { exact: true }).selectOption('tablet');
    await expect.poll(async () => (await view('/beta'))!.innerWidth).toBe(768);
    await panel.getByLabel('Device', { exact: true }).selectOption('pixel-8');
    await expect.poll(async () => (await view('/beta'))!.innerWidth).toBe(412);
    expect((await view('/beta'))!.ua).toMatch(/Pixel 8/);
    expect((await view('/alpha'))!.innerWidth).not.toBe(412);
  });
  await test.step('media emulation changes prefers-color-scheme', async () => {
    await panel.getByLabel('Color scheme', { exact: true }).selectOption('dark');
    await expect.poll(async () => (await view('/beta'))!.dark).toBe(true);
    await panel.getByLabel('Color scheme', { exact: true }).selectOption('light');
    await expect.poll(async () => (await view('/beta'))!.light).toBe(true);
    expect((await view('/beta'))!.dark).toBe(false);
  });
  await test.step('tabs switch and close', async () => {
    await panel.getByRole('tab', { name: 'Tab 1: /alpha', exact: true }).click();
    await expect(panel.getByRole('tab', { name: 'Tab 1: /alpha', exact: true })).toHaveAttribute('aria-selected', 'true');
    await panel.getByRole('button', { name: 'Close preview tab 2', exact: true }).click();
    await expect(panel.getByRole('tab')).toHaveCount(1);
  });
  expect(errors).toEqual([]);
});
