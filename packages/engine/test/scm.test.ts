import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Methods, PROTOCOL_VERSION, RpcPeer } from '@helix/protocol';
import { startFakeProvider, type FakeScript, type FakeTurn } from '@helix/provider-conformance';
import { Engine, wsTransport } from '../src/engine.ts';
import { parseRemote } from '../src/workspace/scm.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const lines = (n: number, edit: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

function repo(): string {
  const root = tmp('helix-scm-');
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.name', 'Helix Test');
  sh(root, 'config', 'user.email', 'test@helix.local');
  writeFileSync(join(root, 'a.txt'), lines(30));
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'init');
  return root;
}

async function connect(engine: Engine): Promise<{ peer: RpcPeer; close: () => void }> {
  const { port, token } = await engine.serve({ ui: false });
  const sock = await new Promise<WebSocket>((resolve, reject) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.once('open', () => resolve(s)); s.once('error', reject); });
  const peer = new RpcPeer(wsTransport(sock));
  await peer.request(Methods.initialize, { clientName: 't', clientVersion: '0', protocolVersion: PROTOCOL_VERSION, token });
  return { peer, close: () => sock.close() };
}

test('parseRemote: https, ssh and scp-style GitHub URLs', () => {
  assert.deepEqual(parseRemote('https://github.com/acme/widgets.git'), { host: 'github.com', owner: 'acme', repo: 'widgets', url: 'https://github.com/acme/widgets.git' });
  assert.equal(parseRemote('git@github.com:acme/widgets.git')?.repo, 'widgets');
  assert.equal(parseRemote('ssh://git@ghe.corp.io:22/team/app')?.host, 'ghe.corp.io');
  assert.equal(parseRemote('/local/path'), null);
});

test('SCM panel: stage one hunk of two, AI commit message from staged diff, branches, stash and pop (F-GIT-1, FR-28)', async () => {
  const root = repo();
  const turns: FakeTurn[] = [{ text: 'Update line 2 greeting\n\nOnly the first hunk is staged.', usage: { input: 80, output: 12 } }];
  const fake = await startFakeProvider('gemini', ((ctx) => turns[Math.min(ctx.index, turns.length - 1)]) as FakeScript);
  const engine = new Engine({ home: tmp('helix-home-'), env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, recover: false, mcp: false, indexing: false });
  try {
    engine.runtime.create({ workspacePath: root, goal: 'scm', provider: 'gemini', model: 'gemini-3.8-flash', start: false });
    const { peer, close } = await connect(engine);
    const ws = { workspacePath: root };

    writeFileSync(join(root, 'a.txt'), lines(30, { 2: 'hello two', 28: 'goodbye twenty-eight' }));
    const hunks = await peer.request(Methods.gitHunks, { ...ws, path: 'a.txt' }) as Array<{ index: number; added: number; removed: number; text: string }>;
    assert.equal(hunks.length, 2);
    await assert.rejects(peer.request(Methods.gitStageHunk, { ...ws, path: 'a.txt', index: 5 }), /no hunk 5/);
    await assert.rejects(peer.request(Methods.gitHunks, { ...ws, path: '../etc/passwd' }), /not a workspace file/);
    const st = await peer.request(Methods.gitStageHunk, { ...ws, path: 'a.txt', index: 0 }) as { files: Array<{ path: string; index: string; worktree: string }> };
    assert.deepEqual(st.files.map((f) => `${f.index}${f.worktree} ${f.path}`), ['MM a.txt']);
    const diff = await peer.request(Methods.gitDiff, ws) as { staged: string; unstaged: string };
    assert.match(diff.staged, /\+hello two/);
    assert.doesNotMatch(diff.staged, /twenty-eight/);
    assert.match(diff.unstaged, /\+goodbye twenty-eight/);
    assert.doesNotMatch(diff.unstaged, /hello two/);

    const drafted = await peer.request(Methods.gitCommitMessage, { ...ws, task: 'greet' }) as { message: string; model: string };
    assert.equal(drafted.message, 'Update line 2 greeting\n\nOnly the first hunk is staged.');
    assert.equal(drafted.model, 'gemini/gemini-3.5-flash-lite', 'Tier-S model chosen');
    const prompt = JSON.stringify(fake.requests.at(-1)!.body);
    assert.match(prompt, /\+hello two/, 'prompt carries the staged diff');
    assert.doesNotMatch(prompt, /twenty-eight/, 'unstaged hunk not sent');
    const c = await peer.request(Methods.gitCommit, { ...ws, message: drafted.message }) as { sha: string };
    assert.match(sh(root, 'log', '-1', '--format=%h %s'), new RegExp(`^${c.sha} Update line 2 greeting`));

    await assert.rejects(peer.request(Methods.gitBranchCreate, { ...ws, name: 'bad..name' }), /invalid branch name/);
    let br = await peer.request(Methods.gitBranchCreate, { ...ws, name: 'feature/x', switch: true }) as { current: string; branches: Array<{ name: string }> };
    assert.equal(br.current, 'feature/x');
    assert.deepEqual(br.branches.map((b) => b.name).sort(), ['feature/x', 'main']);
    assert.equal(sh(root, 'branch', '--show-current').trim(), 'feature/x');
    br = await peer.request(Methods.gitSwitch, { ...ws, name: 'main' }) as { current: string; branches: Array<{ name: string }> };
    assert.equal(br.current, 'main');

    writeFileSync(join(root, 'new.txt'), 'untracked\n');
    const stashed = await peer.request(Methods.gitStash, { ...ws, message: 'wip panel' }) as Array<{ index: number; message: string }>;
    assert.equal(stashed.length, 1);
    assert.match(stashed[0].message, /wip panel/);
    assert.equal(sh(root, 'status', '--porcelain'), '', 'tree clean after stash (incl. untracked)');
    const popped = await peer.request(Methods.gitStashPop, ws) as unknown[];
    assert.equal(popped.length, 0);
    assert.match(readFileSync(join(root, 'a.txt'), 'utf8'), /goodbye twenty-eight/);
    assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'untracked\n');
    await assert.rejects(peer.request(Methods.gitStashPop, ws), /no stash entry 0/);
    close();
  } finally {
    await engine.close();
    await fake.close();
  }
});

