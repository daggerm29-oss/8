import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ToolRegistry, type PreviewCapture, type Tool } from './registry.ts';
import type { LocalSandbox } from '../sandbox/sandbox.ts';
import { FileOpError } from '../sandbox/files.ts';
import type { Changeset } from '../workspace/changeset.ts';
import { codeSearch, domainMap, findSymbol, graphQueryTool, impactTool, structuralSearchTool } from './index-tools.ts';
import { formatSnapshot } from '../preview/browser.ts';
import type { ActionResult, BrowserAction } from '../preview/session.ts';
import { smokeCheck } from '../verify/testgen.ts';
import { loadSkills, skillBody } from '../agent/skills.ts';


const readFile: Tool = {
  llm: 'none',
  spec: {
    name: 'read_file',
    description: 'Read a UTF-8 text file in the workspace. Returns numbered lines. Use startLine/endLine (1-based, inclusive) for large files.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path relative to the workspace root' }, startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 } }, required: ['path'] },
  },
  async run(args, { sandbox, signal }) {
    const abs = sandbox.resolvePath(String(args.path));
    const text = await readOrMissing(sandbox, abs, signal);
    if (text === null) return { content: `file not found: ${args.path}`, isError: true };
    if (text === DIRECTORY) return { content: `${args.path} is a directory; use list_dir`, isError: true };
    const lines = text.split('\n');
    const start = Math.max(1, Number(args.startLine ?? 1));
    const end = Math.min(lines.length, Number(args.endLine ?? lines.length));
    const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n');
    return { content: `${sandbox.relative(abs)} (lines ${start}-${end} of ${lines.length})\n${body}`, summary: `read ${sandbox.relative(abs)}` };
  },
};

const listDir: Tool = {
  llm: 'none',
  spec: {
    name: 'list_dir',
    description: 'List files and directories (skips node_modules, .git, build output). Directories end with /.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'integer', minimum: 1, maximum: 5 } } },
  },
  async run(args, { sandbox, signal }) {
    const root = sandbox.resolvePath(String(args.path ?? '.'));
    const out = await sandbox.listDir(root, Number(args.depth ?? 2), signal);
    return { content: out.join('\n') || '(empty)', summary: `listed ${sandbox.relative(root)}` };
  },
};

const search: Tool = {
  llm: 'none',
  spec: {
    name: 'search',
    description: 'Exact (fixed-string) search across workspace files. Returns path:line:text matches.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string', minLength: 1 }, path: { type: 'string' }, glob: { type: 'string', description: 'e.g. *.ts' } }, required: ['pattern'] },
  },
  async run(args, { sandbox, signal }) {
    const root = sandbox.resolvePath(String(args.path ?? '.'));
    const text = await sandbox.searchText(root, String(args.pattern), args.glob ? String(args.glob) : undefined, signal);
    const lines = text.split('\n').filter(Boolean).slice(0, 200);
    return { content: lines.length ? lines.join('\n') : 'no matches', summary: `search '${args.pattern}': ${lines.length} matches` };
  },
};

const DIRECTORY = Symbol('directory');

/** One in-sandbox read: the text, null when the file does not exist, or DIRECTORY. */
async function readOrMissing(sandbox: LocalSandbox, abs: string, signal?: AbortSignal): Promise<string | null | typeof DIRECTORY> {
  try {
    return await sandbox.readText(abs, signal);
  } catch (e) {
    if (e instanceof FileOpError && e.code === 'ENOENT') return null;
    if (e instanceof FileOpError && e.code === 'EISDIR') return DIRECTORY;
    throw e;
  }
}

async function checkpointPrev(sandbox: LocalSandbox, abs: string, beforeWrite?: (p: string, prev: string | null) => void, signal?: AbortSignal): Promise<void> {
  if (!beforeWrite) return;
  const prev = await readOrMissing(sandbox, abs, signal);
  beforeWrite(abs, typeof prev === 'string' ? prev : null);
}

