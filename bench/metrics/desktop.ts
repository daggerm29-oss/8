// R1.38 PERF-1 and PERF-2 on the real packaged Electron workbench (packages/desktop/release, built by `node package.mjs`).
// PERF-1: wall time from spawning the packaged app to an interactive workbench (engine connected, workspace input enabled),
//         each launch with a fresh HELIX_HOME, first launch discarded as warmup.
// PERF-2: Monaco keystroke latency, keydown timestamp to the next presented frame (rAF + message-channel hop after paint),
//         counted only when the typed character reached the editor model.
// Prints one JSON line { "PERF-1": { p95, n } | { error }, "PERF-2": ... }.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { p95 } from '../lib.mjs';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '../../packages/desktop');
const { _electron: electron } = createRequire(join(desktop, 'package.json'))('@playwright/test') as typeof import('@playwright/test');

const COLD_LAUNCHES = 11;
const KEYSTROKES = 220;

function executable(): string {
  if (process.platform === 'linux') return join(desktop, 'release/linux-unpacked/helix');
  if (process.platform === 'darwin') {
    const names = process.arch === 'arm64' ? ['mac-arm64', 'mac'] : ['mac', 'mac-x64'];
    const paths = names.map((name) => join(desktop, 'release', name, 'Helix.app/Contents/MacOS/Helix'));
    return paths.find(existsSync) ?? paths[0];
  }
  return join(desktop, 'release/win-unpacked/Helix.exe');
}

async function closeApp(app: Awaited<ReturnType<typeof electron.launch>>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      app.close(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Electron did not close')), 10_000); }),
    ]);
  } catch {
    app.process().kill('SIGKILL');
  } finally {
    clearTimeout(timer);
  }
}

const out: Record<string, unknown> = {};
const root = mkdtempSync(join(tmpdir(), 'helix-bench-desktop-'));
let display: ChildProcess | undefined;
try {
  const exe = executable();
  if (!existsSync(exe)) throw new Error(`packaged app missing at ${exe}; run node packages/desktop/package.mjs`);
  const baseEnv: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  if (process.platform === 'linux' && !baseEnv.DISPLAY) {
    const n = 100 + (process.pid % 500);
    baseEnv.DISPLAY = `:${n}`;
    display = spawn('Xvfb', [baseEnv.DISPLAY, '-screen', '0', '1440x1000x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    let displayError: Error | undefined;
    display.once('error', (error) => { displayError = error; });
    const deadline = Date.now() + 10_000;
    while (!existsSync(`/tmp/.X11-unix/X${n}`)) {
      if (displayError) throw displayError;
      if (Date.now() > deadline || display.exitCode !== null) throw new Error('Xvfb did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const repo = join(root, 'workspace');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/large.ts'), Array.from({ length: 2000 }, (_, i) => `export function f${i}(a: number, b: number): number { return a * ${i} + b; }`).join('\n') + '\n');
  execFileSync('git', ['init', '-q', '-b', 'bench'], { cwd: repo });
  const args = process.platform === 'linux' ? ['--no-sandbox'] : [];
  const interactive = () => !!document.querySelector('[aria-label="Workspace path"]:enabled') && document.querySelector('#engine-status')?.textContent?.trim() === 'Engine connected'
    && !(document.querySelector('[aria-label="Workspace path"]') as HTMLInputElement | null)?.disabled;

  const cold: number[] = [];
  let launched: Awaited<ReturnType<typeof electron.launch>> | undefined;
  for (let i = 0; i < COLD_LAUNCHES; i++) {
    const env = { ...baseEnv, HELIX_HOME: join(root, `home-${i}`) };
    const t0 = performance.now();
    const app = await electron.launch({ executablePath: exe, args, env, timeout: 60_000 });
    const page = await app.firstWindow();
    await page.waitForFunction(interactive, null, { polling: 'raf', timeout: 60_000 });
    const dt = performance.now() - t0;
    if (!await app.evaluate(({ app }) => app.isPackaged)) {
      await closeApp(app);
      throw new Error('PERF-1 requires packaged Electron');
    }
    if (i > 0) cold.push(dt);
    console.error(`[bench] PERF-1 launch ${i}: ${dt.toFixed(0)} ms`);
    if (i === COLD_LAUNCHES - 1) { launched = app; break; }
    await closeApp(app);
  }
  out['PERF-1'] = { p95: p95(cold), n: cold.length, samples: cold };

  try {
    const page = await launched!.firstWindow();
    console.error('[bench] PERF-2 opening editor');
    await page.getByLabel('Workspace path', { exact: true }).fill(repo);
    await page.getByRole('button', { name: 'Open workspace', exact: true }).click();
    await page.getByRole('button', { name: 'src/large.ts', exact: true }).click();
    await page.waitForSelector('[data-testid="monaco-host"][data-ready="true"]', { timeout: 60_000 });
    const editor = page.getByRole('textbox', { name: 'Code editor', exact: true });
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('// ');
    await page.evaluate(() => {
      const w = window as unknown as { __helixKeys: number[] };
      w.__helixKeys = [];
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => w.__helixKeys.push(performance.now() - data);
      document.addEventListener('keydown', (event) => {
        if (!/^[a-z]$/.test(event.key)) return;
        requestAnimationFrame(() => channel.port2.postMessage(event.timeStamp));
      }, { capture: true });
    });
    console.error('[bench] PERF-2 typing');
    const phrase = 'helixbenchmarkkeystrokelatency';
    const text = phrase.repeat(Math.ceil(KEYSTROKES / phrase.length)).slice(0, KEYSTROKES);
    for (const key of text) {
      await page.keyboard.press(key);
      await new Promise((r) => setTimeout(r, 15));
    }
    await page.waitForFunction((count) => (window as unknown as { __helixKeys: number[] }).__helixKeys.length >= count,
      KEYSTROKES, { polling: 50, timeout: 5_000 });
    const samples = await page.evaluate(() => (window as unknown as { __helixKeys: number[] }).__helixKeys);
    if (samples.length !== KEYSTROKES) throw new Error(`expected ${KEYSTROKES} keystrokes, measured ${samples.length}`);
    await page.getByRole('button', { name: 'Save file', exact: true }).click({ timeout: 5_000 });
    await page.getByRole('status').filter({ hasText: 'Saved to disk' }).waitFor({ timeout: 5_000 });
    if (!readFileSync(join(repo, 'src/large.ts'), 'utf8').endsWith(`// ${text}`)) throw new Error('typed text did not reach the editor');
    out['PERF-2'] = { p95: p95(samples.slice(20)), n: samples.length - 20, samples: samples.slice(20) };
  } catch (e) {
    out['PERF-2'] = { error: (e instanceof Error ? e.message : String(e)).split('\n')[0] };
  } finally {
    if (launched) await closeApp(launched);
  }
} catch (e) {
  const error = (e instanceof Error ? e.message : String(e)).split('\n')[0];
  out['PERF-1'] ??= { error };
  out['PERF-2'] ??= { error };
} finally {
  display?.kill('SIGTERM');
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(out));
process.exit(0);
