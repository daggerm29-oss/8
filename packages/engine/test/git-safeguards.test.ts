import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProvider, type FakeScript, type FakeTurn } from '@helix/provider-conformance';
import { Engine } from '../src/engine.ts';
import { evaluate } from '../src/policy/policy.ts';
import { gitRepoFindings } from '../src/workspace/git-safeguards.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const scripted = (turns: FakeTurn[]): FakeScript => ({ index }) => turns[Math.min(index, turns.length - 1)];
const BIN = fileURLToPath(new URL('../../../apps/cli/bin/helix', import.meta.url));
const FAKE_AWS_KEY = `AKIA${'IOSFODNN7EXAMPLE'}`;

/** Repo on `feature` with 60 tracked files under many/, pushed to a bare origin (main + feature). */
function repo(): string {
  const origin = tmp('helix-sg-origin-');
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const root = tmp('helix-sg-');
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.name', 'Helix Test');
  sh(root, 'config', 'user.email', 'test@helix.local');
  mkdirSync(join(root, 'many'));
  for (let i = 0; i < 60; i++) writeFileSync(join(root, 'many', `f${i}.txt`), `${i}\n`);
  writeFileSync(join(root, 'a.txt'), 'one\n');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'init');
  sh(root, 'remote', 'add', 'origin', origin);
  sh(root, 'push', '-q', 'origin', 'main');
  sh(root, 'switch', '-q', '-c', 'feature');
  writeFileSync(join(root, 'a.txt'), 'two\n');
  sh(root, 'commit', '-q', '-am', 'feature work');
  sh(root, 'push', '-q', '-u', 'origin', 'feature');
  return root;
}

function agentVerdicts(root: string, command: string): { interactive: string; headless: string; reason: string } {
  const gitFindings = gitRepoFindings(root, command, 'agent');
  const interactive = evaluate({ tool: 'run_shell', args: { command }, profile: 'interactive', preapprove: ['all', 'destructive', 'tool:run_shell'], gitFindings });
  const headless = evaluate({ tool: 'run_shell', args: { command }, profile: 'headless', preapprove: ['all', 'destructive', 'tool:run_shell'], gitFindings });
  return { interactive: interactive.verdict, headless: headless.verdict, reason: interactive.reason };
}

