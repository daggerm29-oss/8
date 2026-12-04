import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGETS, gate, p95, validEvidence, compatibleBaseline, workerResults } from '../lib.mjs';

const all = (v) => Object.fromEntries(Object.keys(BUDGETS).map((id) => [id, { p95: v(id) }]));
const half = (id) => BUDGETS[id].budget / 2;

test('p95 is nearest-rank', () => {
  assert.equal(p95(Array.from({ length: 100 }, (_, i) => i + 1)), 95);
  assert.equal(p95([7]), 7);
});

test('gate passes within budget and within +10% of baseline', () => {
  const baseline = { metrics: all(half) };
  assert.equal(gate(all((id) => half(id) * 1.09), baseline).ok, true);
});

test('gate fails when any metric regresses more than 10% vs baseline, even under budget (plan §15.7)', () => {
  const baseline = { metrics: all(half) };
  const r = gate(all((id) => (id === 'PERF-5' ? half(id) * 1.11 : half(id))), baseline);
  assert.equal(r.ok, false);
  assert.deepEqual(r.rows.filter((x) => x.status === 'fail').map((x) => x.id), ['PERF-5']);
});

test('exactly 10% regression is allowed', () => {
  const baseline = { metrics: all(() => 10) };
  assert.equal(gate(all(() => 11), baseline, { requireBaseline: true }).ok, true);
});

test('reference gate fails without a complete, valid baseline', () => {
  const options = { requireBaseline: true };
  assert.equal(gate(all(half), null, options).ok, false);
  const baseline = { metrics: all(half) };
  delete baseline.metrics['PERF-2'];
  baseline.metrics['PERF-3'].p95 = 0;
  const result = gate(all(half), baseline, options);
  assert.deepEqual(result.rows.filter((r) => r.status === 'fail').map((r) => r.id), ['PERF-2', 'PERF-3']);
  assert.equal(result.rows.find((r) => r.id === 'PERF-2').reason, 'missing or invalid reference baseline');
});

test('gate fails over budget and on any unmeasured metric', () => {
  assert.equal(gate(all((id) => BUDGETS[id].budget + 1), null).ok, false);
  const missing = all(half);
  delete missing['PERF-13'];
  const r = gate(missing, null);
  assert.equal(r.ok, false);
  assert.equal(r.rows.find((x) => x.id === 'PERF-13').reason, 'not measured');
});

test('zero, negative, nonfinite and nonnumeric measurements fail', () => {
  for (const value of [0, -1, Infinity, NaN, '5', null]) {
    assert.equal(gate(all(() => value), null).ok, false);
  }
  const results = all(half);
  results['PERF-2'].error = 'child failed after sampling';
  assert.equal(gate(results, null).ok, false);
});

test('valid evidence reproduces the measured p95 from repeated samples', () => {
  const metric = { n: 3, samples: [1, 2, 5], p95: 5 };
  assert.equal(validEvidence(metric), true);
  for (const bad of [{ n: 5 }, { samples: [5] }, { p95: 2 }, { samples: [-1, 3, 5] }]) {
    assert.equal(validEvidence({ ...metric, ...bad }), false);
  }
});

test('baseline is tied to machine, software, fixture and measured samples', () => {
  const host = { cpu: 'test CPU', runner: 'fixture', storage: ['test disk'], node: 'test version' };
  const fixture = { version: 1, loc: 1001616, files: 5051 };
  const metrics = Object.fromEntries(Object.keys(BUDGETS).map((id) => [id, { n: 2, samples: [1, 2], p95: 2 }]));
  const base = { hardware: 'reference', commit: 'a'.repeat(40), host, fixture, metrics };
  assert.equal(compatibleBaseline(base, host, fixture), true);
  assert.equal(compatibleBaseline(base, { ...host, storage: ['different'] }, fixture), false);
  assert.equal(compatibleBaseline(base, host, { ...fixture, version: 2 }), false);
  assert.equal(compatibleBaseline({ ...base, commit: 'unknown' }, host, fixture), false);
  delete metrics['PERF-9-cold'];
  assert.equal(compatibleBaseline(base, host, fixture), false);
});

test('worker failure retains completed samples and fails each affected entry', () => {
  const record = { samples: [1, 3], n: 2, p95: 3 };
  const stdout = JSON.stringify({ metric: 'PERF-6', result: record }) + '\n{';
  const result = workerResults({ stdout, status: null, signal: 'SIGTERM' }, ['PERF-5', 'PERF-6']);
  assert.deepEqual(result['PERF-6'].samples, record.samples);
  assert.match(result['PERF-6'].error, /SIGTERM/);
  assert.match(result['PERF-5'].error, /SIGTERM/);
});
test('worker completion requires an object per metric', () => {
  for (const stdout of ['{', 'null', '[]', '{}', '{"PERF-1":4}']) {
    assert.ok(workerResults({ stdout, status: 0 }, ['PERF-1'])['PERF-1'].error);
  }
});