async function writeWithCheckpoint(sandbox: LocalSandbox, abs: string, content: string, beforeWrite?: (p: string, prev: string | null) => void, signal?: AbortSignal, changeset?: Changeset): Promise<void> {
  await checkpointPrev(sandbox, abs, beforeWrite, signal);
  if (changeset) await changeset.write(abs, content);
  else await sandbox.writeText(abs, content, signal);
}

const createFile: Tool = {
  llm: 'none',
  spec: {
    name: 'create_file',
    description: 'Create a new file with the full content. Fails if the path already exists (use edit_file or write_file).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  async run(args, { sandbox, beforeWrite, signal, changeset }) {
    const abs = sandbox.resolvePath(String(args.path), 'write');
    if ((await readOrMissing(sandbox, abs, signal)) !== null) return { content: `${args.path} already exists; use edit_file`, isError: true };
    await checkpointPrev(sandbox, abs, beforeWrite, signal);
    if (changeset) await changeset.create(abs, String(args.content));
    else await sandbox.writeText(abs, String(args.content), signal);
    return { content: `created ${sandbox.relative(abs)}${changeset ? ` in changeset ${changeset.id}` : ''}`, summary: `created ${sandbox.relative(abs)}` };
  },
};

const deleteFile: Tool = {
  llm: 'none',
  spec: {
    name: 'delete_file',
    description: 'Delete a file. The deletion is part of the task changeset and can be rejected by the user.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  async run(args, { sandbox, beforeWrite, signal, changeset }) {
    const abs = sandbox.resolvePath(String(args.path), 'write');
    const prev = await readOrMissing(sandbox, abs, signal);
    if (prev === null) return { content: `file not found: ${args.path}`, isError: true };
    if (prev === DIRECTORY) return { content: `${args.path} is a directory; only files can be deleted`, isError: true };
    beforeWrite?.(abs, prev);
    if (changeset) await changeset.delete(abs);
    else await sandbox.deleteFile(abs, signal);
    return { content: `deleted ${sandbox.relative(abs)}`, summary: `deleted ${sandbox.relative(abs)}` };
  },
};

const renameFile: Tool = {
  llm: 'none',
  spec: {
    name: 'rename_file',
    description: 'Rename or move a file. Fails if the destination exists.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, new_path: { type: 'string' } }, required: ['path', 'new_path'] },
  },
  async run(args, { sandbox, beforeWrite, signal, changeset }) {
    const from = sandbox.resolvePath(String(args.path), 'write');
    const to = sandbox.resolvePath(String(args.new_path), 'write');
    const prev = await readOrMissing(sandbox, from, signal);
    if (prev === null) return { content: `file not found: ${args.path}`, isError: true };
    if (prev === DIRECTORY) return { content: `${args.path} is a directory; only files can be renamed`, isError: true };
    if ((await readOrMissing(sandbox, to, signal)) !== null) return { content: `${args.new_path} already exists`, isError: true };
    beforeWrite?.(from, prev);
    beforeWrite?.(to, null);
    if (changeset) await changeset.rename(from, to);
    else await sandbox.renameFile(from, to, signal);
    return { content: `renamed ${sandbox.relative(from)} → ${sandbox.relative(to)}`, summary: `renamed ${sandbox.relative(from)}` };
  },
};

const writeFile: Tool = {
  llm: 'none',
  spec: {
    name: 'write_file',
    description: 'Create or overwrite a file with the full content. Prefer edit_file for small changes to existing files.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  async run(args, { sandbox, beforeWrite, signal, changeset }) {
    const abs = sandbox.resolvePath(String(args.path), 'write');
    await writeWithCheckpoint(sandbox, abs, String(args.content), beforeWrite, signal, changeset);
    return { content: `wrote ${sandbox.relative(abs)} (${String(args.content).split('\n').length} lines)`, summary: `wrote ${sandbox.relative(abs)}` };
  },
};

