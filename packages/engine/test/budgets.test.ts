import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProvider, type FakeTurn } from '@helix/provider-conformance';
import { Engine } from '../src/engine.ts';
import { OrgBudgetLockedError, type BudgetScope } from '../src/models/ledger.ts';

const FIXTURE = fileURLToPath(new URL('../../../fixtures/m0/js-calc', import.meta.url));
const MODEL = 'gemini-3.8-flash';
const ORG = 'org_acme';

// Every turn reports 40k input tokens: call 1 is under both limits, call 2 crosses soft (warn), call 3 would cross hard (pause).
const TURN: FakeTurn = { toolCalls: [{ name: 'read_file', args: { path: 'src/calc.js' } }], usage: { input: 40_000, output: 10 } };
const LIMITS = { softTokens: 30_000, hardTokens: 70_000 };

async function scenario(scope: BudgetScope) {
  const fake = await startFakeProvider('gemini', () => TURN);
  const home = mkdtempSync(join(tmpdir(), `helix-budget-${scope}-`));
  if (scope === 'org') writeFileSync(join(home, 'policy.json'), JSON.stringify({ budgets: { org: { id: ORG, ...LIMITS } } }));
  const engine = new Engine({ home, env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, taskRetryScale: 0.001 });
  return { fake, engine };
}

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'helix-budget-ws-'));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

async function untilPaused(engine: Engine, id: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = engine.runtime.summary(id).status;
    if (s === 'paused' || s === 'failed' || s === 'done' || s === 'cancelled') return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`task ${id} did not settle`);
}

for (const scope of ['task', 'session', 'day', 'org'] as const) {
  test(`${scope} budget: soft limit warns, hard limit pauses and asks`, async () => {
    const { fake, engine } = await scenario(scope);
    try {
      const created = engine.runtime.create({ workspacePath: workspace(), goal: 'Read the calculator.', provider: 'gemini', model: MODEL, start: false });
      const scopeId = { task: created.id, session: engine.ledger.sessionId, day: new Date().toISOString().slice(0, 10), org: ORG }[scope];
      if (scope !== 'org') engine.ledger.setBudget({ scope, scopeId, ...LIMITS });
      const budget = engine.ledger.getBudget(scope, scopeId);
      assert.ok(budget, `${scope} budget installed`);
      assert.equal(budget.source, scope === 'org' ? 'org_policy' : 'user');

      engine.runtime.start(created.id);
      const status = await untilPaused(engine, created.id);
      assert.equal(status, 'paused', `hard ${scope} limit pauses the task (got ${status}: ${engine.runtime.summary(created.id).error ?? ''})`);

      // Exactly two model calls were made; the third was blocked before it reached the provider.
      assert.equal(fake.reported.calls, 2);
      const kinds = engine.ledger.budgetEvents(budget.id).map((e) => e.kind);
      assert.deepEqual(kinds, ['soft_threshold', 'hard_block'], `${scope}: warn once, then block`);

      const paused = engine.db.all<{ data_json: string }>("SELECT data_json FROM events WHERE task = ? AND topic = 'budget.paused'", created.id).map((r) => JSON.parse(r.data_json));
      assert.equal(paused.length, 1);
      assert.equal(paused[0].scope, scope);
      assert.equal(paused[0].budgetId, budget.id);
      assert.deepEqual(paused[0].options, ['raise_budget', 'downshift_model', 'stop']);
      assert.equal(engine.runtime.summary(created.id).error ?? null, null, 'pause is not a failure');
    } finally {
      await engine.close();
      await fake.close();
    }
  });
}

test('org budget from org policy cannot be raised by a user', async () => {
  const { fake, engine } = await scenario('org');
  try {
    const before = engine.ledger.getBudget('org', ORG)!;
    assert.equal(before.hardTokens, LIMITS.hardTokens);
    assert.throws(() => engine.ledger.setBudget({ scope: 'org', scopeId: ORG, hardTokens: 10_000_000, softTokens: 9_000_000 }), OrgBudgetLockedError);
    assert.throws(() => engine.ledger.setBudget({ scope: 'org', scopeId: ORG, hardUsd: null, hardTokens: null }), OrgBudgetLockedError);
    const after = engine.ledger.getBudget('org', ORG)!;
    assert.deepEqual(after, before, 'org budget unchanged after user attempts');
  } finally {
    await engine.close();
    await fake.close();
  }
});
