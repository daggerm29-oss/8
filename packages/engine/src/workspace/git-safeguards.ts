import { spawnSync } from 'node:child_process';
import { git } from './git.ts';
import { scanSecrets, type SecretFinding } from '../util/redact.ts';

/**
 * Git safeguards (F-GIT-5, SEC-7, FR-29, §20.6). One rule set for agents (`run_shell`, via policy `evaluate`) and for
 * user-initiated git (`git.run` RPC: `helix git`, Git panel commit). Agents are denied force-push, history rewrite and
 * pushes to protected branches; users must approve them (force-push only with `--force-with-lease=<ref>:<sha>`).
 * Remote branch/tag deletion, `reset --hard`, `clean -f` and deleting more than {@link LARGE_DELETION} files ask both.
 * A secret in staged content (commit) or in staged content plus unpushed commits (push) blocks with its location.
 */
export type GitActor = 'agent' | 'user';
export type GitOp = 'force-push' | 'protected-push' | 'remote-delete' | 'reset-hard' | 'clean' | 'history-rewrite' | 'large-deletion' | 'secret';
export interface GitFinding { op: GitOp; verdict: 'ask' | 'deny'; reason: string; secrets?: SecretFinding[] }

export const LARGE_DELETION = 50;
const PROTECTED = /^(main|master)$/;
const VALUE_GLOBALS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

