import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { git, gitStatus, type GitStatus } from './git.ts';

/** SCM panel operations beyond status/stage-all/commit (§20.2, F-GIT-1, FR-28). Host-side git, hooks disabled. */

const inside = (root: string, path: string): string => {
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || rel.split(sep).includes('.git')) throw new Error(`not a workspace file: ${path}`);
  return rel.split(sep).join('/');
};

export interface GitHunk { index: number; header: string; oldStart: number; oldLines: number; newStart: number; newLines: number; added: number; removed: number; text: string }

function splitDiff(diff: string): { head: string; hunks: string[] } {
  const at = diff.search(/^@@ /m);
  if (at < 0) return { head: diff, hunks: [] };
  const head = diff.slice(0, at);
  const hunks = diff.slice(at).split(/^(?=@@ )/m).filter(Boolean);
  return { head, hunks };
}

function fileDiff(root: string, path: string, cached: boolean): string {
  return git(root, ['diff', ...(cached ? ['--cached'] : []), '--no-color', '--no-ext-diff', '-U3', '--', path]);
}

/** Unstaged (or staged) hunks of one tracked file. */
export function gitHunks(root: string, path: string, opts: { staged?: boolean } = {}): GitHunk[] {
  const rel = inside(root, path);
  return splitDiff(fileDiff(root, rel, !!opts.staged)).hunks.map((text, index) => {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)!;
    const lines = text.split('\n');
    return {
      index, header: lines[0], text,
      oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]),
      added: lines.filter((l) => l.startsWith('+')).length, removed: lines.filter((l) => l.startsWith('-')).length,
    };
  });
}

/** Stage (or with `unstage`, unstage) exactly one hunk via `git apply --cached`. */
export function gitStageHunk(root: string, path: string, index: number, opts: { unstage?: boolean } = {}): GitStatus {
  const rel = inside(root, path);
  const { head, hunks } = splitDiff(fileDiff(root, rel, !!opts.unstage));
  if (!Number.isInteger(index) || index < 0 || index >= hunks.length) throw new Error(`no hunk ${index} in ${rel} (${hunks.length} ${opts.unstage ? 'staged' : 'unstaged'})`);
  const patch = head + hunks[index] + (hunks[index].endsWith('\n') ? '' : '\n');
  git(root, ['apply', '--cached', '--recount', '--whitespace=nowarn', ...(opts.unstage ? ['--reverse'] : []), '-'], { input: patch });
  return gitStatus(root);
}

/** Prompt for the Tier-S commit-message drafter: diff summary + truncated staged diff + optional task (§20.2). */
export function commitMessagePrompt(root: string, task?: string): string {
  const stat = git(root, ['diff', '--cached', '--stat', '--no-color']).trim();
  if (!stat) throw new Error('nothing staged to describe');
  const diff = git(root, ['diff', '--cached', '--no-color', '--no-ext-diff', '-U2']);
  const clipped = diff.length > 12_000 ? `${diff.slice(0, 12_000)}\n… (${diff.length - 12_000} more characters)` : diff;
  return [
    'Write a git commit message for the staged changes below.',
    'Format: an imperative subject line of at most 72 characters, then optionally a blank line and a short body. No code fences, no quotes.',
    task ? `Task context: ${task.slice(0, 500)}` : '',
    `Diff summary:\n${stat}`,
    `Staged diff:\n${clipped}`,
  ].filter(Boolean).join('\n\n');
}