const editFile: Tool = {
  llm: 'none',
  spec: {
    name: 'edit_file',
    description: 'Replace an exact string in a file. old_string must match exactly once unless replace_all is true. Include enough context to be unique.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string', minLength: 1 }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_string', 'new_string'] },
  },
  async run(args, { sandbox, beforeWrite, signal, changeset }) {
    const abs = sandbox.resolvePath(String(args.path), 'write');
    const text = await readOrMissing(sandbox, abs, signal);
    if (typeof text !== 'string') return { content: `file not found: ${args.path}`, isError: true };
    const oldS = String(args.old_string);
    const count = text.split(oldS).length - 1;
    if (count === 0) return { content: `old_string not found in ${args.path}. Re-read the file and copy the exact text (including whitespace).`, isError: true };
    if (count > 1 && !args.replace_all) return { content: `old_string matches ${count} times in ${args.path}; add surrounding context or set replace_all`, isError: true };
    const next = args.replace_all ? text.split(oldS).join(String(args.new_string)) : text.replace(oldS, () => String(args.new_string));
    await writeWithCheckpoint(sandbox, abs, next, beforeWrite, signal, changeset);
    return { content: `edited ${sandbox.relative(abs)} (${args.replace_all ? count : 1} replacement${count > 1 && args.replace_all ? 's' : ''})`, summary: `edited ${sandbox.relative(abs)}` };
  },
};

const runShell: Tool = {
  llm: 'none',
  spec: {
    name: 'run_shell',
    description: 'Run a bash command in the workspace sandbox (network only to allowlisted hosts such as registry.npmjs.org, via the Helix proxy). Returns exit code, stdout, and stderr. Use it to run tests.',
    inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1 }, cwd: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1000, maximum: 600_000 } }, required: ['command'] },
  },
  async run(args, { sandbox, signal }) {
    const r = await sandbox.exec(String(args.command), { cwd: args.cwd ? String(args.cwd) : undefined, timeoutMs: Number(args.timeoutMs ?? 120_000), signal });
    const status = r.timedOut ? `timed out after ${args.timeoutMs ?? 120_000}ms` : `exit code ${r.exitCode ?? r.signal}`;
    return {
      content: `${status}${r.truncated ? ' (output truncated)' : ''}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`,
      isError: r.exitCode !== 0,
      summary: `$ ${String(args.command).slice(0, 80)} → ${status}`,
    };
  },
};

/** Dev server start (F-PRV-1, §17.2). The server keeps running after the call; its URL is on the host loopback. */
const startDevServerTool: Tool = {
  llm: 'none',
  spec: {
    name: 'start_dev_server',
    description: 'Start the workspace web dev server (package.json "dev" or "start" script) in the sandbox, or reuse the running one. Returns its preview URL once it answers HTTP. Install dependencies first with run_shell.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_args, { startDevServer }) {
    if (!startDevServer) return { content: 'dev servers are not available in this context', isError: true, summary: 'start_dev_server unavailable' };
    try {
      const s = await startDevServer();
      return { content: `dev server running: ${s.url} (command: ${s.command}, sandbox port ${s.port})`, summary: `dev server → ${s.url}` };
    } catch (e) {
      return { content: `dev server failed: ${(e as Error).message}`, isError: true, summary: 'dev server failed' };
    }
  },
};

const previewPathSchema = { type: 'object', properties: { path: { type: 'string', description: 'Page path on the dev server, e.g. "/" or "/about" (default "/")' } }, additionalProperties: false } as const;

function formatConsole(entries: PreviewCapture['console']): string {
  if (!entries.length) return '(no console messages)';
  return entries.slice(0, 50).map((e) => `[${e.level}${e.count > 1 ? ` ×${e.count}` : ''}] ${e.text}${e.url ? ` (${e.url}${e.line !== undefined ? `:${e.line + 1}` : ''})` : ''}`).join('\n');
}

