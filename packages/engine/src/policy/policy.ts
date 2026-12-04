import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyGitCommand, type GitFinding } from '../workspace/git-safeguards.ts';
/**
 * Policy engine v0 (F-ORC-4 subset, §10.5, §25.4). Every tool call is classified into an action class
 * and resolved to allow / ask / deny for the task's profile. In the headless profile (`helix -p`) an
 * `ask` resolves to `deny` unless the class or exact tool was preapproved (§5.7).
 */
export type ActionClass = 'read' | 'write' | 'exec' | 'network' | 'destructive';
export type PolicyProfile = 'headless' | 'interactive' | 'plan';
export type Verdict = 'allow' | 'ask' | 'deny';

/** User-facing approval classes (§10.5); preapprovals and batch approvals may name them. */
export type ApprovalClass =
  | 'read' | 'fs.write' | 'fs.delete' | 'shell.exec' | 'net.domain' | 'mcp.tool'
  | 'git.commit' | 'git.push' | 'deploy' | 'deploy.production' | 'dependency.install' | 'browser.eval';

export interface PolicyDecision {
  verdict: Verdict;
  actionClass: ActionClass;
  approvalClass: ApprovalClass;
  reason: string;
}

/** Deploy CLIs (FR-18 `deploy` class). Production deploys are a separate class that is never preapprovable (R1.46). */
const DEPLOY = /\b(vercel|netlify|flyctl|fly|firebase|wrangler|railway|surge|heroku|amplify)\b[^;&|\n]*\b(deploy|publish|up|release)\b|\bvercel(\s+--?[\w-]+(=\S+)?)*\s*($|[;&|\n])|\bgcloud\s+(app|run)\s+deploy\b|\bkubectl\s+(apply|rollout)\b|\bhelm\s+(install|upgrade)\b|\bdocker\s+push\b/;
const PRODUCTION = /(^|\s)(--prod|--production|--prod=true|-p\s+production|--environment[= ]prod(uction)?|--env[= ]prod(uction)?)(\s|$)|\bproduction\b/;

export function approvalClass(tool: string, args: unknown, classes = DYNAMIC_CLASS): ApprovalClass {
  if (tool === 'net.domain') return 'net.domain';
  if (tool.startsWith('mcp__') || classes.has(tool)) return 'mcp.tool';
  if (tool === 'delete_file') return 'fs.delete';
  if (tool === 'preview_eval') return 'browser.eval';
  if (TOOL_CLASS[tool] === 'write') return 'fs.write';
  if (TOOL_CLASS[tool] === 'read') return 'read';
  if (tool !== 'run_shell') return 'shell.exec';
  const command = String((args as { command?: unknown })?.command ?? '');
  if (DEPLOY.test(command)) return PRODUCTION.test(command) ? 'deploy.production' : 'deploy';
  if (/\bgit\b[^;&|\n]*\spush\b/.test(command)) return 'git.push';
  if (/\bgit\b[^;&|\n]*\scommit\b/.test(command)) return 'git.commit';
  if (NETWORK[2][0].test(command)) return 'dependency.install';
  for (const [re] of NETWORK) if (re.test(command)) return 'net.domain';
  return 'shell.exec';
}

const DESTRUCTIVE: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\*|\.\.?)(\s|$)/, 'recursive delete of a root, home, or parent path'],
  [/\bgit\s+push\b/, 'git push publishes changes'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/, 'discards uncommitted work'],
  [/\b(sudo|su)\s/, 'privilege escalation'],
  [/\b(mkfs|fdisk|shutdown|reboot)\b|\bdd\s+if=/, 'system-level destructive command'],
  [/:\(\)\s*\{.*\};\s*:/, 'fork bomb'],
  [/\b(npm|pnpm|yarn)\s+publish\b/, 'publishes a package'],
  [/\bchmod\s+-R\s+777\s+\//, 'recursive permission change on root'],
];

const NETWORK: Array<[RegExp, string]> = [
  [/(curl|wget)\b[^|]*\|\s*(ba)?sh\b/, 'pipes a download into a shell'],
  [/\b(curl|wget|ssh|scp|rsync|nc|telnet)\b/, 'network client'],
  [/\b(npm|pnpm|yarn)\s+(install|i|add)\b|\bpip3?\s+install\b|\bcargo\s+install\b/, 'package install fetches from the network'],
];

