import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiagnostics, parseDiagnosticsWithFallback, type Diagnostic } from '../src/diagnostics/parsers.ts';

interface Expected { file: string; line: number; severity: Diagnostic['severity']; code?: string; message: string }
interface Entry { tool: string; fixture: string; command: string; root?: string; expected: Expected[] }

const dir = join(import.meta.dirname, 'fixtures', 'parsers');
const corpus: { entries: Entry[] } = JSON.parse(readFileSync(join(dir, 'corpus.json'), 'utf8'));
const REQUIRED = ['tsc', 'eslint', 'pytest', 'jest', 'vitest', 'go', 'cargo', 'mypy', 'webpack', 'vite', 'next', 'docker'];

const matches = (d: Diagnostic, e: Expected) =>
  d.file === e.file && d.line === e.line && d.severity === e.severity && d.message.includes(e.message) && (!e.code || d.code === e.code);

test('diagnostic parser corpus: ≥ 95% of real tool diagnostics parse with correct file, line, severity, message (F-TRM-2)', () => {
  assert.deepEqual([...new Set(corpus.entries.map((e) => e.tool))].sort(), [...REQUIRED].sort(), 'corpus covers every required tool');
  let total = 0, hit = 0;
  const misses: string[] = [];
  for (const entry of corpus.entries) {
    const diags = parseDiagnostics(entry.command, readFileSync(join(dir, entry.fixture), 'utf8'), { root: entry.root });
    for (const e of entry.expected) {
      total++;
      if (diags.some((d) => matches(d, e))) hit++;
      else misses.push(`${entry.fixture}: ${e.file}:${e.line} ${e.message} — got ${JSON.stringify(diags.map((d) => [d.file, d.line, d.severity, d.code, d.message.slice(0, 60)]))}`);
    }
  }
  const rate = hit / total;
  console.log(`parser corpus: ${hit}/${total} = ${(rate * 100).toFixed(1)}% across ${corpus.entries.length} outputs from ${REQUIRED.length} tools`);
  assert.ok(rate >= 0.95, `accuracy ${(rate * 100).toFixed(1)}% < 95%:\n${misses.join('\n')}`);
});

test('unknown output falls back to the generic parser; clean output yields nothing', () => {
  const g = parseDiagnostics('make', 'lib/x.c:12:3: error: expected ; before }');
  assert.equal(g[0]?.source, 'generic');
  assert.deepEqual([g[0].file, g[0].line], ['lib/x.c', 12]);
  assert.deepEqual(parseDiagnostics('npx vitest run', ' Test Files  3 passed (3)\n      Tests  9 passed (9)'), []);
});

test('model extraction runs only for unparsed failing output and is validated against workspace files', async () => {
  const files: Record<string, number> = { 'src/real.zig': 40 };
  let calls = 0;
  const complete = async (prompt: string) => {
    calls++;
    assert.ok(prompt.split('\n').length <= 210, 'only the tail is sent');
    return 'Here: [{"file":"src/real.zig","line":12,"severity":"error","message":"type mismatch"},{"file":"src/ghost.zig","line":3,"severity":"error","message":"hallucinated"},{"file":"src/real.zig","line":999,"severity":"error","message":"out of range"}]';
  };
  const opts = { complete, lineCount: (f: string) => files[f] };
  const weird = Array.from({ length: 500 }, (_, i) => `step ${i}`).join('\n') + '\nzig: compilation failed (see above)';
  const out = await parseDiagnosticsWithFallback('zig build', weird, 1, opts);
  assert.deepEqual(out.map((d) => [d.source, d.file, d.line, d.message]), [['model', 'src/real.zig', 12, 'type mismatch']]);
  assert.deepEqual(await parseDiagnosticsWithFallback('zig build', weird, 0, opts), [], 'exit 0 → no model call');
  await parseDiagnosticsWithFallback('npx tsc', 'src/a.ts(1,1): error TS1005: x', 2, opts);
  assert.equal(calls, 1, 'parsed output never reaches the model');
});