/** Browser tools, minimal (F-PRV-5, §18.5): headless Chrome against the running dev server. */
const previewScreenshot: Tool = {
  llm: 'none',
  spec: {
    name: 'preview_screenshot',
    description: 'Load a page of the running dev server in a headless browser and take a screenshot. Returns the PNG path, page title, visible text excerpt and console errors. Start the server with start_dev_server first.',
    inputSchema: previewPathSchema,
  },
  async run(args, { previewBrowser }) {
    if (!previewBrowser) return { content: 'browser tools are not available in this context', isError: true, summary: 'preview_screenshot unavailable' };
    try {
      const s = await previewBrowser.screenshot((args as { path?: string }).path);
      const errors = s.console.filter((e) => e.level === 'error');
      return {
        content: `screenshot saved: ${s.path} (${s.bytes} bytes)\nurl: ${s.url}\ntitle: ${s.title}\nload: ${s.status}\nvisible text:\n${s.text.slice(0, 1500)}\nconsole errors:\n${formatConsole(errors)}`,
        summary: `screenshot ${s.url} · ${errors.length} console error(s)`,
      };
    } catch (e) {
      return { content: `screenshot failed: ${(e as Error).message}`, isError: true, summary: 'preview_screenshot failed' };
    }
  },
};

const previewSnapshot: Tool = {
  llm: 'none',
  spec: {
    name: 'preview_snapshot',
    description: 'Environment Snapshot of a dev-server page: pruned accessibility tree with stable refs (@e…), console errors (deduplicated), and failed/slow network requests. Repeat calls on the same page return only what changed (added/removed/changed refs); pass full: true for the whole tree. Cheaper than a screenshot for checking UI state.',
    inputSchema: { type: 'object', properties: { ...previewPathSchema.properties, full: { type: 'boolean', description: 'Return the full tree instead of a diff' }, current: { type: 'boolean', description: 'Snapshot the page as it is now (after preview_action) instead of loading path' }, visual: { type: 'boolean', description: 'Also attach a screenshot (otherwise only a pHash is returned; costs ~1,000 tokens)' } } },
  },
  async run(args, { previewBrowser }) {
    if (!previewBrowser) return { content: 'browser tools are not available in this context', isError: true, summary: 'preview_snapshot unavailable' };
    try {
      const s = await previewBrowser.snapshot((args as { path?: string }).path, { current: Boolean(args.current), visual: Boolean(args.visual) });
      return { content: formatSnapshot(s, { full: Boolean(args.full) }), summary: `snapshot #${s.seq} ${s.page.url} · ${s.console.newErrors.length} error(s) · ${s.network.failed.length} failed request(s)${s.diff ? ` · diff +${s.diff.added.length}/-${s.diff.removed.length}/~${s.diff.changed.length}` : ''}` };
    } catch (e) {
      return { content: `snapshot failed: ${(e as Error).message}`, isError: true, summary: 'preview_snapshot failed' };
    }
  },
};
function formatAction(r: ActionResult): string {
  if (r.status === 'error') return `${r.action} error ${r.code}: ${r.message}${r.freshSnapshot ? `\nfresh snapshot:\n${formatSnapshot(r.freshSnapshot, { full: true })}` : ''}`;
  const out = [`${r.action} ok`];
  if (r.assertion) out.push(`assertion: ${JSON.stringify(r.assertion)}`);
  if (r.screenshot) out.push(`screenshot saved: ${r.screenshot.path} (${r.screenshot.w}x${r.screenshot.h}, ${r.screenshot.bytes} bytes)`);
  if (r.value !== undefined) out.push(`value: ${JSON.stringify(r.value)?.slice(0, 4000)}`);
  if (r.recording) out.push(`recorded ${r.recording.steps.length} step(s):\n${JSON.stringify(r.recording.steps)}\nplaywright test:\n${r.recording.spec}`);
  if (r.replayed !== undefined) out.push(`replayed ${r.replayed} step(s)`);
  if (r.snapshot) out.push(formatSnapshot(r.snapshot));
  return out.join('\n');
}

