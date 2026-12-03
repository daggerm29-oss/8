import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProvider, type FakeScript, type FakeTurn } from '@helix/provider-conformance';
import { Engine } from '../src/engine.ts';
import { builtinTools } from '../src/tools/builtin.ts';
import { DETERMINISTIC_OPERATIONS, checkDeterministicFirst } from '../src/tools/deterministic.ts';

const FIXTURES = fileURLToPath(new URL('../../../fixtures/m0/', import.meta.url));
const ENGINE_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

// plan.md §18.2 rows whose "who does it" is Deterministic.
const PLAN_DETERMINISTIC = [
  'File search', 'Symbol lookup', 'References', 'Callers', 'Impact', 'Covering tests',
  'Parsing compiler, test, and lint output into diagnostics', 'Dev server detection, port discovery, health check',
  'Applying patches, formatting, import sorting', 'Dependency risk (CVE, license, typosquat)', 'Screenshot change detection',
  'A11y tree pruning, DOM diff', 'Architecture diagrams (structure)',
];

test('catalog lists each deterministic operation with a real tool or module; every built-in declares its LLM use', () => {
  assert.deepEqual(DETERMINISTIC_OPERATIONS.map((o) => o.operation), PLAN_DETERMINISTIC);
  const reg = builtinTools();
  const names = reg.specs().map((s) => s.name);
  for (const n of names) assert.ok(['none', 'small', 'routed'].includes(reg.llmOf(n) ?? ''), `${n} declares llm`);
  assert.equal(reg.llmOf('explore'), 'routed');
  for (const op of DETERMINISTIC_OPERATIONS) {
    assert.ok(op.tools.length + op.modules.length > 0, `${op.id} names its implementation`);
    for (const t of op.tools) {
      assert.ok(names.includes(t), `${op.id}: tool ${t} is registered`);
      assert.equal(reg.llmOf(t), 'none', `${op.id}: ${t} is deterministic`);
    }
    for (const m of op.modules) assert.ok(existsSync(join(ENGINE_SRC, m)), `${op.id}: module ${m} exists`);
  }
});

async function run(parentTurns: FakeTurn[]) {
  const dir = tmp('helix-detfirst-');
  cpSync(join(FIXTURES, 'js-calc'), dir, { recursive: true });
  let p = 0;
  const script: FakeScript = ({ request }) => {
    const sys = (request.body as { systemInstruction?: { parts: Array<{ text: string }> } }).systemInstruction?.parts.map((x) => x.text).join('') ?? '';
    if (sys.includes('read-only code explorer subagent')) return { text: 'subtract is referenced in test/calc.test.js:5.', usage: { input: 60, output: 12 } };
    return parentTurns[Math.min(p++, parentTurns.length - 1)];
  };
  const fake = await startFakeProvider('gemini', script);
  const engine = new Engine({ home: tmp('helix-home-'), env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, mcp: false });
  try {
    const t = engine.runtime.create({ workspacePath: dir, goal: 'Where is subtract used?', provider: 'gemini', model: 'gemini-3.8-flash', policyProfile: 'headless', verifyCommand: 'node -e 0' });
    const done = await engine.runtime.wait(t.id, 60_000);
    assert.equal(done.status, 'done', done.error ?? '');
    const events = engine.db.all<{ data_json: string }>("SELECT data_json FROM events WHERE task = ? AND topic = 'policy.deterministic_first'", t.id).map((r) => JSON.parse(r.data_json));
    const explorerCalls = engine.db.get<{ n: number }>("SELECT COUNT(*) n FROM ledger_entries WHERE task = ? AND role = 'explorer'", t.id)!.n;
    return { findings: checkDeterministicFirst(engine.runtime.transcript(t.id)), events, explorerCalls };
  } finally {
    await engine.close();
    await fake.close();
  }
}

test('a fixture run that asks the model to "find references" is flagged; the deterministic path is not', async () => {
  const flagged = await run([
    { toolCalls: [{ name: 'explore', args: { question: 'Find all references to subtract' } }], usage: { input: 100, output: 10 } },
    { text: 'Done.', usage: { input: 150, output: 5 } },
  ]);
  assert.ok(flagged.explorerCalls >= 1, 'the model was really asked (explorer ledger row)');
  assert.equal(flagged.findings.length, 1);
  assert.equal(flagged.findings[0].operation, 'references');
  assert.equal(flagged.findings[0].via, 'explore');
  assert.deepEqual(flagged.findings[0].useInstead, ['impact', 'graph_query']);
  assert.equal(flagged.events.length, 1, 'runtime records the finding');
  assert.equal(flagged.events[0].operation, 'references');

  const clean = await run([
    { toolCalls: [{ name: 'impact', args: { target: 'subtract' } }], usage: { input: 100, output: 10 } },
    { text: 'Done.', usage: { input: 150, output: 5 } },
  ]);
  assert.equal(clean.explorerCalls, 0);
  assert.deepEqual(clean.findings, []);
  assert.deepEqual(clean.events, []);
});