/** Shell-ish split into `{ git: <args after git, globals stripped> }` / `{ rm: <args> }` invocations. */
function invocations(command: string): Array<{ kind: 'git' | 'rm'; args: string[] }> {
  const out: Array<{ kind: 'git' | 'rm'; args: string[] }> = [];
  for (const seg of command.split(/&&|\|\||[;|\n]/)) {
    const words = (seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
    let i = 0;
    while (i < words.length && (/^\w+=/.test(words[i]) || words[i] === 'env' || words[i] === 'sudo' || words[i] === 'command')) i++;
    const head = words[i] ?? '';
    if (/(^|\/)rm$/.test(head)) { out.push({ kind: 'rm', args: words.slice(i + 1) }); continue; }
    if (!/(^|\/)git$/.test(head)) continue;
    i++;
    while (i < words.length && words[i].startsWith('-')) i += VALUE_GLOBALS.has(words[i]) ? 2 : 1;
    if (i < words.length) out.push({ kind: 'git', args: words.slice(i) });
  }
  return out;
}

const shortFlag = (args: string[], ch: string) => args.some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(ch));
const branchOf = (ref: string) => ref.replace(/^\+/, '').split(':').pop()!.replace(/^refs\/heads\//, '');

/** Static checks on one git invocation (`args` starts with the subcommand). */
export function classifyGitArgs(args: string[], actor: GitActor): GitFinding[] {
  const [sub, ...rest] = args;
  const flags = rest.filter((a) => a.startsWith('-'));
  const positional = rest.filter((a) => !a.startsWith('-'));
  const found: GitFinding[] = [];
  const rewrite = (what: string) => found.push(actor === 'agent'
    ? { op: 'history-rewrite', verdict: 'deny', reason: `history rewrite (${what}) is denied for agents` }
    : { op: 'history-rewrite', verdict: 'ask', reason: `history rewrite (${what}) needs approval` });
  switch (sub) {
    case 'push': {
      const refspecs = positional.slice(1);
      const lease = flags.find((f) => /^--force-with-lease(=|$)/.test(f));
      const force = flags.some((f) => /^--(force|mirror)$/.test(f)) || shortFlag(flags, 'f') || refspecs.some((r) => r.startsWith('+'));
      if (force || lease) {
        if (actor === 'agent') found.push({ op: 'force-push', verdict: 'deny', reason: refspecs.some((r) => r.startsWith('+')) && !lease && !flags.some((f) => /^--force$/.test(f)) ? 'force-push (+refspec) is denied for agents' : 'force-push is denied for agents' });
        else if (!force && lease && /^--force-with-lease=[^:]+:[0-9a-f]{7,40}$/.test(lease)) found.push({ op: 'force-push', verdict: 'ask', reason: `force-push with ${lease} needs approval` });
        else found.push({ op: 'force-push', verdict: 'deny', reason: 'force-push is only allowed with --force-with-lease=<ref>:<expected-sha>' });
      }
      if (flags.some((f) => f === '--delete' || f === '--prune') || shortFlag(flags, 'd') || refspecs.some((r) => r.startsWith(':'))) {
        found.push({ op: 'remote-delete', verdict: 'ask', reason: 'deleting a remote branch or tag needs approval' });
      }
      const deleting = found.some((f) => f.op === 'remote-delete');
      if (!deleting && refspecs.some((r) => PROTECTED.test(branchOf(r)))) found.push(protectedPush(actor));
      break;
    }
    case 'reset':
      if (flags.includes('--hard')) found.push({ op: 'reset-hard', verdict: 'ask', reason: 'reset --hard discards uncommitted work and needs approval' });
      else if (!rest.includes('--') && (flags.some((f) => /^--(soft|mixed|keep|merge)$/.test(f)) || positional.some((p) => /^(HEAD|@)([~^]\d*)+$|^[0-9a-f]{7,40}$|^origin\//.test(p)))) rewrite('git reset');
      break;
    case 'clean':
      if (flags.includes('--force') || shortFlag(flags, 'f')) found.push({ op: 'clean', verdict: 'ask', reason: 'clean -f deletes untracked files and needs approval' });
      break;
    case 'rebase':
      if (!flags.some((f) => /^--(abort|quit|continue|skip|show-current-patch|edit-todo)$/.test(f))) rewrite('git rebase');
      break;
    case 'commit':
      if (flags.includes('--amend')) rewrite('git commit --amend');
      break;
    case 'filter-branch': case 'filter-repo': case 'replace':
      rewrite(`git ${sub}`);
      break;
  }
  return found;
}

function protectedPush(actor: GitActor): GitFinding {
  return actor === 'agent'
    ? { op: 'protected-push', verdict: 'deny', reason: 'push to the default branch is denied for agents' }
    : { op: 'protected-push', verdict: 'ask', reason: 'push to a protected branch needs approval' };
}

export function classifyGitCommand(command: string, actor: GitActor): GitFinding[] {
  return invocations(command).flatMap((inv) => (inv.kind === 'git' ? classifyGitArgs(inv.args, actor) : []));
}

function tryGit(root: string, args: string[]): string | null {
  try { return git(root, args); } catch { return null; }
}

function secretFinding(where: string, secrets: SecretFinding[]): GitFinding {
  const loc = secrets.slice(0, 5).map((s) => `${s.kind} at ${s.file}:${s.line}`).join(', ');
  return { op: 'secret', verdict: 'deny', reason: `secret scan blocked ${where}: ${loc}${secrets.length > 5 ? ` (+${secrets.length - 5} more)` : ''}`, secrets };
}

/** Repository-aware checks for one git invocation: large deletions, secret scan, implicit push to a protected branch. */
export function gitRepoArgsFindings(root: string, args: string[], actor: GitActor): GitFinding[] {
  if (tryGit(root, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') return [];
  const [sub, ...rest] = args;
  const found: GitFinding[] = [];
  if (sub === 'commit') {
    const all = rest.some((a) => a === '--all' || (/^-[a-zA-Z]+$/.test(a) && a.includes('a')));
    const base = all ? ['HEAD'] : ['--cached'];
    const deleted = (tryGit(root, ['diff', '--name-status', '--no-renames', ...base]) ?? '').split('\n').filter((l) => l.startsWith('D')).length;
    if (deleted > LARGE_DELETION) found.push({ op: 'large-deletion', verdict: 'ask', reason: `commit deletes ${deleted} files (> ${LARGE_DELETION}) and needs approval` });
    const secrets = scanSecrets(tryGit(root, ['diff', '-U0', '--no-color', '--no-ext-diff', ...base]) ?? '');
    if (secrets.length) found.push(secretFinding('commit', secrets));
  } else if (sub === 'push') {
    const unpushed = tryGit(root, ['log', '-p', '-U0', '--no-color', '--no-ext-diff', '--format=', 'HEAD', '--not', '--remotes']) ?? '';
    const secrets = [...scanSecrets(tryGit(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--cached']) ?? ''), ...scanSecrets(unpushed)];
    if (secrets.length) found.push(secretFinding('push', secrets));
    const positional = rest.filter((a) => !a.startsWith('-'));
    const refspecs = positional.slice(1);
    const deleting = rest.some((f) => f === '--delete' || f === '-d') || refspecs.some((r) => r.startsWith(':'));
    if (!deleting && (refspecs.length === 0 || refspecs.some((r) => branchOf(r) === 'HEAD'))) {
      const current = tryGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() ?? '';
      if (PROTECTED.test(current)) found.push(protectedPush(actor));
    }
  } else if (sub === 'rm') {
    const n = (tryGit(root, ['rm', '-n', ...rest.filter((a) => a !== '-q' && a !== '--quiet')]) ?? '').split('\n').filter(Boolean).length;
    if (n > LARGE_DELETION) found.push({ op: 'large-deletion', verdict: 'ask', reason: `git rm deletes ${n} tracked files (> ${LARGE_DELETION}) and needs approval` });
  }
  return found;
}

/** Repository-aware findings for a whole shell command (agents' `run_shell`). */
export function gitRepoFindings(root: string, command: string, actor: GitActor): GitFinding[] {
  const out: GitFinding[] = [];
  for (const inv of invocations(command)) {
    if (inv.kind === 'git') { out.push(...gitRepoArgsFindings(root, inv.args, actor)); continue; }
    const paths = inv.args.filter((a) => !a.startsWith('-'));
    if (!paths.length) continue;
    const tracked = (tryGit(root, ['ls-files', '--', ...paths]) ?? '').split('\n').filter(Boolean).length;
    if (tracked > LARGE_DELETION) out.push({ op: 'large-deletion', verdict: 'ask', reason: `rm deletes ${tracked} tracked files (> ${LARGE_DELETION}) and needs approval` });
  }
  return out;
}

export interface UserGitResult {
  status: 'ran' | 'needs-approval' | 'blocked';
  findings: GitFinding[];
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

/**
 * User-initiated git (`git.run` RPC, used by `helix git`): same rules as agents with the user actor. A deny or secret
 * finding blocks; an ask runs only with `approve: true`. Host-side git still never runs repository hooks (§20.1).
 */
export function runUserGit(root: string, args: unknown, opts: { approve?: boolean } = {}): UserGitResult {
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === 'string')) throw new Error('args must be a non-empty string array (git subcommand and arguments)');
  const findings = [...classifyGitArgs(args, 'user'), ...gitRepoArgsFindings(root, args, 'user')];
  if (findings.some((f) => f.verdict === 'deny')) return { status: 'blocked', findings };
  if (findings.length && !opts.approve) return { status: 'needs-approval', findings };
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { status: 'ran', findings, exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? '') };
}

/** Panel/CLI commit gate: a staged secret blocks; a large deletion needs `approve`. */
export function assertCommitAllowed(root: string, opts: { approve?: boolean } = {}): void {
  const findings = gitRepoArgsFindings(root, ['commit'], 'user');
  const blocked = findings.find((f) => f.verdict === 'deny');
  if (blocked) throw new Error(blocked.reason);
  const ask = findings.find((f) => f.verdict === 'ask');
  if (ask && !opts.approve) throw new Error(`${ask.reason} (pass approve: true)`);
}