/** Automation tools (F-PRV-5, §18.5): act on refs from the latest snapshot; stale refs fail with STALE_REF and a fresh snapshot. */
const previewAction: Tool = {
  llm: 'none',
  spec: {
    name: 'preview_action',
    description: 'Interact with the current dev-server page by snapshot ref (@e…): navigate {url: path}, click/hover {ref}, fill {ref, value}, select {ref, value}, press {key, ref?}, scroll {ref?|dy}, wait_for {condition: {ref,state:"visible|hidden|enabled"} | {text} | {networkIdleMs} | {url: regex} | {hmr: true}, timeoutMs?}, assert {kind: visible|text|count|status|no_console_errors|a11y, target?, expected?}, screenshot {region?: {ref}|{x,y,w,h}}, record_start, record_stop (returns steps and a Playwright test), replay {steps}. Interactions return the snapshot diff after the action. A ref that is gone returns STALE_REF with a fresh snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['navigate', 'click', 'hover', 'fill', 'select', 'press', 'scroll', 'wait_for', 'assert', 'screenshot', 'record_start', 'record_stop', 'replay'] },
        url: { type: 'string' }, ref: { type: 'string' }, value: { type: 'string' }, key: { type: 'string' }, dy: { type: 'number' },
        condition: { type: 'object' }, timeoutMs: { type: 'number' }, kind: { type: 'string' }, target: { type: 'string' }, expected: {},
        region: { type: 'object' }, steps: { type: 'array', items: { type: 'object' } },
      },
      required: ['action'],
    },
  },
  async run(args, { previewBrowser }) {
    if (!previewBrowser) return { content: 'browser tools are not available in this context', isError: true, summary: 'preview_action unavailable' };
    const action = String((args as { action?: unknown }).action ?? '');
    if (action === 'eval') return { content: 'use preview_eval for JavaScript evaluation (policy-gated)', isError: true, summary: 'preview_action eval refused' };
    try {
      const r = await previewBrowser.act(args as unknown as BrowserAction);
      return { content: formatAction(r), isError: r.status === 'error', summary: `preview_action ${action} → ${r.status === 'ok' ? 'ok' : r.code}${r.status === 'ok' && r.assertion ? ` (${r.assertion.pass ? 'pass' : 'fail'})` : ''}` };
    } catch (e) {
      return { content: `preview_action ${action} failed: ${(e as Error).message}`, isError: true, summary: `preview_action ${action} failed` };
    }
  },
};

/** `eval` is policy-gated (`browser.eval`, default ask; §18.5). */
const previewEval: Tool = {
  llm: 'none',
  spec: {
    name: 'preview_eval',
    description: 'Evaluate a JavaScript expression in the current dev-server page and return its JSON value. Needs approval (browser.eval); prefer preview_action and preview_snapshot.',
    inputSchema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'], additionalProperties: false },
  },
  async run(args, { previewBrowser }) {
    if (!previewBrowser) return { content: 'browser tools are not available in this context', isError: true, summary: 'preview_eval unavailable' };
    try {
      const r = await previewBrowser.act({ action: 'eval', expression: String((args as { expression?: unknown }).expression ?? '') });
      return { content: formatAction(r), isError: r.status === 'error', summary: `preview_eval → ${r.status === 'ok' ? 'ok' : r.code}` };
    } catch (e) {
      return { content: `preview_eval failed: ${(e as Error).message}`, isError: true, summary: 'preview_eval failed' };
    }
  },
};

const previewConsole: Tool = {
  llm: 'none',
  spec: {
    name: 'preview_console',
    description: 'Load a page of the running dev server in a headless browser and return its console messages and uncaught exceptions. Start the server with start_dev_server first.',
    inputSchema: previewPathSchema,
  },
  async run(args, { previewBrowser }) {
    if (!previewBrowser) return { content: 'browser tools are not available in this context', isError: true, summary: 'preview_console unavailable' };
    try {
      const c = await previewBrowser.console((args as { path?: string }).path);
      const errors = c.console.filter((e) => e.level === 'error').length;
      const failed = c.network.filter((n) => n.failed || (n.status ?? 0) >= 400);
      return { content: `url: ${c.url}\nload: ${c.status}\nconsole:\n${formatConsole(c.console)}\nnetwork: ${c.network.length} request(s), ${failed.length} failed, ${c.pending} pending${failed.map((n) => `\n  ${n.method} ${n.url} → ${n.failed ?? n.status}`).join('')}`, summary: `console ${c.url} · ${c.console.length} message(s), ${errors} error(s)` };
    } catch (e) {
      return { content: `console capture failed: ${(e as Error).message}`, isError: true, summary: 'preview_console failed' };
    }
  },
};

