import type { CompactionOptions } from './context/compaction.ts';
import { embedderFromEnv, type Embedder } from './index/embedders.ts';
import { mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  Methods, Notifications, PROTOCOL_VERSION, RpcError, RpcErrorCode, RpcPeer, streamTransport,
  type InitializeParams, type InitializeResult, type ProviderAdapter, type TaskCreateParams, type Transport,
} from '@helix/protocol';
import { GeminiAdapter } from '@helix/provider-gemini';
import { OpenAIAdapter } from '@helix/provider-openai';
import { Db } from './storage/db.ts';
import { BlobStore } from './storage/blobs.ts';
import { EventBus } from './events/bus.ts';
import { Tracer } from './obs/tracing.ts';
import { Logger, helixHome } from './util/log.ts';
import { prefixedId, randomToken } from './util/ids.ts';
import { globalRedactor } from './util/redact.ts';
import { Vault } from './vault/vault.ts';
import { detectKeychain, type Keychain } from './vault/keychain.ts';
import { Ledger, loadOrgBudgetPolicy } from './models/ledger.ts';
import { ledgerDashboard, exportLedger, ledgerRows, validateLedgerFilter, type LedgerFilter } from './models/ledger-dashboard.ts';
import { ModelGateway } from './models/gateway.ts';
import { tierOf } from './models/router.ts';
import {
  cleanCommitMessage, commitMessagePrompt, conflictPrompt, gitBranchCreate, gitBranches, gitCreatePr, gitHunks, gitRebaseAbort, gitRebaseContinue,
  gitRebaseResolve, gitRebaseStart, gitRebaseState, gitStageHunk, gitStash, gitStashList, gitStashPop, gitSwitch, stripFences, type CreatePrInput,
} from './workspace/scm.ts';
import { ReplayAdapter, exportBundle, type SessionBundle } from './replay/bundle.ts';
import { builtinTools } from './tools/builtin.ts';
import { WorkspaceMcp } from './mcp/workspaces.ts';
import { McpManager, type McpServerConfig, type McpServerStatus } from './mcp/manager.ts';
import { TaskRuntime } from './agent/runtime.ts';
import type { PlanEdit } from './agent/plan-review.ts';
import { LocalSandbox, SandboxUnavailableError, availableBackends, mountNsAvailable, sandboxStatus, unshareAvailable } from './sandbox/sandbox.ts';
import { localOsTool } from './sandbox/localos.ts';
import { containerRuntime } from './sandbox/container.ts';
import { DEFAULT_EGRESS_ALLOWLIST, EgressProxy, type UpstreamOverride } from './sandbox/egress.ts';
import { NetPolicy, normalizeHost } from './sandbox/net-policy.ts';
import { DevServers } from './preview/devserver.ts';
import { PreviewBrowser } from './preview/browser.ts';
import { elementContext, mapElementToSource, parseLoc } from './preview/locate.ts';
import { listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile } from './workspace/files.ts';
import { gitDiff, gitStageAll, gitStatus } from './workspace/git.ts';
import { runUserGit } from './workspace/git-safeguards.ts';
import { explainInstructions } from './context/instructions.ts';
import { WorkspaceIndex, type GraphOp } from './index/index.ts';
import type { Lang } from './index/extract.ts';
import { parseDiagnostics } from './diagnostics/parsers.ts';
import { DepGate, gateUnattended } from './policy/depgate.ts';
import { listProblems, recordBrowserProblems, recordTerminalProblems } from './workspace/problems.ts';
import { TerminalHistory, openTerminal, type Terminal } from './terminal/history.ts';
import { desktopAsset } from './workspace/desktop-assets.ts';
import { getWorkbenchSettings, setWorkbenchSettings, searchWorkbench } from './workspace/workbench.ts';
import { startReaper } from './sandbox/reaper.ts';

export const ENGINE_VERSION = '0.1.0';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const XTERM_DIR = fileURLToPath(new URL('../node_modules/@xterm/xterm/', import.meta.url));
const UI_FILES: Record<string, { name: string; type: string }> = {
  '/index.html': { name: join(UI_DIR, 'index.html'), type: 'text/html; charset=utf-8' },
  '/app.js': { name: join(UI_DIR, 'app.js'), type: 'text/javascript; charset=utf-8' },
  '/app.css': { name: join(UI_DIR, 'app.css'), type: 'text/css; charset=utf-8' },
  '/vendor/xterm.js': { name: join(XTERM_DIR, 'lib/xterm.js'), type: 'text/javascript; charset=utf-8' },
  '/vendor/xterm.css': { name: join(XTERM_DIR, 'css/xterm.css'), type: 'text/css; charset=utf-8' },
};

export interface EngineOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  adapters?: ProviderAdapter[];
  /** Test seam for the masking proxy (F-SBX-4): where intercepted requests really go. */
  egressUpstream?: UpstreamOverride;
  /** How long a `network` approval waits before it is denied (default 5 min). */
  netApprovalTimeoutMs?: number;
  retry?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
  taskRetryScale?: number;
  /** Resume interrupted tasks on open (default true). */
  recover?: boolean;
  /** Build the code index and composed context per task (default true). */
  indexing?: boolean;
  /** Semantic embedder; default from `HELIX_EMBEDDINGS` (local | gemini | off). */
  embedder?: Embedder;
  /** Connect MCP servers from `$HELIX_HOME/mcp.json` (default true). */
  mcp?: boolean;
  /** Inline MCP server config (overrides mcp.json; tests). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Hide MCP tools behind tool_search above this many tools (default 30 or mcp.json `toolSearchThreshold`). */
  mcpToolSearchThreshold?: number;
  /** Transcript compaction (F-CTX-2). Env overrides: `HELIX_COMPACT_TRIGGER_TOKENS`, `HELIX_COMPACT_KEEP_TURNS`, `HELIX_COMPACT=off`. */
  compaction?: CompactionOptions;
  /** OS credential store for provider keys (default: detected from `env`). */
  keychain?: Keychain;
}

function compactionFrom(env: NodeJS.ProcessEnv, opts?: CompactionOptions): CompactionOptions {
  const num = (v?: string) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  return {
    ...opts,
    ...(env.HELIX_COMPACT === 'off' ? { enabled: false } : {}),
    ...(num(env.HELIX_COMPACT_TRIGGER_TOKENS) ? { triggerTokens: num(env.HELIX_COMPACT_TRIGGER_TOKENS) } : {}),
    ...(num(env.HELIX_COMPACT_KEEP_TURNS) ? { keepRecentTurns: num(env.HELIX_COMPACT_KEEP_TURNS) } : {}),
    ...(num(env.HELIX_COMPACT_MIN_SLICE_TOKENS) ? { minSliceTokens: num(env.HELIX_COMPACT_MIN_SLICE_TOKENS) } : {}),
  };
}

const TOPICS = ['task.*', 'agent.**', 'tool.*', 'model.*', 'verify.*', 'approval.*', 'ledger.*', 'budget.*', 'context.*', 'artifact.*', 'plan.*', 'gate.*', 'gates.*', 'checkpoint.*', 'workspace.*', 'egress.*', 'preview.*', 'secret.*', 'sandbox.*', 'policy.*', 'git.*', 'deploy.*', 'mcp.*'];