function cli(args: string[], home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(BIN, args, { env: { ...process.env, HELIX_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const GUARDED: Array<[string, RegExp]> = [
  ['git push --force origin feature', /force-push/],
  ['git push origin main', /default branch|protected/],
  ['git reset --hard HEAD', /reset --hard/],
  ['git push origin --delete feature', /remote branch or tag/],
  ['git rebase main', /history rewrite/],
  ['git commit --amend -m rewritten', /history rewrite/],
  ['rm -rf many', /deletes 60 tracked files/],
  ['git rm -r -q many', /deletes 60 tracked files/],
];

test('agents: force-push, protected push, reset --hard, remote delete, history rewrite and > 50 deletions need approval; preapproval never covers them (F-GIT-5, FR-29)', () => {
  const root = repo();
  for (const [command, why] of GUARDED) {
    const v = agentVerdicts(root, command);
    assert.notEqual(v.interactive, 'allow', command);
    assert.match(v.reason, why, command);
    assert.equal(v.headless, 'deny', command);
  }
  sh(root, 'rm', '-r', '-q', 'many');
  const commit = agentVerdicts(root, 'git commit -m "drop many"');
  assert.equal(commit.interactive, 'ask');
  assert.match(commit.reason, /commit deletes 60 files \(> 50\)/);
  assert.equal(commit.headless, 'deny');
  sh(root, 'reset', '-q', '--hard');
  for (const command of ['git push origin feature', 'git status', 'git commit -m ok', 'rm -rf many/f1.txt', 'git reset HEAD a.txt']) {
    assert.equal(agentVerdicts(root, command).interactive === 'deny', false, command);
    assert.equal(gitRepoFindings(root, command, 'agent').length, 0, command);
  }
});

test('agents: a staged fake AWS key blocks commit and push with its location (SEC-7)', () => {
  const root = repo();
  writeFileSync(join(root, 'config.js'), `export const region = 'us-east-1';\nexport const key = '${FAKE_AWS_KEY}';\n`);
  sh(root, 'add', 'config.js');
  const commit = agentVerdicts(root, 'git add -A && git commit -m config');
  assert.equal(commit.interactive, 'deny');
  assert.match(commit.reason, /secret scan blocked commit: aws-key at config\.js:2/);
  const stagedPush = agentVerdicts(root, 'git push origin feature');
  assert.equal(stagedPush.interactive, 'deny');
  assert.match(stagedPush.reason, /secret scan blocked push: aws-key at config\.js:2/);
  sh(root, 'commit', '-q', '-m', 'config (bypassing helix)');
  const push = agentVerdicts(root, 'git push origin feature');
  assert.equal(push.interactive, 'deny');
  assert.match(push.reason, /secret scan blocked push: aws-key at config\.js:2/);
});

test('agent run: reset --hard and a commit with a staged secret are denied before they run (runtime wiring)', async () => {
  const root = repo();
  writeFileSync(join(root, 'a.txt'), 'uncommitted\n');
  writeFileSync(join(root, 'creds.txt'), `aws=${FAKE_AWS_KEY}\n`);
  sh(root, 'add', 'creds.txt');
  const turns: FakeTurn[] = [
    { toolCalls: [{ name: 'run_shell', args: { command: 'git reset --hard' } }], usage: { input: 50, output: 5 } },
    { toolCalls: [{ name: 'run_shell', args: { command: 'git commit -m creds' } }], usage: { input: 60, output: 5 } },
    { text: 'Blocked.', usage: { input: 70, output: 5 } },
  ];
  const fake = await startFakeProvider('gemini', scripted(turns));
  const engine = new Engine({ home: tmp('helix-home-'), env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, mcp: false, indexing: false });
  try {
    const t = engine.runtime.create({ workspacePath: root, goal: 'git', provider: 'gemini', model: 'gemini-3.8-flash', policyProfile: 'headless', preapprove: ['all'], verifyCommand: 'node -e 0' });
    const done = await engine.runtime.wait(t.id, 60_000);
    assert.equal(done.status, 'done', done.error ?? '');
    const results = engine.runtime.transcript(t.id).flatMap((m) => m.parts).filter((p) => p.type === 'tool_result') as Array<{ content: string }>;
    assert.equal(results.length, 2);
    assert.match(results[0].content, /denied by policy: reset --hard discards uncommitted work/);
    assert.match(results[1].content, /denied by policy: secret scan blocked commit: aws-key at creds\.txt:1/);
    assert.equal(sh(root, 'log', '-1', '--format=%s').trim(), 'feature work');
  } finally {
    await engine.close();
    await fake.close();
  }
});

test('CLI (helix git): the same operations need --yes, and a staged fake AWS key blocks commit and push (F-GIT-5 agents and CLI alike)', { timeout: 300_000 }, async () => {
  const root = repo();
  const home = tmp('helix-sg-home-');
  const engine = new Engine({ home, env: {}, recover: false, mcp: false, indexing: false });
  engine.runtime.create({ workspacePath: root, goal: 'register workspace', provider: 'gemini', model: 'gemini-3.8-flash', start: false });
  await engine.close();
  const git = (...args: string[]) => cli(['git', '-C', root, ...args], home);

  for (const [command, why] of GUARDED.filter(([c]) => c.startsWith('git '))) {
    const r = await git(...command.split(' ').slice(1));
    assert.notEqual(r.code, 0, `${command}: ${r.stderr}`);
    assert.match(r.stderr, why, command);
  }
  assert.equal((await git('push', '--force', 'origin', 'feature')).code, 1, 'plain --force is blocked even for users');
  const lease = sh(root, 'rev-parse', 'origin/feature').trim();
  const leased = await git('push', `--force-with-lease=feature:${lease}`, 'origin', 'feature');
  assert.equal(leased.code, 2, leased.stderr);
  assert.match(leased.stderr, /needs approval/);

  sh(root, 'rm', '-r', '-q', 'many');
  const del = await git('commit', '-m', 'drop many');
  assert.equal(del.code, 2, del.stderr);
  assert.match(del.stderr, /commit deletes 60 files \(> 50\)/);
  writeFileSync(join(root, 'a.txt'), 'dirty\n');
  const reset = await git('--yes', 'reset', '--hard');
  assert.equal(reset.code, 0, reset.stderr);
  assert.equal(sh(root, 'status', '--porcelain'), '', 'approved reset --hard ran');

  assert.equal((await git('push', 'origin', 'feature')).code, 0, 'an unguarded push runs');
  writeFileSync(join(root, 'config.js'), `export const key = '${FAKE_AWS_KEY}';\n`);
  sh(root, 'add', 'config.js');
  for (const args of [['commit', '-m', 'config'], ['--yes', 'commit', '-m', 'config'], ['push', 'origin', 'feature']]) {
    const r = await git(...args);
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /secret scan blocked (commit|push): aws-key at config\.js:1/, args.join(' '));
  }
  sh(root, 'commit', '-q', '-m', 'config (bypassing helix)');
  const push = await git('--yes', 'push', 'origin', 'feature');
  assert.equal(push.code, 1, push.stderr);
  assert.match(push.stderr, /secret scan blocked push: aws-key at config\.js:1/);
  assert.notEqual(sh(root, 'rev-parse', 'HEAD').trim(), sh(root, 'rev-parse', 'origin/feature').trim(), 'secret commit was not pushed');
});