/** Explore subagent (F-ORC-1, §10.2): a read-only sub-loop that answers a codebase question with a short summary. */
const exploreTool: Tool = {
  llm: 'routed',
  spec: {
    name: 'explore',
    description: 'Delegate a codebase question to a read-only explore subagent (find_symbol, code_search, read_file). Returns a short summary with path:line evidence. Use it for open-ended "where/how is X done" questions to keep your own context small.',
    inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'The specific question to answer about the codebase' } }, required: ['question'], additionalProperties: false },
  },
  async run(args, { explore }) {
    const question = String((args as { question?: unknown }).question ?? '').trim();
    if (!question) return { content: 'question is required', isError: true };
    if (!explore) return { content: 'the explore subagent is not available in this context', isError: true, summary: 'explore unavailable' };
    try {
      const summary = await explore(question);
      return { content: summary, summary: `explore → ${summary.length} chars` };
    } catch (e) {
      return { content: `explore failed: ${(e as Error).message}`, isError: true, summary: 'explore failed' };
    }
  },
};

/** Test generation (F-TST-2, §9.6): keep a proposed test only if it passes and a mutation smoke check kills it. */
const proposeTest: Tool = {
  llm: 'none',
  spec: {
    name: 'propose_test',
    description: 'Propose a new unit test for a changed or uncovered symbol. Helix runs it in a scratch copy: it must pass on the current code and fail when an operator or return value in the target is flipped (mutation smoke check). Only then is the test file written. Returns the verdict and mutant results.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Test file to create, e.g. test/divide.test.js' },
        content: { type: 'string', description: 'Full test file content' },
        target: { type: 'string', description: 'Source file under test (mutated in the scratch copy)' },
        symbol: { type: 'string', description: 'Function/method under test; limits mutations to its lines' },
        command: { type: 'string', description: 'Command that runs just this test (default: node --test <path>)' },
      },
      required: ['path', 'content', 'target'],
      additionalProperties: false,
    },
  },
  async run(args, { sandbox, signal, index, beforeWrite }) {
    const path = sandbox.relative(sandbox.resolvePath(String(args.path), 'write'));
    const target = sandbox.relative(sandbox.resolvePath(String(args.target)));
    if (existsSync(sandbox.resolvePath(path))) return { content: `${path} already exists; propose a new test file`, isError: true };
    if (!existsSync(sandbox.resolvePath(target))) return { content: `target not found: ${target}`, isError: true };
    let range: { start: number; end: number } | undefined;
    if (args.symbol && index) {
      index.update();
      const hit = index.findSymbol(String(args.symbol)).find((s) => s.path === target && (s.name === args.symbol || s.qualifiedName === args.symbol));
      if (!hit) return { content: `symbol '${args.symbol}' not found in ${target}`, isError: true };
      range = { start: hit.line, end: hit.endLine };
    }
    const command = args.command ? String(args.command) : `node --test ${JSON.stringify(path)}`;
    const r = await smokeCheck(sandbox, { testPath: path, testContent: String(args.content), targetPath: target, range, command, signal });
    const table = r.mutants.map((m) => `  ${target}:${m.line} '${m.from}'→'${m.to}': ${m.killed ? 'killed' : 'survived'}`).join('\n');
    if (r.accepted) await writeWithCheckpoint(sandbox, sandbox.resolvePath(path, 'write'), String(args.content), beforeWrite, signal);
    return {
      content: `${r.accepted ? `ACCEPTED: wrote ${path}` : `REJECTED: ${path} not written`} — ${r.reason}${table ? `\nmutants:\n${table}` : ''}${r.accepted ? '' : `\ntest output (tail):\n${r.baseline.output}`}`,
      isError: !r.accepted,
      summary: `propose_test ${path}: ${r.accepted ? 'accepted' : 'rejected'} (${r.reason})`,
    };
  },
};

