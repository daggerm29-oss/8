#!/usr/bin/env node
// R1.38 Performance harness (NFR-1, PERF-1…13; architecture §28.5; plan §15.7).
// Run: node bench/run.mjs --all [--hardware reference|local] [--loc 1000000] [--enforce-budgets] [--update-baseline]
// Writes bench/results/<stamp>-<hardware>.{json,md} and bench/results/latest-<hardware>.md. Exit 1 when the gate fails.
// `--hardware reference` refuses to run unless HELIX_REFERENCE_HARDWARE=1 (set only on the self-hosted reference runner),
// so non-reference numbers are never recorded as reference results. Missing metrics fail the gate; nothing is synthesized.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureFixture } from './fixture.mjs';
import { BUDGETS, gate, markdown } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    all: { type: 'boolean', default: false },
    hardware: { type: 'string', default: 'local' },
    loc: { type: 'string', default: '1000000' },
    'update-baseline': { type: 'boolean', default: false },
    // G1.4 uses this explicit flag; the gate enforces budgets on every run.
    'enforce-budgets': { type: 'boolean', default: false },
    tolerance: { type: 'string', default: '0.10' },
  },
});

if (!values.all) {
  console.error('usage: node bench/run.mjs --all [--hardware reference|local] [--loc N] [--enforce-budgets] [--update-baseline]');
  process.exit(2);
}
const hardware = values.hardware;
const reference = hardware === 'reference';
if (reference && process.env.HELIX_REFERENCE_HARDWARE !== '1') {
  console.error('[bench] --hardware reference requires the self-hosted helix-reference runner (HELIX_REFERENCE_HARDWARE=1); refusing to record non-reference results');
  process.exit(2);
}
const loc = Number(values.loc);
if (reference && loc !== 1_000_000) {
  console.error('[bench] reference runs use the 1M LOC fixture');
  process.exit(2);
}
const tolerance = Number(values.tolerance);
if (!Number.isFinite(tolerance) || tolerance < 0 || (reference && tolerance !== 0.10)) {
  console.error('[bench] tolerance must be nonnegative; reference runs use exactly 10%');
  process.exit(2);
}

const fixture = ensureFixture(loc);
console.error(`[bench] fixture ${fixture.dir}: ${fixture.loc} LOC, ${fixture.files} modules`);

const results = {};
// Each metric group runs in its own process so memory and event-loop load never leak between groups.
const groups = [
  ['engine.ts', fixture.dir, String(fixture.files)],
  ['stream.ts'],
  ['firstbyte.ts', fixture.dir],
  ['snapshot.ts'],
  ['desktop.ts'],
];
for (const [script, ...args] of groups) {
  const child = spawnSync(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning', join(here, 'metrics', script), ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  const last = (child.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    Object.assign(results, JSON.parse(last));
  } catch {
    console.error(`[bench] ${script} failed (exit ${child.status}, signal ${child.signal})`);
  }
}

for (const id of Object.keys(BUDGETS)) if (!results[id]) results[id] = { error: 'not measured: no harness wired for this metric yet' };

const baselinePath = join(here, `baseline-${hardware}.json`);
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
const verdict = gate(results, baseline, { tolerance, requireAll: true, requireBaseline: reference && !values['update-baseline'] });

let commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
const report = {
  when: new Date().toISOString(),
  hardware,
  host: { name: hostname(), cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length, memGB: Math.round(totalmem() / 2 ** 30), platform: process.platform, arch: process.arch, node: process.version },
  fixture: { loc: fixture.loc, files: fixture.files, version: fixture.version },
  commit,
  tolerance,
  results,
  gate: verdict,
};

const dir = join(here, 'results');
mkdirSync(dir, { recursive: true });
const stamp = report.when.replace(/[:.]/g, '-');
writeFileSync(join(dir, `${stamp}-${hardware}.json`), JSON.stringify(report, null, 2) + '\n');
writeFileSync(join(dir, `${stamp}-${hardware}.md`), markdown(report));
writeFileSync(join(dir, `latest-${hardware}.md`), markdown(report));

if (values['update-baseline']) {
  if (!verdict.ok || !verdict.rows.every((r) => r.p95 > 0)) {
    console.error('[bench] baseline not updated: every metric must pass and have a positive measurement');
    process.exit(1);
  }
  const metrics = Object.fromEntries(verdict.rows.map((r) => [r.id, { p95: r.p95 }]));
  writeFileSync(baselinePath, JSON.stringify({ hardware, commit, when: report.when, fixture: report.fixture, metrics }, null, 2) + '\n');
  console.error(`[bench] baseline written: ${baselinePath}`);
}

for (const r of verdict.rows) console.log(`${r.id.padEnd(16)} ${r.p95 === null ? '—'.padStart(10) : r.p95.toFixed(1).padStart(10)} ${BUDGETS[r.id].unit.padEnd(2)}  budget ${String(r.budget).padStart(6)}  ${r.status}${r.reason ? `  (${r.reason})` : ''}`);
console.log(`gate: ${verdict.ok ? 'PASS' : 'FAIL'}; report bench/results/${stamp}-${hardware}.md`);
process.exit(verdict.ok ? 0 : 1);
