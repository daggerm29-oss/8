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

test('gate fails over budget and on any unmeasured metric', () => {
  assert.equal(gate(all((id) => BUDGETS[id].budget + 1), null).ok, false);
  const missing = all(half);
  delete missing['PERF-13'];
  const r = gate(missing, null);
  assert.equal(r.ok, false);
  assert.equal(r.rows.find((x) => x.id === 'PERF-13').reason, 'not measured');
});