/** Skills (F-AGT-5, §9.7): the context lists only name + description; the body loads here. */
const useSkill: Tool = {
  llm: 'none',
  spec: {
    name: 'use_skill',
    description: 'Load the full instructions of a workspace skill listed under "Skills" in your context (skills/<name>/SKILL.md). Returns its body and any helper scripts.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1 } }, required: ['name'], additionalProperties: false },
  },
  async run(args, { sandbox }) {
    const r = skillBody(sandbox.root, String(args.name));
    if (!r) return { content: `unknown skill '${args.name}'. Available: ${loadSkills(sandbox.root).map((s) => s.name).join(', ') || '(none)'}`, isError: true };
    return { content: `# Skill: ${r.skill.name} (${r.skill.file})\n${r.body}${r.scripts.length ? `\n\nScripts (run with run_shell):\n${r.scripts.map((s) => `- ${s}`).join('\n')}` : ''}`, summary: `use_skill ${r.skill.name}` };
  },
};

/** Plan Mode output (F-AGT-2, §9.4). Only offered under the `plan` profile. */
export const submitPlan: Tool = {
  llm: 'none',
  spec: {
    name: 'submit_plan',
    description: 'Submit the final implementation plan (Plan Mode). Call exactly once when the plan is complete. Cite concrete files found with find_symbol/code_search/read_file.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string' },
        assumptions: { type: 'array', items: { type: 'string' } },
        affectedFiles: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' }, evidence: { type: 'string', description: 'symbol/line/import that proves relevance' } }, required: ['path', 'reason'] } },
        steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, description: { type: 'string' }, writeSet: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } } }, required: ['id', 'description'] } },
        risks: { type: 'array', items: { type: 'string' } },
        verification: { type: 'array', items: { type: 'string' } },
        openQuestions: { type: 'array', items: { type: 'string' } },
      },
      required: ['goal', 'affectedFiles', 'steps', 'verification'],
    },
  },
  async run(args, { submitArtifact, sandbox, index }) {
    if (!submitArtifact) return { content: 'submit_plan is only available in Plan Mode', isError: true };
    const files = (args.affectedFiles as Array<{ path: string }>) ?? [];
    const missing = files.filter((f) => { try { sandbox.resolvePath(f.path); return !existsSync(sandbox.resolvePath(f.path)); } catch { return true; } }).map((f) => f.path);
    let impactArtifactId: string | undefined;
    let impactNote = '';
    if (index) {
      index.update();
      const planned = new Set(files.map((f) => f.path));
      const report = index.planImpact(files.map((f) => f.path).filter((p) => !missing.includes(p)));
      report.dependentsNotInPlan = report.dependentsNotInPlan.filter((p) => !planned.has(p));
      impactArtifactId = submitArtifact('impact', 'Impact Report', report);
      impactNote = `\nImpact Report ${impactArtifactId}: risk ${report.riskScore} (${report.riskTerms.map((t) => `${t.term}=${t.value}×${t.weight}`).join(' + ')}); dependents ${report.transitiveDependents.count}; tests ${report.coveringTests.join(', ') || 'none'}${report.dependentsNotInPlan.length ? `; dependents not in the plan: ${report.dependentsNotInPlan.join(', ')}` : ''}`;
    }
    const id = submitArtifact('plan', String(args.goal).slice(0, 120), { ...args, unverifiedPaths: missing, ...(impactArtifactId ? { impactArtifactId } : {}) });
    return { content: `plan saved as ${id}${missing.length ? `; note: these paths do not exist yet (new files?): ${missing.join(', ')}` : ''}.${impactNote}\nNow reply with a one-paragraph summary and stop.`, summary: `plan ${id}: ${(args.steps as unknown[]).length} steps` };
  },
};

export function builtinTools(): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of [readFile, listDir, search, findSymbol, codeSearch, impactTool, domainMap, structuralSearchTool, graphQueryTool, writeFile, editFile, createFile, deleteFile, renameFile, runShell, startDevServerTool, previewScreenshot, previewConsole, previewSnapshot, previewAction, previewEval, exploreTool, proposeTest, useSkill, submitPlan]) reg.register(t);
  return reg;
}