/** Helix Engine (§6.2): composition root for storage, bus, gateway, tools, sandbox, and the task runtime. */
export class Engine {
  readonly id = prefixedId('eng');
  readonly home: string;
  readonly db: Db;
  readonly termHistory: TerminalHistory;
  readonly bus: EventBus;
  readonly tracer: Tracer;
  readonly logger: Logger;
  readonly vault: Vault;
  readonly ledger: Ledger;
  readonly gateway: ModelGateway;
  readonly replay: ReplayAdapter;
  readonly runtime: TaskRuntime;
  private readonly embedder?: Embedder;
  readonly blobs: BlobStore;
  readonly mcp: McpManager;
  private readonly workspaceMcp: WorkspaceMcp;
  /** Allowlisting HTTP/CONNECT proxy shared by every sandbox (F-SBX-3). */
  readonly egress: EgressProxy;
  readonly net: NetPolicy;
  /** Managed workspace dev servers (F-PRV-1). */
  readonly devServers: DevServers;
  /** Lazily launched headless Chrome for agent browser tools (F-PRV-5). */
  readonly browser: PreviewBrowser;
  /** Where `secrets.bind` reads a value from when the caller passes only a name. */
  private readonly secretSource: NodeJS.ProcessEnv;
  /** Resolves once configured MCP servers are connected (or failed) and their tools are registered. */
  readonly mcpReady: Promise<McpServerStatus[]>;
  private heartbeat?: NodeJS.Timeout;
  private stopReaper?: () => void;
  private wss?: WebSocketServer;
  private http?: Server;
  private closed = false;
  private readonly terminals = new Map<string, LocalSandbox>();

  constructor(opts: EngineOptions = {}) {
    this.home = opts.home ?? helixHome();
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const env = opts.env ?? process.env;
    this.logger = new Logger({ dir: join(this.home, 'logs'), stderr: false, bindings: { engine: this.id } });
    this.db = new Db(join(this.home, 'engine.sqlite'));
    this.termHistory = new TerminalHistory(this.db);
    this.bus = new EventBus(this.db);
    this.tracer = new Tracer(this.db, { otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null, logger: this.logger });
    this.blobs = new BlobStore(join(this.home, 'blobs'), this.db);
    this.vault = new Vault(env, opts.keychain ?? detectKeychain(env));
    this.ledger = new Ledger(this.db, this.bus, { sessionId: this.id, orgPolicy: loadOrgBudgetPolicy(this.home) });
    this.replay = new ReplayAdapter();
    this.gateway = new ModelGateway({ adapters: [...(opts.adapters ?? [new GeminiAdapter(), new OpenAIAdapter()]), this.replay], vault: this.vault, ledger: this.ledger, tracer: this.tracer, logger: this.logger, retry: opts.retry });
    this.net = new NetPolicy({ db: this.db, bus: this.bus, workspaceId: (root) => this.runtime.workspaceFor(root).id, timeoutMs: opts.netApprovalTimeoutMs });
    this.egress = new EgressProxy({
      isAllowed: (host, ctx) => this.net.isAllowed(host, ctx),
      isToolAllowed: (host, ctx) => this.net.isToolAllowed(host, ctx),
      ask: (info, ctx) => this.net.ask(info, ctx),
      onDenied: (info, ctx) => {
        const attribution = { sandbox: ctx.sandboxId, ...(ctx.tool ? { tool: ctx.tool } : {}), ...(ctx.task ? { task: ctx.task } : {}) };
        this.bus.publish({ topic: 'egress.denied', ws: this.net.scope(ctx), data: { ...info, ...attribution }, persist: 'audit' });
        this.logger.warn('egress.denied', { ...info, ...attribution });
      },
      onInject: (info, ctx) => {
        this.bus.publish({ topic: 'secret.used', ws: this.runtime.workspaceFor(ctx.root).id, data: { name: info.secret, host: info.host, where: info.where, uses: info.uses, sandbox: ctx.sandboxId }, persist: 'audit' });
      },
      onExfil: (info, ctx) => {
        this.bus.publish({ topic: 'secret.exfil_attempt', ws: this.runtime.workspaceFor(ctx.root).id, data: { ...info, sandbox: ctx.sandboxId }, persist: 'audit' });
        this.logger.warn('secret.exfil_attempt', { ...info, sandbox: ctx.sandboxId });
      },
    }, { upstream: opts.egressUpstream });
    this.secretSource = env;
    const depGate = env.HELIX_DEP_GATE === 'off' ? undefined : new DepGate({ osvUrl: env.HELIX_OSV_URL, npmRegistryUrl: env.HELIX_NPM_REGISTRY_URL, pypiUrl: env.HELIX_PYPI_URL });
    // Every install path shares the gate (SEC-8): agent shell (runtime), hooks (runtime), dev-server start, MCP stdio launch.
    const unattended = depGate && ((source: 'dev_server' | 'mcp', ws: () => string) => async (command: string, root: string) => {
      const d = await gateUnattended(depGate, command, root);
      if (d) this.bus.publish({ topic: 'deps.checked', ws: ws(), data: { source, command: globalRedactor.redact(command).slice(0, 300), verdict: d.verdict, findings: d.findings }, persist: 'audit' });
      return d;
    });
    const devGate = unattended && ((root: string, command: string) => unattended('dev_server', () => this.runtime.workspaceFor(root).id)(command, root));
    this.devServers = new DevServers({
      depGate: devGate,
      egress: this.egress, createSandbox: (root) => this.runtime.sandboxFor(root, 'dev', { purpose: 'preview' }),
      workspaceId: (root) => this.runtime.workspaceFor(root).id,
      onReady: (root, info) => this.bus.publish({ topic: 'preview.ready', ws: this.runtime.workspaceFor(root).id, data: { ...info, workspacePath: root } }),
      onExit: (root, info, code) => this.bus.publish({ topic: 'preview.exited', ws: this.runtime.workspaceFor(root).id, data: { ...info, workspacePath: root, exitCode: code } }),
    });
    this.browser = new PreviewBrowser({
      outDir: join(this.home, 'screenshots'), allowTarget: (_host, port) => this.devServers.hostPorts().includes(port),
      onProblems: (problems, url) => {
        let port: number;
        try { port = Number(new URL(url).port); } catch { return; }
        const root = this.devServers.rootForPort(port);
        if (!root) return;
        const ws = this.runtime.workspaceFor(root).id;
        const diagnostics = recordBrowserProblems(this.db, ws, problems);
        this.bus.publish({ topic: 'workspace.problems_updated', ws, data: { diagnostics: listProblems(this.db, ws), browser: diagnostics }, persist: 'log' });
      },
    });
    const tools = builtinTools();
    const mcpOptions = { home: this.home, logger: this.logger, toolSearchThreshold: opts.mcpToolSearchThreshold, egress: this.egress, audit: (topic: string, data: Record<string, unknown>) => this.bus.publish({ topic, ws: 'engine', data, persist: 'audit' }), depGate: unattended && unattended('mcp', () => 'engine') };
    this.mcp = new McpManager({ ...mcpOptions, registry: tools, config: opts.mcpServers });
    this.workspaceMcp = new WorkspaceMcp(mcpOptions, builtinTools);
    this.mcpReady = opts.mcp === false ? Promise.resolve([]) : this.mcp.start();
    this.embedder = opts.embedder ?? embedderFromEnv(env);
    this.runtime = new TaskRuntime({ db: this.db, bus: this.bus, gateway: this.gateway, ledger: this.ledger, tools, tracer: this.tracer, engineId: this.id, blobs: this.blobs, logger: this.logger, egress: this.egress, devServers: this.devServers, browser: this.browser, taskRetryScale: opts.taskRetryScale, helixHome: this.home, replay: this.replay, indexing: opts.indexing, embedder: this.embedder, compaction: compactionFrom(env, opts.compaction),
      toolView: async (root, trusted) => {
        if (!opts.mcpServers && opts.mcp !== false) return this.workspaceMcp.forRoot(root, trusted);
        await this.mcpReady;
        return {registry: tools, manager: this.mcp, current: () => true};
      },
      invalidateTools: root => this.workspaceMcp.invalidate(root),
      depGate });

    const now = new Date().toISOString();
    this.db.run('INSERT INTO engine_instances (id, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)', this.id, process.pid, now, now);
    this.heartbeat = setInterval(() => this.db.run('UPDATE engine_instances SET heartbeat_at = ? WHERE id = ?', new Date().toISOString(), this.id), 5000);
    this.heartbeat.unref();
    this.reapSandboxes();
    if (opts.recover !== false) {
      const resumed = this.runtime.recover();
      if (resumed.length) this.logger.info('resumed interrupted tasks', { tasks: resumed });
    }
  }