const TOOL_CLASS: Record<string, ActionClass> = {
  read_file: 'read', list_dir: 'read', tool_search: 'read', search: 'read', find_symbol: 'read', code_search: 'read', domain_map: 'read', submit_plan: 'read', use_skill: 'read',
  preview_screenshot: 'read', preview_console: 'read', preview_snapshot: 'read', preview_action: 'read', explore: 'read',
  preview_eval: 'exec',
  write_file: 'write', edit_file: 'write', create_file: 'write', delete_file: 'write', rename_file: 'write',
  run_shell: 'exec', start_dev_server: 'exec', propose_test: 'exec',
};

/** Dynamically registered tools (MCP, F-MCP-3 v0) declare their class here; unknown `mcp__*` tools default to network. */
export class ToolClasses extends Map<string, { actionClass: ActionClass; reason: string; autoAllow?: boolean }> {}
const DYNAMIC_CLASS = new ToolClasses();

/** `autoAllow` ("always allow", F-MCP-3) turns an `ask` into `allow`; it never overrides a profile `deny`. */
export function registerToolClass(tool: string, actionClass: ActionClass, reason: string, opts: { autoAllow?: boolean } = {}, classes = DYNAMIC_CLASS): void {
  classes.set(tool, { actionClass, reason, ...(opts.autoAllow ? { autoAllow: true } : {}) });
}

/** Forgets a dynamically registered class (MCP server removed or reconnected), including any auto-allow. */
export function unregisterToolClass(tool: string, classes = DYNAMIC_CLASS): void {
  classes.delete(tool);
}

export function classify(tool: string, args: unknown, classes = DYNAMIC_CLASS): { actionClass: ActionClass; reason: string } {
  const dynamic = classes.get(tool);
  if (dynamic) return { actionClass: dynamic.actionClass, reason: dynamic.reason };
  if (tool.startsWith('mcp__')) return { actionClass: 'network', reason: 'MCP tool (external side effects)' };
  if (tool === 'run_shell') {
    const command = String((args as { command?: unknown })?.command ?? '');
    if (DEPLOY.test(command)) return { actionClass: 'destructive', reason: PRODUCTION.test(command) ? 'production deploy' : 'deploys the app' };
    for (const [re, reason] of DESTRUCTIVE) if (re.test(command)) return { actionClass: 'destructive', reason };
    for (const [re, reason] of NETWORK) if (re.test(command)) return { actionClass: 'network', reason };
    return { actionClass: 'exec', reason: 'sandboxed shell command' };
  }
  return { actionClass: TOOL_CLASS[tool] ?? 'exec', reason: TOOL_CLASS[tool] ? `${TOOL_CLASS[tool]} tool` : 'unknown tool treated as exec' };
}

const MATRIX: Record<PolicyProfile, Record<ActionClass, Verdict>> = {
  headless: { read: 'allow', write: 'allow', exec: 'allow', network: 'ask', destructive: 'ask' },
  interactive: { read: 'allow', write: 'allow', exec: 'ask', network: 'ask', destructive: 'ask' },
  plan: { read: 'allow', write: 'deny', exec: 'deny', network: 'deny', destructive: 'deny' },
};

/**
 * `tainted` (F-MCP-5, Arch §25.6): the task has read untrusted tool output. High-risk follow-ups
 * (network, destructive) then lose blanket auto-approval (class preapproval, `all`, MCP alwaysAllow) and
 * need a confirmation; only an explicit per-tool preapproval (`tool:<name>`) still allows them.
 */
/** Git safeguards (F-GIT-5, §20.6): pushes agents may never make, regardless of profile or preapproval. */
export function forbiddenGitPush(command: string): string | null {
  return classifyGitCommand(command, 'agent').find((f) => f.verdict === 'deny' && (f.op === 'force-push' || f.op === 'protected-push'))?.reason ?? null;
}

