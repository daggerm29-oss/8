import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGETS, gate, p95 } from '../lib.mjs';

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
