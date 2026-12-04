#!/usr/bin/env node
// R1.38 Performance harness (NFR-1, PERF-1…13; architecture §28.5; plan §15.7).
// Run: node bench/run.mjs --all [--hardware reference|local] [--loc 1000000] [--enforce-budgets] [--update-baseline]
// Writes bench/results/<stamp>-<hardware>.{json,md} and bench/results/latest-<hardware>.md. Exit 1 when the gate fails.
// `--hardware reference` refuses to run unless HELIX_REFERENCE_HARDWARE=1 (set only on the self-hosted reference runner),
// so non-reference numbers are never recorded as reference results. Missing metrics fail the gate; nothing is synthesized.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inspectHost } from './reference.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureFixture } from './fixture.mjs';
import { BUDGETS, gate, markdown, compatibleBaseline, validEvidence } from './lib.mjs';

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
if (!['local', 'reference'].includes(hardware)) throw Error('invalid hardware profile');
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

let commit = 'unknown';
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
if (reference && !/^[a-f0-9]{40}$/.test(commit)) throw Error('Reference measurement requires a commit SHA');
if (reference && execFileSync('git', ['status', '--porcelain', '--untracked-files=no', '--', ':(top)**', ':(exclude,top)bench/results/**'], { cwd: here, encoding: 'utf8' }).trim()) {
  throw Error('Reference measurement requires a clean tracked checkout');
}
const host = inspectHost(reference);
const scratch = mkdtempSync(join(tmpdir(), 'helix-run-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
const fixture = ensureFixture(loc, join(scratch, 'fixture'));
console.error(`[bench] fixture ${fixture.dir}: ${fixture.loc} LOC, ${fixture.files} modules`);

const results = {};
// Each metric group runs in its own process so memory and event-loop load never leak between groups.
const idsByScript = {
  'engine.ts': ['PERF-4', 'PERF-5', 'PERF-6', 'PERF-7', 'PERF-8', 'PERF-9', 'PERF-9-cold', 'PERF-11', 'PERF-11-restore'],
  'stream.ts': ['PERF-13'], 'firstbyte.ts': ['PERF-3', 'PERF-12'],
  'snapshot.ts': ['PERF-10'], 'desktop.ts': ['PERF-1', 'PERF-2'],
};
const groups = [
  ['engine.ts', fixture.dir, String(fixture.files)],
  ['stream.ts'],
  ['firstbyte.ts', fixture.dir, String(fixture.files)],
  ['snapshot.ts'],
  ['desktop.ts'],
];
// Retain OS/runtime and sandbox configuration needed by the measured components.
const childKeys = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_RUNTIME_DIR', 'DISPLAY', 'XAUTHORITY',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
  'LOCALAPPDATA', 'APPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA',
  'HELIX_CHROME', 'HELIX_SANDBOX_BACKENDS', 'HELIX_SANDBOX_PROVIDER',
]);
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => childKeys.has(key.toUpperCase())));
for (const [script, ...args] of groups) {
  const child = spawnSync(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning', join(here, 'metrics', script), ...args], {
    env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60 * 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  const last = (child.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    if (child.status !== 0 || child.error) throw Error('metric process failed');
    const output = JSON.parse(last);
    for (const id of idsByScript[script]) results[id] = output[id] ?? { error: script + ' omitted ' + id };
  } catch {
    const error = `${script} failed to return results (exit ${child.status}, signal ${child.signal}, ${child.error?.message ?? 'invalid output'})`;
    console.error('[bench] ' + error);
    for (const id of idsByScript[script]) results[id] = { error };
  }
}

for (const id of Object.keys(BUDGETS)) if (!results[id]) results[id] = { error: 'not measured: no harness wired for this metric yet' };

const baselinePath = join(here, `baseline-${hardware}.json`);
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
if (reference && baseline && !compatibleBaseline(baseline, host, fixture)) {
  throw Error('Reference baseline machine, environment, fixture or raw evidence is incompatible');
}
for (const metric of Object.values(results)) {
  if (!metric.error && !validEvidence(metric)) metric.error = 'invalid raw samples, sample count or p95';
}
const verdict = gate(results, baseline, { tolerance, requireAll: true, requireBaseline: reference && !values['update-baseline'] });

const report = {
  when: new Date().toISOString(),
  hardware,
  host,
  runUrl: process.env.GITHUB_ACTIONS === 'true' ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
  baselineCommit: baseline?.commit ?? null,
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
  const metrics = results;
  const pending = baselinePath + '.' + process.pid + '.tmp';
  try {
    writeFileSync(pending, JSON.stringify({ hardware, host, commit, when: report.when,
      evidence: `results/${stamp}-${hardware}.json`, runUrl: report.runUrl, fixture: report.fixture, metrics }, null, 2) + '\n', { flag: 'wx' });
    renameSync(pending, baselinePath);
  } finally { rmSync(pending, { force: true }); }
  console.error(`[bench] baseline written: ${baselinePath}`);
}

for (const r of verdict.rows) console.log(`${r.id.padEnd(16)} ${r.p95 === null ? '—'.padStart(10) : r.p95.toFixed(1).padStart(10)} ${BUDGETS[r.id].unit.padEnd(2)}  budget ${String(r.budget).padStart(6)}  ${r.status}${r.reason ? `  (${r.reason})` : ''}`);
console.log(`gate: ${verdict.ok ? 'PASS' : 'FAIL'}; report bench/results/${stamp}-${hardware}.md`);
process.exit(verdict.ok ? 0 : 1);