export function cleanCommitMessage(reply: string): string {
  const text = reply.replace(/^```[a-z]*\n?|```$/gim, '').trim().replace(/^["'`]|["'`]$/g, '');
  const [subject = '', ...rest] = text.split('\n');
  const s = subject.replace(/^(subject|commit message):\s*/i, '').trim().slice(0, 72);
  if (!s) throw new Error('model returned an empty commit message');
  const body = rest.join('\n').trim();
  return body ? `${s}\n\n${body}` : s;
}

export interface GitBranch { name: string; head: string; upstream: string | null; current: boolean }

export function gitBranches(root: string): { current: string | null; branches: GitBranch[] } {
  const out = git(root, ['for-each-ref', '--format=%(HEAD)%00%(refname:short)%00%(objectname:short)%00%(upstream:short)', 'refs/heads']);
  const branches = out.split('\n').filter(Boolean).map((l) => {
    const [h, name, head, upstream] = l.split('\0');
    return { name, head, upstream: upstream || null, current: h === '*' };
  });
  return { current: branches.find((b) => b.current)?.name ?? gitStatus(root).branch, branches };
}

const checkBranch = (root: string, name: unknown): string => {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('-')) throw new Error('branch name is required');
  try { git(root, ['check-ref-format', '--branch', name]); } catch { throw new Error(`invalid branch name: ${name}`); }
  return name;
};

export function gitBranchCreate(root: string, name: string, opts: { from?: string; switch?: boolean } = {}): { current: string | null; branches: GitBranch[] } {
  const n = checkBranch(root, name);
  if (opts.from !== undefined && (typeof opts.from !== 'string' || opts.from.startsWith('-'))) throw new Error('invalid start point');
  git(root, opts.switch ? ['switch', '-c', n, ...(opts.from ? [opts.from] : [])] : ['branch', n, ...(opts.from ? [opts.from] : [])]);
  return gitBranches(root);
}

export function gitSwitch(root: string, name: string): { current: string | null; branches: GitBranch[] } {
  git(root, ['switch', checkBranch(root, name)]);
  return gitBranches(root);
}

export interface GitStashEntry { index: number; ref: string; message: string }

export function gitStashList(root: string): GitStashEntry[] {
  return git(root, ['stash', 'list', '--format=%gd%x00%gs']).split('\n').filter(Boolean).map((l, index) => {
    const [ref, message] = l.split('\0');
    return { index, ref, message };
  });
}

export function gitStash(root: string, opts: { message?: string; includeUntracked?: boolean } = {}): GitStashEntry[] {
  if (!gitStatus(root).files.length) throw new Error('no local changes to stash');
  git(root, ['stash', 'push', ...(opts.includeUntracked !== false ? ['--include-untracked'] : []), ...(opts.message ? ['-m', String(opts.message)] : [])]);
  return gitStashList(root);
}

export function gitStashPop(root: string, index = 0): GitStashEntry[] {
  if (!Number.isInteger(index) || index < 0) throw new Error('invalid stash index');
  if (index >= gitStashList(root).length) throw new Error(`no stash entry ${index}`);
  git(root, ['stash', 'pop', '--index', `stash@{${index}}`]);
  return gitStashList(root);
}

/* Rebase assist (FR-28): start, inspect conflicts (base/ours/theirs), resolve, continue, abort. */

export interface GitConflict { path: string; base: string | null; ours: string | null; theirs: string | null; merged: string }
export interface RebaseState { state: 'idle' | 'conflict' | 'done'; onto?: string; step?: string; conflicts: GitConflict[] }

const NO_EDITOR = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
const gitDir = (root: string) => resolve(root, git(root, ['rev-parse', '--git-dir']).trim());
const inRebase = (root: string) => existsSync(join(gitDir(root), 'rebase-merge')) || existsSync(join(gitDir(root), 'rebase-apply'));
const stage = (root: string, n: 1 | 2 | 3, path: string): string | null => { try { return git(root, ['show', `:${n}:${path}`]); } catch { return null; } };

export function gitRebaseState(root: string): RebaseState {
  if (!inRebase(root)) return { state: 'idle', conflicts: [] };
  const paths = git(root, ['diff', '--name-only', '--diff-filter=U', '-z']).split('\0').filter(Boolean);
  const conflicts = paths.map((path) => ({
    path, base: stage(root, 1, path), ours: stage(root, 2, path), theirs: stage(root, 3, path),
    merged: existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '',
  }));
  let step: string | undefined;
  try { step = git(root, ['log', '-1', '--format=%h %s', 'REBASE_HEAD']).trim(); } catch { /* applying */ }
  return { state: 'conflict', step, conflicts };
}

function stateAfter(root: string, run: () => void): RebaseState {
  try {
    run();
  } catch (e) {
    if (!inRebase(root)) throw e;
  }
  return inRebase(root) ? gitRebaseState(root) : { state: 'done', conflicts: [] };
}

export function gitRebaseStart(root: string, onto: string): RebaseState {
  if (typeof onto !== 'string' || !onto || onto.startsWith('-')) throw new Error('rebase target is required');
  if (inRebase(root)) throw new Error('a rebase is already in progress (continue or abort it)');
  if (gitStatus(root).files.some((f) => f.index !== '?')) throw new Error('commit or stash local changes before rebasing');
  return { ...stateAfter(root, () => git(root, ['rebase', onto], { env: NO_EDITOR })), onto };
}

export function gitRebaseResolve(root: string, path: string, content: string): RebaseState {
  if (!inRebase(root)) throw new Error('no rebase in progress');
  const rel = inside(root, path);
  if (typeof content !== 'string') throw new Error('content is required');
  if (/^(<{7}|>{7}) /m.test(content)) throw new Error(`resolution for ${rel} still contains conflict markers`);
  writeFileSync(join(root, rel), content);
  git(root, ['add', '--', rel]);
  return gitRebaseState(root);
}

export function gitRebaseContinue(root: string): RebaseState {
  if (!inRebase(root)) throw new Error('no rebase in progress');
  const open = gitRebaseState(root).conflicts;
  if (open.length) throw new Error(`unresolved conflicts: ${open.map((c) => c.path).join(', ')}`);
  return stateAfter(root, () => git(root, ['rebase', '--continue'], { env: NO_EDITOR }));
}

export function gitRebaseAbort(root: string): RebaseState {
  if (!inRebase(root)) throw new Error('no rebase in progress');
  git(root, ['rebase', '--abort']);
  return { state: 'idle', conflicts: [] };
}

/** Prompt for the optional merger agent: propose a full resolved file from base/ours/theirs. */
export function conflictPrompt(c: GitConflict): string {
  return [
    `Resolve the git rebase conflict in ${c.path}. "ours" is the branch being rebased onto, "theirs" is the commit being replayed.`,
    'Keep the intent of both sides. Reply with the complete resolved file content only, no code fences, no commentary, no conflict markers.',
    `--- base ---\n${c.base ?? '(file absent)'}`, `--- ours ---\n${c.ours ?? '(deleted)'}`, `--- theirs ---\n${c.theirs ?? '(deleted)'}`,
  ].join('\n\n');
}

export const stripFences = (reply: string): string => {
  const m = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(reply.trim());
  const text = m ? m[1] : reply;
  return text.endsWith('\n') ? text : `${text}\n`;
};

/* PR creation (FR-28, GitHub first) using the user's git credentials (`git credential fill`). */

export interface RemoteRepo { host: string; owner: string; repo: string; url: string }

export function parseRemote(url: string): RemoteRepo | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|(?:[^@/]+@)?([^/:]+):)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) return null;
  return { host: (m[1] ?? m[2] ?? m[3]).toLowerCase(), owner: m[4], repo: m[5], url };
}