test('rebase-assist: conflict surfaced with base/ours/theirs, merger suggestion, resolve and continue (FR-28)', async () => {
  const root = repo();
  sh(root, 'switch', '-q', '-c', 'feature');
  writeFileSync(join(root, 'a.txt'), lines(30, { 5: 'feature five' }));
  sh(root, 'commit', '-qam', 'feature edit');
  sh(root, 'switch', '-q', 'main');
  writeFileSync(join(root, 'a.txt'), lines(30, { 5: 'main five' }));
  sh(root, 'commit', '-qam', 'main edit');
  sh(root, 'switch', '-q', 'feature');

  const resolved = lines(30, { 5: 'main five + feature five' });
  const fake = await startFakeProvider('gemini', (() => ({ text: `\`\`\`\n${resolved}\`\`\``, usage: { input: 90, output: 30 } })) as FakeScript);
  const engine = new Engine({ home: tmp('helix-home-'), env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 5 }, recover: false, mcp: false, indexing: false });
  try {
    engine.runtime.create({ workspacePath: root, goal: 'rebase', provider: 'gemini', model: 'gemini-3.8-flash', start: false });
    const { peer, close } = await connect(engine);
    const ws = { workspacePath: root };
    assert.equal((await peer.request(Methods.gitRebaseState, ws) as { state: string }).state, 'idle');

    const st = await peer.request(Methods.gitRebase, { ...ws, onto: 'main' }) as { state: string; step: string; conflicts: Array<{ path: string; base: string; ours: string; theirs: string; merged: string }> };
    assert.equal(st.state, 'conflict');
    assert.match(st.step, /feature edit/);
    assert.equal(st.conflicts.length, 1);
    const [cf] = st.conflicts;
    assert.equal(cf.path, 'a.txt');
    assert.match(cf.base, /^line 5$/m);
    assert.match(cf.ours, /^main five$/m);
    assert.match(cf.theirs, /^feature five$/m);
    assert.match(cf.merged, /^<<<<<<< /m);

    await assert.rejects(peer.request(Methods.gitRebaseContinue, ws), /unresolved conflicts: a.txt/);
    await assert.rejects(peer.request(Methods.gitRebaseResolve, { ...ws, path: 'a.txt', content: cf.merged }), /still contains conflict markers/);
    const suggestion = await peer.request(Methods.gitRebaseSuggest, { ...ws, path: 'a.txt' }) as { content: string };
    assert.equal(suggestion.content, resolved, 'fences stripped');
    assert.match(JSON.stringify(fake.requests.at(-1)!.body), /feature five/);

    const after = await peer.request(Methods.gitRebaseResolve, { ...ws, path: 'a.txt', content: suggestion.content }) as { state: string; conflicts: unknown[] };
    assert.equal(after.state, 'conflict');
    assert.equal(after.conflicts.length, 0);
    const done = await peer.request(Methods.gitRebaseContinue, ws) as { state: string };
    assert.equal(done.state, 'done');
    assert.deepEqual(sh(root, 'log', '--format=%s').trim().split('\n'), ['feature edit', 'main edit', 'init']);
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), resolved);
    assert.equal(sh(root, 'status', '--porcelain'), '');

    sh(root, 'switch', '-q', 'main');
    writeFileSync(join(root, 'a.txt'), lines(30, { 5: 'again main' }));
    sh(root, 'commit', '-qam', 'main again');
    sh(root, 'switch', '-q', 'feature');
    assert.equal((await peer.request(Methods.gitRebase, { ...ws, onto: 'main' }) as { state: string }).state, 'conflict');
    assert.equal((await peer.request(Methods.gitRebaseAbort, ws) as { state: string }).state, 'idle');
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), resolved, 'abort restores the branch');
    close();
  } finally {
    await engine.close();
    await fake.close();
  }
});