  /**
   * Sandbox reaper (§16.4, SEC-12): on start and every 5 minutes, sandboxes whose owning Engine is gone are destroyed
   * (cgroup tree killed, labelled containers and directories removed); their rows are marked destroyed.
   */
  private reapSandboxes(): void {
    this.db.run(`UPDATE sandboxes SET state = 'destroyed', destroyed_at = ? WHERE state != 'destroyed' AND owner_engine != ?`, new Date().toISOString(), this.id);
    this.stopReaper = startReaper({ onReap: (r) => this.logger.info('reaped orphaned sandboxes', { sandboxes: r.reaped, containers: r.containers, cgroups: r.cgroups }) });
  }

  /** Register every JSON-RPC method (§22.1 M0 subset) on a peer. */
  attach(peer: RpcPeer, opts: { token?: string } = {}): void {
    let initialized = opts.token === undefined;
    const unsubs: Array<() => void> = [];
    const failClosed = (e: unknown): never => {
      if (e instanceof SandboxUnavailableError) throw new RpcError(RpcErrorCode.SandboxUnavailable, e.message, { code: e.code });
      throw e;
    };
    const guard = <P>(fn: (p: P) => unknown) => (params: unknown) => {
      if (!initialized) throw new RpcError(RpcErrorCode.InvalidRequest, 'call initialize with a valid token first');
      try {
        const r = fn((params ?? {}) as P);
        return r instanceof Promise ? r.catch(failClosed) : r;
      } catch (e) {
        return failClosed(e);
      }
    };
    peer.handle(Methods.initialize, (params): InitializeResult => {
      const p = (params ?? {}) as InitializeParams;
      if (opts.token !== undefined) {
        const a = Buffer.from(p.token ?? '');
        const b = Buffer.from(opts.token);
        if (a.length !== b.length || !timingSafeEqual(a, b)) throw new RpcError(RpcErrorCode.InvalidRequest, 'invalid token');
      }
      initialized = true;
      for (const topic of p.topics ?? []) unsubs.push(this.bus.subscribe(topic, (e) => peer.notify(Notifications.event, e)));
      return { engineVersion: ENGINE_VERSION, protocolVersion: PROTOCOL_VERSION, engineId: this.id, capabilities: { sandboxProviders: availableBackends(), defaultSandbox: sandboxStatus().backend, providers: this.gateway.providers().map((x) => x.id), topics: TOPICS } };
    });
    peer.onClose(() => unsubs.forEach((u) => u()));
    peer.handle(Methods.ping, () => ({ pong: true, at: new Date().toISOString() }));
    peer.handle(Methods.shutdown, guard(async () => {
      setTimeout(() => void this.close(), 10);
      return { ok: true };
    }));
    peer.handle(Methods.taskCreate, guard<TaskCreateParams>((p) => this.runtime.create(p)));
    peer.handle(Methods.taskStart, guard<{ id: string }>((p) => (this.runtime.start(p.id), this.runtime.summary(p.id))));
    peer.handle(Methods.taskResume, guard<{ id: string }>((p) => this.runtime.resume(p.id)));
    peer.handle(Methods.taskPause, guard<{ id: string }>((p) => this.runtime.pause(p.id)));
    peer.handle(Methods.taskActivity, guard<{ task: string }>((p) => this.runtime.activity(p.task)));
    peer.handle(Methods.taskRollback, guard<{ task: string; checkpoint: string }>((p) => this.runtime.rollback(p.task, p.checkpoint)));
    peer.handle(Methods.taskFork, guard<{ task: string; checkpoint: string; goal?: string; title?: string; provider?: string; model?: string; start?: boolean }>((p) => this.runtime.fork(p.task, p.checkpoint, p)));
    peer.handle(Methods.taskSetModel, guard<{ id: string; provider: string; model: string }>((p) => this.runtime.setModel(p.id, p)));
    peer.handle(Methods.taskCancel, guard<{ id: string }>((p) => this.runtime.cancel(p.id)));
    peer.handle(Methods.taskBudgetStop, guard<{ id: string }>((p) => this.runtime.budgetStop(p.id)));
    peer.handle(Methods.taskGet, guard<{ id: string }>((p) => this.runtime.summary(p.id)));
    peer.handle(Methods.taskList, guard<{ limit?: number }>((p) => this.runtime.list(p.limit)));
    peer.handle(Methods.taskWait, guard<{ id: string; timeoutMs?: number }>((p) => this.runtime.wait(p.id, p.timeoutMs)));
    peer.handle(Methods.taskTranscript, guard<{ id: string }>((p) => this.runtime.transcript(p.id)));
    peer.handle(Methods.approvalRespond, guard<{ approvalId: string; approved: boolean; always?: boolean }>((p) => {
      if (this.net.has(p.approvalId)) return { ...this.net.decide(p.approvalId, !p.approved ? 'deny' : p.always ? 'always' : 'once'), alwaysAllowed: null };
      let alwaysAllowed: { server: string; tool: string } | null = null;
      if (p.approved && p.always) {
        const tool = this.runtime.approvalTool(p.approvalId);
        alwaysAllowed = this.runtime.persistToolApproval(p.approvalId);
        if (!alwaysAllowed) throw new Error(`'always allow' is only supported for MCP tools (got ${tool ?? 'unknown approval'})`);
      }
      this.runtime.approve(p.approvalId, p.approved);
      if (alwaysAllowed) this.bus.publish({ topic: 'policy.changed', ws: 'engine', data: { change: 'mcp_always_allow', subject: `mcp:${alwaysAllowed.server}/${alwaysAllowed.tool}`, by: 'user' }, persist: 'audit' });
      return { ok: true, alwaysAllowed };
    }));
    peer.handle(Methods.approvalBatch, guard<{ approvalIds?: unknown; task?: unknown; approvalClass?: unknown; approved: boolean }>((p) => {
      if (typeof p.approved !== 'boolean') throw new Error('approved must be a boolean');
      const { selected, skipped } = this.runtime.approvalBatch(p);
      const decided: string[] = [];
      for (const a of selected) {
        if (this.net.has(a.id)) this.net.decide(a.id, p.approved ? 'once' : 'deny', 'user:batch');
        else this.runtime.approve(a.id, p.approved, 'user:batch');
        decided.push(a.id);
      }
      this.bus.publish({ topic: 'approval.batch', ws: 'engine', data: { approved: p.approved, decided, skipped, filter: { approvalIds: p.approvalIds ?? null, task: p.task ?? null, approvalClass: p.approvalClass ?? null }, by: 'user' }, persist: 'audit' });
      return { decided, skipped };
    }));
    peer.handle(Methods.ledgerReconcile, guard<{ task?: string; ws?: string; since?: string; tolerancePct?: number }>((p) => this.gateway.reconcile(p)));
    const ledgerFilter = (p: LedgerFilter & { workspacePath?: string }): LedgerFilter => {
      const ws = p.workspacePath ? this.runtime.workspaceFor(this.knownWorkspace(p.workspacePath)).id : p.ws;
      const filter = { task: p.task, ws, since: p.since };
      validateLedgerFilter(filter);
      return filter;
    };
    peer.handle(Methods.ledgerQuery, guard<LedgerFilter & { workspacePath?: string; entries?: boolean }>((p) => {
      const filter = ledgerFilter(p);
      return { totals: this.ledger.totals(filter), entries: p.entries ? ledgerRows(this.db, filter) : undefined };
    }));
    peer.handle(Methods.ledgerDashboard, guard<LedgerFilter & { workspacePath?: string }>((p) => ledgerDashboard(this.db, this.ledger, ledgerFilter(p))));
    peer.handle(Methods.ledgerExport, guard<LedgerFilter & { workspacePath?: string; format: 'json' | 'csv' }>((p) => exportLedger(this.db, ledgerFilter(p), p.format)));
    peer.handle(Methods.budgetsSet, guard<Parameters<Ledger['setBudget']>[0]>((p) => {
      const previous = this.ledger.getBudget(p.scope, p.scopeId);
      const id = this.ledger.setBudget(p);
      this.bus.publish({ topic: 'budget.override', ws: 'engine', task: p.scope === 'task' ? p.scopeId : undefined, data: { budgetId: id, scope: p.scope, scopeId: p.scopeId, previous: previous ?? null, next: p, by: 'user' }, persist: 'audit' });
      return { id };
    }));
    peer.handle(Methods.providersList, guard(() => this.gateway.providers()));
    peer.handle(Methods.modelsList, guard<{ provider: string }>((p) => this.gateway.listModels(p.provider)));
    peer.handle(Methods.sandboxCheck, guard(() => {
      const s = sandboxStatus();
      const lo = localOsTool();
      return { unshare: unshareAvailable(), mountNs: mountNsAvailable(), container: containerRuntime(), localOs: lo ? { tool: lo.kind, proc: lo.proc } : null, available: availableBackends(), default: s.backend, isolation: s.isolation, reason: s.reason };
    }));
    peer.handle(Methods.workbenchStatus, guard<{ workspacePath?: string }>((p) => this.workbenchStatus(p.workspacePath)));
    peer.handle(Methods.workbenchSettingsGet, guard<{ workspacePath: string }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      return getWorkbenchSettings(this.db, this.runtime.workspaceFor(root).id);
    }));
    peer.handle(Methods.workbenchSettingsSet, guard<{ workspacePath: string; profile?: unknown; layout?: unknown; keymap?: unknown }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      return setWorkbenchSettings(this.db, this.runtime.workspaceFor(root).id, p);
    }));
    peer.handle(Methods.workbenchSearch, guard<{ workspacePath: string; query: string }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      if (typeof p.query !== 'string' || p.query.length > 100) throw new Error('Invalid palette query');
      this.index(root).update();
      return searchWorkbench(this.db, root, this.runtime.workspaceFor(root).id, p.query);
    }));
    peer.handle(Methods.workspaceTrust, guard<{ workspacePath: string; trusted: boolean; lightMode?: boolean }>((p) => {
      if (typeof p.workspacePath !== 'string' || !p.workspacePath) throw new Error('workspacePath is required');
      let root: string;
      try { root = realpathSync(resolve(p.workspacePath)); } catch { throw new Error(`no such workspace: ${p.workspacePath}`); }
      if (!statSync(root).isDirectory()) throw new Error(`not a directory: ${p.workspacePath}`);
      const ws = this.runtime.workspaceFor(root);
      const busy = this.db.all<{ id: string }>('SELECT id FROM tasks WHERE ws = ?', ws.id).find((t) => this.runtime.isRunning(t.id));
      if (busy) throw new Error(`task ${busy.id} is running in this workspace; wait for it or cancel it before changing trust`);
      this.runtime.setWorkspaceTrust(root, { trusted: p.trusted, lightMode: p.lightMode });
      this.terminals.get(root)?.destroy();
      this.terminals.delete(root);
      this.devServers.stop(root);
      return this.workbenchStatus(root);
    }));
    peer.handle(Methods.eventsReplay, guard<{ ws: string; afterSeq?: number; limit?: number }>((p) => (this.bus.flush(), this.bus.replay(p.ws, p.afterSeq ?? 0, p.limit))));
    peer.handle(Methods.indexUpdate, guard<{ workspacePath: string }>((p) => {
      const idx = this.index(p.workspacePath);
      return { ...idx.update(), ...idx.counts(), generation: idx.generation() };
    }));
    peer.handle(Methods.indexSearch, guard<{ workspacePath: string; query: string; limit?: number }>(async (p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      const semantic = this.embedder ? await idx.queryEmbedding(this.embedder, p.query, this.ledger).catch(() => undefined) : undefined;
      return idx.search(p.query, { limit: p.limit, rerank: 'auto', graph: true, expand: true, tokenBudget: 4000, semantic });
    }));
    peer.handle(Methods.contextExplain, guard<{ workspacePath: string; touchedPaths?: string[] }>((p) => explainInstructions(realpathSync(resolve(p.workspacePath)), { helixHome: this.home, touchedPaths: p.touchedPaths })));
    peer.handle(Methods.indexStructural, guard<{ workspacePath: string; pattern: string; lang?: Lang; path?: string; limit?: number }>((p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      return idx.structural(p.pattern, { lang: p.lang, pathPrefix: p.path, limit: p.limit });
    }));
    peer.handle(Methods.indexGraph, guard<{ workspacePath: string; op: GraphOp; target: string; depth?: number }>((p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      return idx.graphQuery({ op: p.op, target: p.target, depth: p.depth });
    }));
    peer.handle(Methods.indexSymbols, guard<{ workspacePath: string; name: string }>((p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      return idx.findSymbol(p.name);
    }));
    peer.handle(Methods.indexImpact, guard<{ workspacePath: string; target: string; depth?: number }>((p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      return idx.impact(p.target, { depth: p.depth });
    }));
    peer.handle(Methods.checkpointList, guard<{ task: string }>((p) => this.runtime.checkpoints(p.task)));
    peer.handle(Methods.checkpointRestore, guard<{ task: string; checkpoint?: string }>((p) => this.runtime.restore(p.task, p.checkpoint)));
    peer.handle(Methods.artifactReverify, guard<{ id: string }>((p) => {
      if (typeof p.id !== 'string' || !p.id) throw new Error('id is required');
      return this.runtime.reverifyArtifact(p.id);
    }));
    peer.handle(Methods.artifactList, guard<{ task: string; kind?: string }>((p) => this.runtime.artifacts(p.task, p.kind)));
    peer.handle(Methods.gatesInfer, guard<{ workspacePath: string }>((p) => this.runtime.gatesInfer(p.workspacePath)));
    peer.handle(Methods.gatesConfirm, guard<{ workspacePath: string; gates?: unknown }>((p) => this.runtime.gatesConfirm(p.workspacePath, p.gates === undefined ? undefined : { gates: p.gates })));
    peer.handle(Methods.gateWaive, guard<{ task: string; reason: string }>((p) => this.runtime.gateWaive(p.task, p.reason)));
    peer.handle(Methods.planGet, guard<{ task: string }>((p) => this.runtime.planGet(p.task)));
    peer.handle(Methods.planUpdate, guard<{ task: string; planId?: string; edit: PlanEdit }>((p) => this.runtime.planUpdate(p.task, p.edit ?? {}, p.planId)));
    peer.handle(Methods.planApprove, guard<{ task: string; planId?: string; policyProfile?: 'headless' | 'interactive'; preapprove?: string[] }>((p) => this.runtime.planApprove(p.task, p)));
    peer.handle(Methods.diagnosticsParse, guard<{ command: string; output: string }>((p) => parseDiagnostics(p.command, p.output)));
    peer.handle(Methods.checkpointDiff, guard<{ task: string; checkpoint?: string }>((p) => this.runtime.diff(p.task, p.checkpoint)));
    peer.handle(Methods.changesetHunks, guard<{ task: string }>((p) => this.runtime.changesetHunks(p.task)));
    peer.handle(Methods.changesetDecide, guard<{ task: string; hunk?: string; decision: 'accept' | 'reject' }>((p) => this.runtime.changesetDecide(p.task, p)));
    peer.handle(Methods.approvalList, guard<{ task?: string }>((p) => this.runtime.approvalList(p.task)));
    peer.handle(Methods.workspaceList, guard(() => this.runtime.workspaces()));
    peer.handle(Methods.workspaceOpen, guard<{ workspacePath: string }>((p) => {
      if (typeof p.workspacePath !== 'string' || !p.workspacePath) throw new Error('workspacePath is required');
      const root = realpathSync(resolve(p.workspacePath));
      if (!statSync(root).isDirectory()) throw new Error('workspacePath must be a directory');
      return this.runtime.workspaceFor(root);
    }));
    peer.handle(Methods.problemsList, guard<{ workspacePath: string }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      this.bus.flush();
      return listProblems(this.db, this.runtime.workspaceFor(root).id);
    }));
    peer.handle(Methods.taskMonitor, guard<{ limit?: number }>((p) => this.runtime.monitor(Math.min(Math.max(Number(p?.limit) || 50, 1), 200))));
    peer.handle(Methods.taskSteps, guard<{ task: string }>((p) => {
      if (typeof p.task !== 'string' || !p.task) throw new Error('task is required');
      return this.runtime.steps(p.task);
    }));
    peer.handle(Methods.modelsRoles, guard<{ workspacePath?: string; task?: string; provider?: string; model?: string; roles?: TaskCreateParams['roles']; policyProfile?: string }>((p) => {
      if (p.task) return this.runtime.artifacts(p.task, 'roles').at(-1)?.data ?? null;
      return this.runtime.resolveTaskRoles(this.runtime.workspaceFor(p.workspacePath ?? process.cwd()).path, p as never);
    }));
    peer.handle(Methods.taskBundle, guard<{ task: string }>((p) => {
      if (typeof p.task !== 'string' || !p.task) throw new Error('task is required');
      return exportBundle(this.db, p.task);
    }));
    peer.handle(Methods.taskReplay, guard<{ task?: string; bundle?: SessionBundle; workspacePath?: string }>((p) => {
      const bundle = p.bundle ?? (typeof p.task === 'string' && p.task ? exportBundle(this.db, p.task) : undefined);
      if (!bundle) throw new Error('task or bundle is required');
      return this.runtime.replay(bundle, p.workspacePath ? this.knownWorkspace(p.workspacePath) : undefined);
    }));
    peer.handle(Methods.modelsUsage, guard<{ task: string }>((p) => {
      if (typeof p.task !== 'string' || !p.task) throw new Error('task is required');
      this.bus.flush();
      const usage = this.db.all<Record<string, unknown>>(
        `SELECT role, provider, model, COUNT(*) AS calls, SUM(CASE WHEN status = 'ok' THEN 0 ELSE 1 END) AS failed,
                SUM(input_tokens) AS inputTokens, SUM(cached_input_tokens) AS cachedInputTokens, SUM(output_tokens) AS outputTokens,
                SUM(COALESCE(cost_usd, 0)) AS costUsd, MIN(at) AS firstAt, MAX(at) AS lastAt
         FROM ledger_entries WHERE task = ? GROUP BY role, provider, model ORDER BY MIN(at)`, p.task);
      const fallbacks = this.db.all<{ at: string; data_json: string }>(`SELECT at, data_json FROM events WHERE task = ? AND topic = 'model.fallback' ORDER BY seq`, p.task)
        .map((e) => ({ at: e.at, ...(JSON.parse(e.data_json) as Record<string, unknown>) }));
      return { bindings: this.runtime.artifacts(p.task, 'roles').at(-1)?.data ?? null, usage, fallbacks };
    }));
    peer.handle(Methods.mcpList, guard(async () => { await this.mcpReady; return this.mcp.list(); }));
    peer.handle(Methods.mcpAdd, guard<{ name: string } & McpServerConfig>(async (p) => {
      await this.mcpReady;
      const { name, command, args, env, cwd, url, headers, trust, allowTools, denyTools, timeoutMs } = p;
      return this.mcp.addServer(name, { command, args, env, cwd, url, headers, trust, allowTools, denyTools, timeoutMs });
    }));
    peer.handle(Methods.mcpRemove, guard<{ name: string }>(async (p) => { await this.mcpReady; return this.mcp.removeServer(p.name); }));
    peer.handle(Methods.mcpTrust, guard<{ name: string; trust: 'trusted' | 'untrusted' }>(async (p) => { await this.mcpReady; return this.mcp.setTrust(p.name, p.trust); }));
    peer.handle(Methods.auditVerify, guard(() => this.bus.verifyAudit()));
    peer.handle(Methods.auditExport, guard<{ category?: string; since?: string }>((p) => ({ jsonl: this.bus.exportAudit(p) })));
    peer.handle(Methods.traceGet, guard<{ task: string }>((p) => {
      if (typeof p.task !== 'string' || !p.task) throw new Error('task is required');
      this.bus.flush();
      return { spans: this.tracer.spansForTask(p.task) };
    }));
    peer.handle(Methods.fsTree, guard<{ workspacePath: string }>((p) => listWorkspaceFiles(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.fsRead, guard<{ workspacePath: string; path: string }>((p) => readWorkspaceFile(this.knownWorkspace(p.workspacePath), p.path)));
    peer.handle(Methods.fsWrite, guard<{ workspacePath: string; path: string; content: string; baseHash: string | null }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      const ws = this.runtime.workspaceFor(root);
      const busy = this.db.all<{ id: string }>('SELECT id FROM tasks WHERE ws = ?', ws.id).find((t) => this.runtime.isRunning(t.id));
      if (busy) throw new Error(`task ${busy.id} is running in this workspace; wait for it or cancel it before editing`);
      const r = writeWorkspaceFile(root, p.path, p.content, p.baseHash ?? null);
      this.bus.publish({ topic: 'workspace.file_written', ws: ws.id, data: { path: r.path, size: r.size, hash: r.hash, created: r.created, by: 'user' }, persist: 'audit' });
      this.logger.info('fs.write', { path: r.path, size: r.size });
      return r;
    }));
    const runs = new Map<string, AbortController>();
    peer.onClose(() => runs.forEach((c) => c.abort()));
    peer.handle(Methods.terminalRun, guard<{ workspacePath: string; command: string; cwd?: string; timeoutMs?: number; runId?: string }>(async (p) => {
      if (typeof p.command !== 'string' || !p.command.trim()) throw new Error('command is required');
      const sbx = this.terminalSandbox(this.knownWorkspace(p.workspacePath));
      const runId = typeof p.runId === 'string' && p.runId ? p.runId.slice(0, 64) : prefixedId('run');
      const ctrl = new AbortController();
      runs.set(runId, ctrl);
      this.logger.info('terminal.run', { runId, cwd: p.cwd ?? '.', command: p.command.slice(0, 200) });
      const startedAt = new Date().toISOString();
      try {
        const r = await sbx.exec(p.command, {
          cwd: p.cwd, timeoutMs: Math.min(Math.max(Number(p.timeoutMs) || 120_000, 1000), 600_000), maxOutputBytes: 1024 * 1024, signal: ctrl.signal,
          onOutput: (stream, text) => peer.notify(Notifications.terminalOutput, { runId, stream, text }),
        });
        const ws = this.runtime.workspaceFor(sbx.root);
        const diagnostics = recordTerminalProblems(this.db, ws.id, p.command, `${r.stdout}\n${r.stderr}`);
        this.termHistory.record({
          ws: ws.id, terminal: runId, kind: 'user', label: 'run', command: p.command, exitCode: r.exitCode, cwd: p.cwd ?? '.',
          startedAt, endedAt: new Date().toISOString(), output: `${r.stdout}\n${r.stderr}`.slice(-4096),
        });
        this.bus.publish({ topic: 'workspace.problems_updated', ws: ws.id, data: { diagnostics }, persist: 'log' });
        return { runId, exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut, truncated: r.truncated, durationMs: r.durationMs, killed: ctrl.signal.aborted, sandbox: sbx.info() };
      } finally { runs.delete(runId); }
    }));
    peer.handle(Methods.terminalKill, guard<{ runId: string }>((p) => {
      const c = runs.get(p.runId);
      c?.abort();
      return { killed: !!c };
    }));

    peer.handle(Methods.vaultStatus, guard(() => this.vault.status()));
    peer.handle(Methods.vaultSetKey, guard<{ provider: string; key: string }>(async (p) => {
      const key = typeof p.key === 'string' ? p.key.trim() : '';
      const validation = key ? await this.gateway.validateKey(p.provider, key) : 'unverified';
      this.vault.setProviderKey(p.provider, p.key);
      this.bus.publish({ topic: 'vault.key_set', ws: 'engine', data: { provider: p.provider, store: this.vault.keychain.kind, validation }, persist: 'audit' });
      return { ok: true, provider: p.provider, source: this.vault.keySource(p.provider) };
    }));
    peer.handle(Methods.vaultDeleteKey, guard<{ provider: string }>((p) => {
      this.vault.deleteProviderKey(p.provider);
      this.bus.publish({ topic: 'vault.key_deleted', ws: 'engine', data: { provider: p.provider, store: this.vault.keychain.kind }, persist: 'audit' });
      return { ok: true, provider: p.provider, source: this.vault.keySource(p.provider) };
    }));
    peer.handle(Methods.egressAllow, guard<{ workspacePath?: string; host: string; tool?: string }>((p) => {
      const host = normalizeHost(p.host);
      const tool = typeof p.tool === 'string' ? p.tool : undefined;
      if (!p.workspacePath) {
        if (!tool) throw new Error('workspacePath is required unless tool names an MCP server (mcp:<server>)');
        return this.net.allow('engine', host, { tool });
      }
      return this.net.allow(this.runtime.workspaceFor(this.knownWorkspace(String(p.workspacePath))).id, host, { tool });
    }));
    peer.handle(Methods.secretsBind, guard<{ workspacePath: string; name: string; injectHosts: string[]; value?: string }>((p) => {
      const root = this.knownWorkspace(p.workspacePath);
      const value = p.value ?? this.secretSource[p.name];
      if (!value) throw new Error(`no value for ${p.name}: pass value or set it in the Engine environment`);
      globalRedactor.register(value);
      const b = this.egress.bind(root, { name: p.name, value, injectHosts: Array.isArray(p.injectHosts) ? p.injectHosts : [] });
      const ws = this.runtime.workspaceFor(root);
      this.bus.publish({ topic: 'secret.bound', ws: ws.id, data: { name: b.name, injectHosts: b.injectHosts }, persist: 'audit' });
      return { name: b.name, injectHosts: b.injectHosts, sentinel: b.sentinel };
    }));
    peer.handle(Methods.secretsList, guard<{ workspacePath: string }>((p) => this.egress.bindingsFor(this.knownWorkspace(p.workspacePath)).map((b) => ({ name: b.name, injectHosts: b.injectHosts }))));
    peer.handle(Methods.egressList, guard<{ workspacePath: string }>((p) => {
      const ws = this.runtime.workspaceFor(this.knownWorkspace(p.workspacePath));
      const rows = this.net.list(ws.id);
      return { defaults: DEFAULT_EGRESS_ALLOWLIST, workspace: rows.filter((r) => !r.tool), tools: [...rows.filter((r) => r.tool), ...this.net.list('engine')] };
    }));

    peer.handle(Methods.previewRoutes, guard<{ workspacePath: string }>((p) => {
      const idx = this.index(p.workspacePath);
      idx.update();
      const seen = new Set<string>();
      const routes = idx.domain().routes.filter((r) => r.method === 'GET' || r.method === 'ALL' || r.framework === 'next-page').filter((r) => !seen.has(r.path) && seen.add(r.path));
      return { routes: routes.map((r) => ({ path: r.path, method: r.method, framework: r.framework, file: r.file, line: r.line })) };
    }));
    peer.handle(Methods.previewStart, guard<{ workspacePath: string }>((p) => this.devServers.start(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.previewStop, guard<{ workspacePath: string }>((p) => ({ stopped: this.devServers.stop(this.knownWorkspace(p.workspacePath)) })));
    const previewUrl = (root: string) => {
      const info = this.devServers.get(root);
      if (!info) throw new Error('no dev server running for this workspace (start it first)');
      return info.url;
    };
    const locateAt = async (workspacePath: string, x: number, y: number) => {
      const root = this.knownWorkspace(workspacePath);
      const card = await this.browser.locate(previewUrl(root), x, y);
      if (!card) throw new Error(`no element at ${x},${y}`);
      const idx = this.index(root);
      const source = mapElementToSource(card, idx);
      return { root, card, source, context: elementContext(card, source, idx) };
    };
    peer.handle(Methods.previewInspect, guard<{ workspacePath: string }>(async (p) => {
      const shot = await this.browser.screenshot(previewUrl(this.knownWorkspace(p.workspacePath)));
      return { image: readFileSync(shot.path).toString('base64'), width: 1280, height: 800, url: shot.url, title: shot.title };
    }));
    peer.handle(Methods.previewLocate, guard<{ workspacePath: string; x: number; y: number }>(async (p) => {
      const { card, source, context } = await locateAt(p.workspacePath, p.x, p.y);
      return { card, source, context };
    }));
    peer.handle(Methods.previewInstruct, guard<{ workspacePath: string; x: number; y: number; instruction: string; path?: string; start?: boolean } & Omit<TaskCreateParams, 'workspacePath' | 'goal'>>(async (p) => {
      const instruction = String(p.instruction ?? '').trim();
      if (!instruction) throw new Error('instruction is required');
      const { root, card, source, context } = await locateAt(p.workspacePath, p.x, p.y);
      let confirmed = source;
      if (p.path) {
        const at = parseLoc(root, `${p.path}:${source && source.path === p.path ? source.line : 1}`);
        if (!at) throw new Error(`not a workspace file: ${p.path}`);
        confirmed = { path: at.path, line: at.line, strategy: source?.strategy ?? 'text', confidence: 1, needsConfirm: false, chain: source?.chain ?? [] };
      }
      const ctx = confirmed !== source ? elementContext(card, confirmed, this.index(root)) : context;
      const { x: _x, y: _y, instruction: _i, path: _p, ...rest } = p;
      const task = this.runtime.create({ ...rest, workspacePath: root, goal: `${instruction}\n\n${ctx}`, title: rest.title ?? instruction.slice(0, 80), start: p.start ?? true });
      return { task, card, source: confirmed };
    }));
    peer.handle(Methods.gitStatus, guard<{ workspacePath: string }>((p) => gitStatus(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitDiff, guard<{ workspacePath: string }>((p) => gitDiff(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitStageAll, guard<{ workspacePath: string }>((p) => gitStageAll(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitCommit, guard<{ workspacePath: string; message: string; approve?: boolean }>((p) => this.runtime.commit(this.knownWorkspace(p.workspacePath), p.message, { approve: p.approve === true })));
    peer.handle(Methods.gitRun, guard<{ workspacePath: string; args: string[]; approve?: boolean }>((p) => runUserGit(this.knownWorkspace(p.workspacePath), p.args, { approve: p.approve === true })));
    type Ws = { workspacePath: string };
    type ModelPick = { provider?: string; model?: string };
    peer.handle(Methods.gitHunks, guard<Ws & { path: string; staged?: boolean }>((p) => gitHunks(this.knownWorkspace(p.workspacePath), p.path, { staged: p.staged })));
    peer.handle(Methods.gitStageHunk, guard<Ws & { path: string; index: number; unstage?: boolean }>((p) => gitStageHunk(this.knownWorkspace(p.workspacePath), p.path, p.index, { unstage: p.unstage })));
    peer.handle(Methods.gitCommitMessage, guard<Ws & ModelPick & { task?: string }>(async (p) => {
      const root = this.knownWorkspace(p.workspacePath);
      const { text, ref } = await this.tierS(root, commitMessagePrompt(root, p.task), p, 400);
      return { message: cleanCommitMessage(text), model: ref };
    }));
    peer.handle(Methods.gitBranches, guard<Ws>((p) => gitBranches(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitBranchCreate, guard<Ws & { name: string; from?: string; switch?: boolean }>((p) => gitBranchCreate(this.knownWorkspace(p.workspacePath), p.name, { from: p.from, switch: p.switch })));
    peer.handle(Methods.gitSwitch, guard<Ws & { name: string }>((p) => gitSwitch(this.knownWorkspace(p.workspacePath), p.name)));
    peer.handle(Methods.gitStash, guard<Ws & { message?: string; includeUntracked?: boolean }>((p) => gitStash(this.knownWorkspace(p.workspacePath), p)));
    peer.handle(Methods.gitStashList, guard<Ws>((p) => gitStashList(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitStashPop, guard<Ws & { index?: number }>((p) => gitStashPop(this.knownWorkspace(p.workspacePath), p.index ?? 0)));
    peer.handle(Methods.gitRebase, guard<Ws & { onto: string }>((p) => gitRebaseStart(this.knownWorkspace(p.workspacePath), p.onto)));
    peer.handle(Methods.gitRebaseState, guard<Ws>((p) => gitRebaseState(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitRebaseSuggest, guard<Ws & ModelPick & { path: string }>(async (p) => {
      const root = this.knownWorkspace(p.workspacePath);
      const conflict = gitRebaseState(root).conflicts.find((c) => c.path === p.path);
      if (!conflict) throw new Error(`no unresolved conflict for ${p.path}`);
      const { text, ref } = await this.tierS(root, conflictPrompt(conflict), p, 8192);
      return { path: conflict.path, content: stripFences(text), model: ref };
    }));
    peer.handle(Methods.gitRebaseResolve, guard<Ws & { path: string; content: string }>((p) => gitRebaseResolve(this.knownWorkspace(p.workspacePath), p.path, p.content)));
    peer.handle(Methods.gitRebaseContinue, guard<Ws>((p) => gitRebaseContinue(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitRebaseAbort, guard<Ws>((p) => gitRebaseAbort(this.knownWorkspace(p.workspacePath))));
    peer.handle(Methods.gitCreatePr, guard<Ws & CreatePrInput>(async (p) => {
      const root = this.knownWorkspace(p.workspacePath);
      const { workspacePath: _w, ...input } = p;
      const pr = await gitCreatePr(root, input, this.secretSource);
      this.bus.publish({ topic: 'git.pr_created', ws: this.runtime.workspaceFor(root).id, persist: 'audit', data: { repo: pr.repo, number: pr.number, url: pr.url, head: pr.head, base: pr.base } });
      return pr;
    }));

    const ptys = new Map<string, Terminal>();
    peer.onClose(() => { ptys.forEach((p) => p.kill()); ptys.clear(); });
    peer.handle(Methods.ptyOpen, guard<{ workspacePath: string; cols?: number; rows?: number; cwd?: string }>((p) => {
      if (ptys.size >= 4) throw new Error('too many open terminals (max 4 per connection)');
      const sbx = this.terminalSandbox(this.knownWorkspace(p.workspacePath));
      const ws = this.runtime.workspaceFor(sbx.root);
      const ptyId = prefixedId('pty');
      const handle = openTerminal(sbx, this.termHistory, {
        ws: ws.id, kind: 'user', label: `user ${ptys.size + 1}`, cols: p.cols, rows: p.rows, cwd: p.cwd,
        onExit: (exitCode) => { ptys.delete(ptyId); peer.notify(Notifications.ptyExit, { ptyId, exitCode }); this.logger.info('pty.exit', { ptyId, exitCode }); },
      });
      handle.watch((data) => peer.notify(Notifications.ptyOutput, { ptyId, data }));
      ptys.set(ptyId, handle);
      this.logger.info('pty.open', { ptyId, workspace: p.workspacePath });
      return { ptyId, sandbox: sbx.info() };
    }));
    peer.handle(Methods.ptyWrite, guard<{ ptyId: string; data: string }>((p) => {
      const h = ptys.get(p.ptyId);
      if (!h) throw new Error(`no such terminal: ${p.ptyId}`);
      if (typeof p.data !== 'string' || p.data.length > 64 * 1024) throw new Error('data must be a string up to 64 KiB');
      h.write(p.data, 'user');
      return { ok: true };
    }));
    peer.handle(Methods.terminalHistory, guard<{ workspacePath: string; query?: string; kind?: 'agent' | 'user'; failed?: boolean; limit?: number }>((p) => {
      const ws = this.runtime.workspaceFor(this.knownWorkspace(p.workspacePath));
      const limit = Math.min(Math.max(Math.floor(Number(p.limit) || 50), 1), 500);
      return { commands: this.termHistory.search(ws.id, String(p.query ?? ''), { kind: p.kind === 'agent' || p.kind === 'user' ? p.kind : undefined, failed: !!p.failed, limit }) };
    }));
    peer.handle(Methods.ptyKill, guard<{ ptyId: string }>((p) => {
      const h = ptys.get(p.ptyId);
      h?.kill();
      return { killed: !!h };
    }));
  }

  /** Workbench file/terminal access is limited to workspaces the Engine already knows (created via a task or index call). */
  /** One-shot Tier-S call (§20.2 commit drafts, merger agent): explicit model, else the provider's first Tier-S model, else its default. */
  private async tierS(root: string, prompt: string, pick: { provider?: string; model?: string }, maxOutputTokens: number): Promise<{ text: string; ref: string }> {
    const provider = pick.provider ?? this.gateway.defaultProvider();
    const adapter = this.gateway.adapter(provider);
    const model = pick.model ?? adapter.bundledModels().find((m) => tierOf(m.id) === 'S' && m.status !== 'deprecated')?.id ?? adapter.defaultModel;
    const res = await this.gateway.call({
      provider, model, role: 'summarizer', ws: this.runtime.workspaceFor(root).id, routerReason: 'scm: Tier-S',
      request: { messages: [{ role: 'user', parts: [{ type: 'text', text: prompt }] }], toolChoice: 'none', maxOutputTokens },
    });
    const text = res.message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
    if (!text) throw new Error(`${provider}/${model} returned no text`);
    return { text, ref: `${provider}/${model}` };
  }

  private knownWorkspace(path: string): string {
    if (typeof path !== 'string' || !path) throw new Error('workspacePath is required');
    let real: string;
    try { real = realpathSync(resolve(path)); } catch { throw new Error(`no such workspace: ${path}`); }
    const ws = this.runtime.workspaces().find((w) => { try { return realpathSync(w.path) === real; } catch { return false; } });
    if (!ws) throw new Error(`unknown workspace '${path}': create a task in it first`);
    return real;
  }

  /** One contained sandbox per workspace for terminal commands (F-TRM-1 v0, non-PTY). Same isolation as agent shell. */
  private terminalSandbox(root: string): LocalSandbox {
    let s = this.terminals.get(root);
    if (!s) {
      s = this.runtime.sandboxFor(root, 'term', { purpose: 'terminal' });
      this.terminals.set(root, s);
    }
    return s;
  }

  /**
   * Isolation the workbench shows permanently (SEC-1): `full`, `light` (trusted repo in `local-os`), `partial` (WSL), or
   * `none` (agent processes are refused). Engine-wide when no workspace is given.
   */
  workbenchStatus(workspacePath?: string) {
    let root: string | null = null;
    if (workspacePath) {
      try { root = realpathSync(resolve(workspacePath)); } catch { throw new Error(`no such workspace: ${workspacePath}`); }
    }
    const s = root ? this.runtime.sandboxStatusFor(root) : { ...sandboxStatus(), trust: null };
    return {
      isolation: s.isolation, backend: s.backend, reason: s.reason, available: availableBackends(),
      workspace: root ? { path: root, trusted: !!s.trust?.trusted, lightMode: !!s.trust?.lightMode, trustedAt: s.trust?.at ?? null } : null,
    };
  }

  /** Index for a workspace path (registers the workspace on first use). */
  index(workspacePath: string): WorkspaceIndex {
    const ws = this.runtime.workspaceFor(workspacePath);
    return new WorkspaceIndex(this.db, ws.id, ws.path);
  }

  serveStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): RpcPeer {
    const peer = new RpcPeer(streamTransport(input, output));
    this.attach(peer);
    return peer;
  }

  /** Loopback WebSocket server (§22.2) with a per-start bearer token written to `$HELIX_HOME/engine.json` (0600). */
  async serveWebSocket(port = 0): Promise<{ port: number; token: string }> {
    return this.serve({ port });
  }

  /**
   * HTTP + WebSocket server on one port (§22.2, F-UI-1). `ui` serves the no-build workbench from
   * `packages/engine/ui/`. The token travels in the URL fragment (`/#token=…`), which browsers never send to
   * the server, so serving the page does not leak it. Host and Origin headers must be loopback (or listed in
   * `allowedHosts`) to defeat DNS rebinding. `noAuth` exists only for remote dev previews and is loud about it.
   */
  async serve(opts: { port?: number; host?: string; ui?: boolean; noAuth?: boolean; allowedHosts?: string[]; desktopUiDir?: string } = {}): Promise<{ port: number; token: string; url: string }> {
    const token = randomToken();
    const host = opts.host ?? '127.0.0.1';
    const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', ...(opts.allowedHosts ?? [])]);
    const anyHost = opts.allowedHosts?.includes('*') ?? false;
    const hostOk = (h: string | undefined) => {
      if (!h) return false;
      if (anyHost) return true;
      const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
      return allowed.has(name);
    };
    const originOk = (o: string | undefined, h: string | undefined) => {
      if (!o) return true;
      try { return new URL(o).host === h || hostOk(new URL(o).host); } catch { return false; }
    };
    this.http = createServer((req, res) => {
      if (!hostOk(req.headers.host)) { res.writeHead(403).end('forbidden host'); return; }
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, engineId: this.id })); return; }
      if (path === '/config.json') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ engineVersion: ENGINE_VERSION, auth: opts.noAuth ? 'none' : 'token' }));
        return;
      }
      if (!opts.ui) { res.writeHead(404).end('not found'); return; }
      if (path === '/' && opts.desktopUiDir) { res.writeHead(302, { location: '/desktop/index.html', 'cache-control': 'no-store' }).end(); return; }
      const file = path.startsWith('/desktop/') && opts.desktopUiDir ? desktopAsset(opts.desktopUiDir, path) : UI_FILES[path === '/' ? '/index.html' : path];
      if (!file) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, {
        'content-type': file.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': path.startsWith('/desktop/')
          ? "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'; font-src 'self' data:; img-src 'self' data:; frame-src http://127.0.0.1:* http://localhost:*; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'none'"
          : "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-src http://127.0.0.1:* http://localhost:*; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'none'",
      }).end(readFileSync(file.name));
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    this.http.on('upgrade', (req, socket, head) => {
      if (!hostOk(req.headers.host) || !originOk(req.headers.origin, req.headers.host)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.attach(new RpcPeer(wsTransport(ws)), opts.noAuth ? {} : { token }));
    });
    await new Promise<void>((r) => this.http!.listen(opts.port ?? 0, host, () => r()));
    const actual = (this.http.address() as { port: number }).port;
    writeFileSync(join(this.home, 'engine.json'), JSON.stringify({ engineId: this.id, pid: process.pid, port: actual, token }), { mode: 0o600 });
    const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    return { port: actual, token, url: `http://${shown}:${actual}/${opts.desktopUiDir ? 'desktop/index.html' : ''}${opts.noAuth ? '' : `#token=${token}`}` };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.stopReaper?.();
    await this.runtime.shutdown();
    await this.mcpReady.catch(() => []);
    await this.workspaceMcp.close();
    await this.mcp.close();
    for (const s of this.terminals.values()) s.destroy();
    this.terminals.clear();
    await this.devServers.closeAll();
    await this.browser.close();
    this.net.close();
    this.egress.close();
    for (const c of this.wss?.clients ?? []) c.terminate();
    this.wss?.close();
    this.http?.closeAllConnections();
    this.http?.close();
    rmSync(join(this.home, 'engine.json'), { force: true });
    this.db.run('UPDATE engine_instances SET stopped_at = ? WHERE id = ?', new Date().toISOString(), this.id);
    this.bus.close();
    this.db.close();
  }
}

export function wsTransport(socket: WebSocket): Transport {
  return {
    send: (m) => socket.send(m),
    onMessage: (h) => socket.on('message', (d) => h(d.toString())),
    onClose: (h) => socket.on('close', (_code, reason) => h(reason.toString())),
    close: () => socket.close(),
  };
}