/** Per-class policy rules (R1.20b, §10.5, §25.4): `{ "fs.write": "ask", "git.push": "deny" }`. */
export type PolicyRules = Partial<Record<ApprovalClass, Verdict>>;
/**
 * Rule layers in precedence order: user (`$HELIX_HOME/policy.json`) > workspace (the repo's `.helix/policy.json`
 * once the user trusts the workspace) > repo (the same file while untrusted: restrictions only).
 */
export interface PolicyLayers { user?: PolicyRules; workspace?: PolicyRules; repo?: PolicyRules }

const APPROVAL_CLASSES = new Set<string>(['read', 'fs.write', 'fs.delete', 'shell.exec', 'net.domain', 'mcp.tool', 'git.commit', 'git.push', 'deploy', 'deploy.production', 'dependency.install', 'browser.eval']);
const VERDICTS = new Set<string>(['allow', 'ask', 'deny']);
const STRICTNESS: Record<Verdict, number> = { allow: 0, ask: 1, deny: 2 };

/** Validates a parsed rules object; unknown classes or verdicts throw so a typo never silently loosens policy. */
export function parsePolicyRules(raw: unknown, source: string): PolicyRules {
  let rules: unknown = raw;
  // `policy.json` is shared with the model policy (`models`, read by models/roles.ts); a structured file keeps rules under `rules`.
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && ('rules' in raw || 'models' in raw)) {
    for (const key of Object.keys(raw)) if (key !== 'rules' && key !== 'models') throw new Error(`${source}: unknown top-level key '${key}' (expected "rules" and/or "models")`);
    rules = (raw as { rules?: unknown }).rules ?? {};
  }
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new Error(`${source}: expected { "rules": { "<class>": "allow|ask|deny" } }`);
  const out: PolicyRules = {};
  for (const [cls, v] of Object.entries(rules as Record<string, unknown>)) {
    if (!APPROVAL_CLASSES.has(cls)) throw new Error(`${source}: unknown approval class '${cls}'`);
    if (typeof v !== 'string' || !VERDICTS.has(v)) throw new Error(`${source}: '${cls}' must be allow, ask or deny`);
    out[cls as ApprovalClass] = v as Verdict;
  }
  return out;
}

/**
 * Merged rule for one class (§25.4): a `deny` at any level wins; otherwise the highest level that names the class
 * decides. Repo rules (untrusted) can only tighten the result, never loosen it.
 */
export function ruleFor(layers: PolicyLayers | undefined, cls: ApprovalClass): { verdict: Verdict; level: 'user' | 'workspace' | 'repo' } | null {
  if (!layers) return null;
  let merged: { verdict: Verdict; level: 'user' | 'workspace' | 'repo' } | null = null;
  for (const level of ['user', 'workspace'] as const) {
    const v = layers[level]?.[cls];
    if (!v) continue;
    if (v === 'deny') return { verdict: 'deny', level };
    merged ??= { verdict: v, level };
  }
  const repo = layers.repo?.[cls];
  if (repo && STRICTNESS[repo] > STRICTNESS[merged?.verdict ?? 'allow']) merged = { verdict: repo, level: 'repo' };
  return merged;
}

/**
 * `gitFindings`: repository-aware git safeguard results for this call (staged secrets, large deletions; computed by the
 * runtime with {@link gitRepoFindings}). Git safeguard asks (§20.6) always need a person: preapproval never covers them.
 */