test('git.createPr: local fake GitHub API receives title, body, head, base with the user git credential (FR-28)', async () => {
  const root = repo();
  sh(root, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
  sh(root, 'config', 'credential.helper', '');
  sh(root, 'config', '--add', 'credential.helper', '!f() { test "$1" = get && echo username=helix && echo password=user-git-token; }; f');
  sh(root, 'switch', '-q', '-c', 'feature/pr');

  const seen: Array<{ method: string; url: string; auth: string; body: any }> = [];
  const gh = createServer(async (req: IncomingMessage, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body: raw ? JSON.parse(raw) : null });
    if (req.headers.authorization !== 'Bearer user-git-token') { res.writeHead(401).end(JSON.stringify({ message: 'Bad credentials' })); return; }
    const b = JSON.parse(raw);
    if (b.head === b.base) { res.writeHead(422).end(JSON.stringify({ message: 'Validation Failed', errors: [{ message: 'No commits between' }] })); return; }
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ number: 7, html_url: 'https://github.com/acme/widgets/pull/7', title: b.title }));
  });
  await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
  const apiBase = `http://127.0.0.1:${(gh.address() as { port: number }).port}`;
  const engine = new Engine({ home: tmp('helix-home-'), env: { HELIX_GITHUB_API_URL: apiBase }, recover: false, mcp: false, indexing: false });
  try {
    engine.runtime.create({ workspacePath: root, goal: 'pr', provider: 'gemini', model: 'gemini-3.8-flash', start: false });
    const { peer, close } = await connect(engine);
    await assert.rejects(peer.request(Methods.gitCreatePr, { workspacePath: root, title: ' ' }), /title is required/);
    const pr = await peer.request(Methods.gitCreatePr, { workspacePath: root, title: 'Add widgets', body: 'Implements widgets.\n\nCloses #3', base: 'main' }) as { number: number; url: string; head: string; base: string; repo: string };
    assert.deepEqual(pr, { number: 7, url: 'https://github.com/acme/widgets/pull/7', title: 'Add widgets', base: 'main', head: 'feature/pr', repo: 'acme/widgets' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/repos/acme/widgets/pulls');
    assert.equal(seen[0].auth, 'Bearer user-git-token');
    assert.deepEqual(seen[0].body, { title: 'Add widgets', body: 'Implements widgets.\n\nCloses #3', head: 'feature/pr', base: 'main', draft: false });
    await assert.rejects(peer.request(Methods.gitCreatePr, { workspacePath: root, title: 'x', head: 'main', base: 'main' }), /both main/);
    const audit = engine.db.all<{ topic: string }>("SELECT topic FROM audit_log WHERE topic = 'git.pr_created'");
    assert.equal(audit.length, 1, 'PR creation audited');
    close();
  } finally {
    await engine.close();
    await new Promise((r) => gh.close(r));
  }
});
