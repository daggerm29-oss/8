// R1.38 shared helpers: p95, the PERF budget table (plan §17) and the ±10% regression gate (plan §15.7).

/** Nearest-rank p95. */
export function p95(samples) {
  if (!samples.length || samples.some((v) => !Number.isFinite(v) || v < 0)) return NaN;
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

/** Runs fn `n` times after `warmup` discarded runs; returns the timings in ms. */
export async function sample(fn, { n = 20, warmup = 2 } = {}) {
  const out = [];
  for (let i = 0; i < warmup + n; i++) {
    const t0 = performance.now();
    await fn(i);
    const dt = performance.now() - t0;
    if (i >= warmup) out.push(dt);
  }
  return out;
}

/** Every PERF budget, p95, lower is better. Split budgets (PERF-9, PERF-11) are separate metrics. */
export const BUDGETS = {
  'PERF-1': { name: 'Desktop cold start to interactive workbench', budget: 2500, unit: 'ms' },
  'PERF-2': { name: 'Keystroke latency in editor', budget: 16, unit: 'ms' },
  'PERF-3': { name: 'Engine overhead before first provider byte', budget: 300, unit: 'ms' },
  'PERF-4': { name: 'Exact search over 1M LOC', budget: 100, unit: 'ms' },
  'PERF-5': { name: 'Hybrid retrieval (no rerank)', budget: 150, unit: 'ms' },
  'PERF-6': { name: 'Cold index 1M LOC (symbols + BM25)', budget: 300_000, unit: 'ms' },
  'PERF-7': { name: 'Incremental re-index after save', budget: 300, unit: 'ms' },
  'PERF-8': { name: 'Impact report on 1M LOC', budget: 500, unit: 'ms' },
  'PERF-9': { name: 'Local sandbox warm start / resume', budget: 2000, unit: 'ms' },
  'PERF-9-cold': { name: 'Local sandbox cold start', budget: 15_000, unit: 'ms' },
  'PERF-10': { name: 'Environment Snapshot generation', budget: 400, unit: 'ms' },
  'PERF-11': { name: 'Checkpoint create (1k files)', budget: 200, unit: 'ms' },
  'PERF-11-restore': { name: 'Checkpoint restore (1k files)', budget: 1000, unit: 'ms' },
  'PERF-12': { name: 'Engine memory, idle, 1 workspace of 1M LOC', budget: 1536, unit: 'MB' },
  'PERF-13': { name: 'UI event-stream latency (engine → panel)', budget: 50, unit: 'ms' },
};

/**
 * Gate: a metric fails when it is missing, over budget, or more than `tolerance` worse than the stored baseline.
 * Returns { ok, rows } where each row is { id, p95, budget, baseline, regression, status, reason }.
 */
export function gate(results, baseline, { tolerance = 0.10, requireAll = true, requireBaseline = false } = {}) {
  const rows = [];
  for (const [id, spec] of Object.entries(BUDGETS)) {
    const r = results[id];
    const candidate = baseline?.metrics?.[id]?.p95;
    const base = Number.isFinite(candidate) && candidate > 0 ? candidate : null;
    if (!r || !Number.isFinite(r.p95) || r.p95 <= 0) {
      rows.push({ id, p95: null, budget: spec.budget, baseline: base, regression: null, status: requireAll ? 'fail' : 'skip', reason: r?.error ?? 'not measured' });
      continue;
    }
    const regression = base === null ? null : r.p95 / base - 1;
    const failures = r.error ? [r.error] : [];
    if (r.p95 > spec.budget) failures.push(`over budget ${spec.budget} ${spec.unit}`);
    if (base === null && requireBaseline) failures.push('missing or invalid reference baseline');
    if (base !== null && r.p95 > base + base * tolerance) failures.push(`regressed ${(regression * 100).toFixed(1)}% vs baseline`);
    rows.push({ id, p95: r.p95, budget: spec.budget, baseline: base, regression, status: failures.length ? 'fail' : 'pass', reason: failures.join('; ') });
  }
  return { ok: rows.every((r) => r.status !== 'fail'), rows };
}

export function validEvidence(metric) {
  return Array.isArray(metric?.samples) && metric.samples.length >= 2 &&
    metric.samples.length === metric.n && metric.p95 > 0 && p95(metric.samples) === metric.p95;
}

export function compatibleBaseline(baseline, host, fixture) {
  return baseline?.hardware === 'reference' && /^[a-f0-9]{40}$/.test(baseline.commit) &&
    Object.entries(host).every(([key, value]) => value != null &&
      JSON.stringify(baseline.host?.[key]) === JSON.stringify(value)) &&
    ['version', 'loc', 'files'].every((key) => baseline.fixture?.[key] === fixture[key]) &&
    Object.keys(BUDGETS).every((id) => validEvidence(baseline.metrics?.[id]));
}

export function markdown(report) {
  const head = `# Helix PERF report\n\n- When: ${report.when}\n- Hardware: ${report.hardware} (${report.host.cpu}, ${report.host.cores} cores, ${report.host.memGB} GB, ${report.host.platform}/${report.host.arch})\n- Fixture: ${report.fixture.loc} LOC in ${report.fixture.files} modules\n- Commit: ${report.commit}\n- Gate: **${report.gate.ok ? 'PASS' : 'FAIL'}** (±${report.tolerance * 100}% vs baseline, plus budget)\n\n`;
  const table = ['| ID | Metric | p95 | Budget | Baseline | Δ | Status | Note |', '| --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const r of report.gate.rows) {
    const spec = BUDGETS[r.id];
    const f = (v) => (v === null || v === undefined ? '—' : `${Number(v).toFixed(1)} ${spec.unit}`);
    table.push(`| ${r.id} | ${spec.name} | ${f(r.p95)} | ${spec.budget} ${spec.unit} | ${f(r.baseline)} | ${r.regression === null ? '—' : `${(r.regression * 100).toFixed(1)}%`} | ${r.status} | ${r.reason || ''} |`);
  }
  return head + table.join('\n') + '\n';
}

export function workerResults(child, ids) {
  const lines = (child.stdout ?? '').trim().split('\n');
  const failed = child.status !== 0 || child.error;
  const records = {};
  let complete = false;
  for (const [i, line] of lines.entries()) {
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (i === lines.length - 1 && !failed) {
      complete = true;
      for (const id of ids) records[id] = value[id];
    } else if (value.metric && ids.includes(value.metric)) records[value.metric] = value.result;
  }
  for (const id of ids) {
    const record = records[id];
    if (!complete || !record || typeof record !== 'object' || Array.isArray(record)) {
      records[id] = { ...(validEvidence(record) ? record : {}),
        error: !complete ? 'worker failed: ' + (child.error?.code ?? child.signal ?? child.status ?? 'invalid output') : 'missing or malformed ' + id };
    }
  }
  return records;
}