export function evaluate(input: { tool: string; args: unknown; profile: PolicyProfile; preapprove?: string[]; sandboxHasNetwork?: boolean; tainted?: boolean; rules?: PolicyLayers; gitFindings?: GitFinding[]; classes?: ToolClasses }): PolicyDecision {
  const classes = input.classes ?? DYNAMIC_CLASS;
  let { actionClass, reason } = classify(input.tool, input.args, classes);
  const cls = approvalClass(input.tool, input.args, classes);
  const git = input.tool === 'run_shell' ? [...classifyGitCommand(String((input.args as { command?: unknown })?.command ?? ''), 'agent'), ...(input.gitFindings ?? [])] : [];
  const gitDeny = git.find((f) => f.verdict === 'deny');
  if (gitDeny) return { verdict: 'deny', actionClass, approvalClass: cls, reason: gitDeny.reason };
  let verdict = MATRIX[input.profile][actionClass];
  if (cls === 'browser.eval' && verdict === 'allow') { verdict = 'ask'; reason = `${reason}; arbitrary JavaScript in the preview page ('browser.eval' defaults to ask, §18.5)`; }
  const rule = ruleFor(input.rules, cls);
  if (rule?.verdict === 'deny') return { verdict: 'deny', actionClass, approvalClass: cls, reason: `${reason}; ${rule.level} policy denies '${cls}'` };
  const gitAsk = git.find((f) => f.verdict === 'ask');
  if (gitAsk && verdict !== 'deny') {
    const why = `${gitAsk.reason} (git safeguard, §20.6)`;
    if (input.profile === 'headless') return { verdict: 'deny', actionClass, approvalClass: cls, reason: `${why}; headless mode cannot approve it and preapproval does not cover it` };
    return { verdict: 'ask', actionClass, approvalClass: cls, reason: why };
  }
  let ruleAsk = false;
  if (rule && verdict !== 'deny' && cls !== 'deploy.production') {
    if (rule.verdict === 'ask' && verdict === 'allow') { verdict = 'ask'; ruleAsk = true; reason = `${reason}; ${rule.level} policy asks for '${cls}'`; }
    else if (rule.verdict === 'allow' && verdict === 'ask' && rule.level !== 'repo' && !(input.tainted === true && (actionClass === 'network' || actionClass === 'destructive'))) verdict = 'allow';
  }
  if (cls === 'deploy.production') {
    if (verdict === 'deny') return { verdict, actionClass, approvalClass: cls, reason: `${reason}; Plan Mode is read-only` };
    if (input.profile === 'headless') return { verdict: 'deny', actionClass, approvalClass: cls, reason: `${reason}; production deploys always need a person to approve and cannot be preapproved` };
    return { verdict: 'ask', actionClass, approvalClass: cls, reason: `${reason}; production deploys always need a person to approve` };
  }
  const pre = new Set(input.preapprove ?? []);
  const highRisk = actionClass === 'network' || actionClass === 'destructive';
  const taintGate = input.tainted === true && highRisk;
  if (verdict === 'ask' && pre.has(`tool:${input.tool}`)) verdict = 'allow';
  if (verdict === 'ask' && !taintGate && !ruleAsk && classes.get(input.tool)?.autoAllow) verdict = 'allow';
  if (verdict === 'ask' && !taintGate && ((!ruleAsk && pre.has(actionClass)) || pre.has(cls) || pre.has('all'))) verdict = 'allow';
  if (input.profile === 'plan' && verdict === 'deny' && actionClass !== 'read') reason = `${reason}; Plan Mode is read-only until the user approves the plan (plan.approve)`;
  if (verdict === 'ask' && taintGate) reason = `${reason}; the task has read untrusted tool output, so '${actionClass}' actions need confirmation`;
  if (verdict === 'ask' && input.profile === 'headless') return { verdict: 'deny', actionClass, approvalClass: cls, reason: `${reason}; headless mode denies '${actionClass}' unless preapproved (--allow ${taintGate ? `tool:${input.tool}` : actionClass})` };
  return { verdict, actionClass, approvalClass: cls, reason };
}

/** Reads one rules file; a missing file is no rules, an invalid one throws (fail closed at the caller). */
function readRules(path: string): PolicyRules | undefined {
  if (!existsSync(path)) return undefined;
  return parsePolicyRules(JSON.parse(readFileSync(path, 'utf8')), path);
}

/**
 * Loads the rule layers for a task: `$HELIX_HOME/policy.json` (user) and `<workspace>/.helix/policy.json`, which counts
 * as the workspace level only once the user trusts the workspace; until then it is a repo layer that can only restrict.
 */
export function loadPolicyLayers(opts: { helixHome?: string; workspaceRoot: string; trusted: boolean }): PolicyLayers {
  const user = opts.helixHome ? readRules(join(opts.helixHome, 'policy.json')) : undefined;
  const repoFile = readRules(join(opts.workspaceRoot, '.helix', 'policy.json'));
  return { ...(user ? { user } : {}), ...(repoFile ? (opts.trusted ? { workspace: repoFile } : { repo: repoFile }) : {}) };
}
