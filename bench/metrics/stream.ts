// Measure the Engine event timestamp through the activity panel's DOM commit.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { p95 } from '../lib.mjs';

const desktop = join(import.meta.dirname, '../../packages/desktop');
const cli = createRequire(join(desktop, 'package.json')).resolve('@playwright/test/cli');
const scratch = mkdtempSync(join(tmpdir(), 'helix-panel-'));
const path = join(scratch, 'samples.json');
try {
  const result = spawnSync(process.execPath, [cli, 'test', 'e2e/monitor.spec.ts', '--workers=1', '--retries=0'], {
    cwd: desktop, env: { ...process.env, HELIX_BENCH_PANEL_SAMPLES: path },
    stdio: ['ignore', 2, 2], timeout: 240_000,
  });
  const observed = JSON.parse(readFileSync(path, 'utf8')) as number[];
  const samples = observed.slice(5);
  if (samples.length < 25) throw new Error('insufficient panel samples');
  console.log(JSON.stringify({ 'PERF-13': { samples, n: samples.length, p95: p95(samples),
    ...(result.status === 0 ? {} : { error: 'packaged panel scenario failed' }) } }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
