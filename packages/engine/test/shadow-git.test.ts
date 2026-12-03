import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeTurn } from '@helix/provider-conformance';
import { Engine } from '../src/engine.ts';
import { ShadowGit } from '../src/workspace/shadow-git.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];

function userRepo(files: number): string {
  const root = tmp('helix-shadow-ws-');
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.name', 'Helix Test');
  sh(root, 'config', 'user.email', 'test@helix.local');
  for (let i = 0; i < files; i++) {
    mkdirSync(join(root, 'src', `d${i % 20}`), { recursive: true });
    writeFileSync(join(root, 'src', `d${i % 20}`, `f${i}.ts`), `export const v${i} = ${i};\n${'// padding line\n'.repeat(40)}`);
  }
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'init');
  return root;
}

const userState = (root: string) => ({ log: sh(root, 'log', '--all', '--format=%H %s'), refs: sh(root, 'for-each-ref'), objects: sh(root, 'count-objects', '-v'), status: sh(root, 'status', '--porcelain') });

test('PERF-11: 1k-file checkpoint create p95 ≤ 200 ms and restore p95 ≤ 1 s in a shadow repo outside the user repo (F-GIT-2)', () => {
  const root = userRepo(1000);
  const before = userState(root);
  const shadow = new ShadowGit(join(tmp('helix-shadow-home-'), 'workspaces', 'ws_1', 'shadow.git'), root);
  assert.throws(() => new ShadowGit(join(root, '.git', 'helix-shadow'), root), /outside the user's .git/);
  const paths = sh(root, 'ls-files').trim().split('\n');
  assert.equal(paths.length, 1000);

  const create: number[] = [];
  const restore: number[] = [];
  let parent: string | null = null;
  const commits: Array<{ sha: string; expect: Map<string, string> }> = [];
  for (let round = 0; round < 12; round++) {
    const files = paths.map((path) => ({ path, content: readFileSync(join(root, path), 'utf8') }));
    const t0 = performance.now();
    const sha = shadow.commit(files, { task: 'task_perf', seq: round, checkpoint: `ckpt_${round}`, step: `step_${round}` }, parent);
    create.push(performance.now() - t0);
    commits.push({ sha, expect: new Map(files.map((f) => [f.path, f.content])) });
    parent = sha;
    for (const path of paths) writeFileSync(join(root, path), `export const round = ${round};\n// ${path}\n`);
  }
  for (let round = 0; round < 12; round++) {
    const { sha, expect } = commits[round];
    const t0 = performance.now();
    const contents = shadow.read([{ commit: sha, paths }]);
    const res = ShadowGit.apply(root, contents);
    restore.push(performance.now() - t0);
    assert.equal(res.restored.length, 1000);
    for (const path of [paths[0], paths[499], paths[999]]) assert.equal(readFileSync(join(root, path), 'utf8'), expect.get(path), `round ${round} ${path}`);
  }
  const createP95 = p95(create.slice(1));
  const restoreP95 = p95(restore);
  console.log(`[PERF-11] 1000 files: create p95 ${createP95.toFixed(1)} ms (n=${create.length - 1}), restore p95 ${restoreP95.toFixed(1)} ms (n=${restore.length})`);
  assert.ok(createP95 <= 200, `create p95 ${createP95} ms`);
  assert.ok(restoreP95 <= 1000, `restore p95 ${restoreP95} ms`);

  const chain = execFileSync('git', ['rev-list', 'refs/helix/tasks/task_perf/000011'], { env: { ...process.env, GIT_DIR: shadow.dir }, encoding: 'utf8' }).trim().split('\n');
  assert.equal(chain.length, 12, 'checkpoint commits chain via parents');
  assert.equal(shadow.refs('task_perf').length, 12);
  assert.ok(existsSync(join(shadow.dir, 'objects', 'info', 'alternates')), 'shares user objects via alternates');

  sh(root, 'checkout', '-q', '--', '.');
  const after = userState(root);
  assert.deepEqual(after, before, 'user repo history, refs, objects and tree untouched');
});

test('agent steps: each writing step commits its pre-images to shadow.git; restore uses it; user history untouched (FR-17)', async () => {
  const root = userRepo(3);
  const original = readFileSync(join(root, 'src/d0/f0.ts'), 'utf8');
  const before = userState(root);
  const turns: FakeTurn[] = [
    { toolCalls: [{ name: 'write_file', args: { path: 'src/d0/f0.ts', content: 'step one\n' } }], usage: { input: 50, output: 5 } },
    { toolCalls: [{ name: 'read_file', args: { path: 'src/d0/f0.ts' } }], usage: { input: 60, output: 5 } },
    { toolCalls: [{ name: 'write_file', args: { path: 'src/d0/f0.ts', content: 'step two\n' } }, { name: 'write_file', args: { path: 'NEW.md', content: 'new\n' } }], usage: { input: 70, output: 5 } },
    { text: 'Done.', usage: { input: 80, output: 5 } },
  ];
  const fake = await startFakeProvider('gemini', ({ index }) => turns[Math.min(index, turns.length - 1)]);
  const home = tmp('helix-home-');
  const engine = new Engine({ home, env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, mcp: false, indexing: false });
  try {
    const t = engine.runtime.create({ workspacePath: root, goal: 'edit', provider: 'gemini', model: 'gemini-3.8-flash', policyProfile: 'headless', preapprove: ['all'], verifyCommand: 'node -e 0' });
    const done = await engine.runtime.wait(t.id, 60_000);
    assert.equal(done.status, 'done', done.error ?? '');
    const rows = engine.db.all<{ id: string; files_json: string; shadow_commit: string | null }>('SELECT id, files_json, shadow_commit FROM checkpoints WHERE task = ? ORDER BY rowid', t.id);
    const writing = rows.filter((r) => r.files_json !== '[]');
    assert.equal(writing.length, 3, 'three write tool calls');
    assert.ok(writing.every((r) => /^[0-9a-f]{40}$/.test(r.shadow_commit ?? '')), 'every writing step has a shadow commit');
    assert.ok(rows.filter((r) => r.files_json === '[]').every((r) => r.shadow_commit === null), 'read-only steps add no commit');

    const ws = engine.runtime.workspaceFor(root).id;
    const shadow = new ShadowGit(join(home, 'workspaces', ws, 'shadow.git'), root);
    assert.equal(shadow.refs(t.id).length, 3);
    assert.equal(shadow.read([{ commit: writing[0].shadow_commit!, paths: ['src/d0/f0.ts'] }]).get('src/d0/f0.ts')?.toString(), original);
    assert.equal(shadow.read([{ commit: writing[1].shadow_commit!, paths: ['src/d0/f0.ts'] }]).get('src/d0/f0.ts')?.toString(), 'step one\n');

    const partial = engine.runtime.restore(t.id, writing[1].id);
    assert.equal(readFileSync(join(root, 'src/d0/f0.ts'), 'utf8'), 'step one\n');
    assert.ok(partial.deleted.includes('NEW.md') && !existsSync(join(root, 'NEW.md')));
    engine.runtime.restore(t.id);
    assert.equal(readFileSync(join(root, 'src/d0/f0.ts'), 'utf8'), original);
    assert.deepEqual(userState(root), before, 'user repo untouched by checkpoints and restores');
  } finally {
    await engine.close();
    await fake.close();
  }
});