export function remoteRepo(root: string, remote = 'origin'): RemoteRepo {
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error('invalid remote name');
  const url = git(root, ['remote', 'get-url', remote]).trim();
  const r = parseRemote(url);
  if (!r) throw new Error(`remote ${remote} is not a GitHub repository URL: ${url}`);
  return r;
}

/** The user's credential for `host` from their git credential helpers (never prompts); falls back to GH_TOKEN/GITHUB_TOKEN. */
export function userCredential(root: string, host: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const out = git(root, ['credential', 'fill'], { input: `protocol=https\nhost=${host}\n\n`, env: { GIT_ASKPASS: '', SSH_ASKPASS: '' } });
    const pw = /^password=(.*)$/m.exec(out)?.[1];
    if (pw) return pw;
  } catch { /* no helper or no stored credential */ }
  return env.GH_TOKEN || env.GITHUB_TOKEN || null;
}

export interface CreatePrInput { title: string; body?: string; base?: string; head?: string; draft?: boolean; remote?: string; apiBase?: string }
export interface CreatedPr { number: number; url: string; title: string; base: string; head: string; repo: string }

function defaultBase(root: string, remote: string): string {
  try { return git(root, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]).trim().replace(`${remote}/`, ''); } catch { return 'main'; }
}

export async function gitCreatePr(root: string, input: CreatePrInput, env: NodeJS.ProcessEnv = process.env): Promise<CreatedPr> {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new Error('pull request title is required');
  const remote = input.remote ?? 'origin';
  const r = remoteRepo(root, remote);
  const head = input.head ?? gitStatus(root).branch;
  if (!head) throw new Error('cannot determine the head branch (detached HEAD?)');
  const base = input.base ?? defaultBase(root, remote);
  if (head === base) throw new Error(`head and base are both ${base}; switch to a feature branch first`);
  const token = userCredential(root, r.host, env);
  if (!token) throw new Error(`no git credential for ${r.host} (configure a git credential helper or sign in with gh)`);
  const apiBase = (input.apiBase ?? env.HELIX_GITHUB_API_URL ?? (r.host === 'github.com' ? 'https://api.github.com' : `https://${r.host}/api/v3`)).replace(/\/$/, '');
  const res = await fetch(`${apiBase}/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/pulls`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28', 'user-agent': 'helix' },
    body: JSON.stringify({ title, body: input.body ?? '', head, base, draft: !!input.draft }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try { const j = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string }> }; msg = [j.message, ...(j.errors ?? []).map((e) => e.message)].filter(Boolean).join(': '); } catch { /* raw */ }
    throw new Error(`GitHub rejected the pull request (HTTP ${res.status}): ${msg}`);
  }
  const pr = JSON.parse(text) as { number: number; html_url: string; title: string };
  return { number: pr.number, url: pr.html_url, title: pr.title, base, head, repo: `${r.owner}/${r.repo}` };
}
