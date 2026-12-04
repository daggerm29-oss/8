export * from './jsonrpc.ts';
export * from './models.ts';
export * from './sse.ts';
export * from './capabilities.ts';
export * from './retry.ts';
export * from './workbench.ts';
export * from './activity.ts';
export * from './ledger.ts';

export const PROTOCOL_VERSION = '0.1.0';

/** Event envelope (architecture.md §23.1). */
export interface HelixEvent<T = unknown> {
  id: string;
  topic: string;
  ws: string;
  task?: string;
  agent?: string;
  step?: string;
  at: string;
  seq: number;
  causation?: string;
  data: T;
  persist: 'none' | 'log' | 'audit';
}

export type TaskStatus =
  | 'planning'
  | 'awaiting_approval'
  | 'running'
  | 'verifying'
  | 'blocked'
  | 'pausing'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface TaskSummary {
  id: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  goal: string;
  status: TaskStatus;
  provider: string;
  model: string;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
  result?: string | null;
  error?: string | null;
}

export interface InitializeParams {
  clientName: string;
  clientVersion: string;
  protocolVersion: string;
  token?: string;
  topics?: string[];
}
export interface InitializeResult {
  engineVersion: string;
  protocolVersion: string;
  engineId: string;
  /** `sandboxProviders`: usable backends (`local-os` only applies to trusted-repo opt-in). `defaultSandbox`: null = agent processes are refused (fail closed). */
  capabilities: { sandboxProviders: string[]; defaultSandbox: string | null; providers: string[]; topics: string[] };
}

export interface TaskCreateParams {
  workspacePath: string;
  goal: string;
  title?: string;
  provider?: string;
  model?: string;
  verifyCommand?: string;
  maxSteps?: number;
  budgetUsd?: number;
  /** Approval policy profile. 'headless' resolves ask→deny unless preapproved (§5.7). */
  policyProfile?: 'headless' | 'interactive' | 'plan';
  preapprove?: string[];
  start?: boolean;
  /** Task-level role overrides (F-MDL-4): role → `provider/model` or `{ primary, fallbacks }`. */
  roles?: Record<string, string | { primary: string | { provider: string; model: string }; fallbacks?: Array<string | { provider: string; model: string }> }>;
}

export interface LedgerTotals {
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  providerReportedCalls: number;
  estimatedCalls: number;
}

/** Method names (§22.1). Implemented subset for M0. */
export const Methods = {
  initialize: 'initialize',
  shutdown: 'shutdown',
  ping: 'ping',
  taskCreate: 'task.create',
  taskStart: 'task.start',
  taskResume: 'task.resume',
  taskPause: 'task.pause',
  taskActivity: 'task.activity',
  taskRollback: 'task.rollback',
  taskFork: 'task.fork',
  taskSetModel: 'task.setModel',
  taskCancel: 'task.cancel',
  taskBudgetStop: 'task.budgetStop',
  taskGet: 'task.get',
  taskList: 'task.list',
  taskWait: 'task.wait',
  taskTranscript: 'task.transcript',
  approvalRespond: 'agent.approve',
  approvalBatch: 'agent.approve.batch',
  ledgerQuery: 'ledger.query',
  ledgerDashboard: 'ledger.dashboard',
  ledgerExport: 'ledger.export',
  budgetsSet: 'ledger.budgets.set',
  /* R0.4 (FR-31): ledger vs provider-reported usage + attribution completeness */
  ledgerReconcile: 'ledger.reconcile',
  modelsList: 'models.list',
  providersList: 'models.providers.list',
  sandboxCheck: 'sandbox.check',
  /* SEC-1 trusted-repo light mode + permanent isolation indicator (R0.2) */
  workspaceTrust: 'workspace.trust',
  workbenchStatus: 'workbench.status',
  workbenchSettingsGet: 'workbench.settings.get',
  workbenchSettingsSet: 'workbench.settings.set',
  workbenchSearch: 'workbench.search',
  eventsReplay: 'events.replay',
  /* M1 */
  indexUpdate: 'index.update',
  indexSearch: 'index.search',
  indexSymbols: 'index.symbols',
  indexImpact: 'index.impact',
  contextExplain: 'context.explain',
  indexStructural: 'index.structural',
  indexGraph: 'index.graph',
  checkpointList: 'checkpoint.list',
  checkpointRestore: 'checkpoint.restore',
  artifactList: 'artifact.list',
  gatesInfer: 'gates.infer',
  gatesConfirm: 'gates.confirm',
  gateWaive: 'gate.waive',
  planGet: 'plan.get',
  planUpdate: 'plan.update',
  planApprove: 'plan.approve',
  diagnosticsParse: 'diagnostics.parse',
  /* M1 — workbench (F-UI-1) */
  checkpointDiff: 'checkpoint.diff',
  /* M1 — atomic changesets (FR-13) */
  changesetHunks: 'changeset.hunks',
  changesetDecide: 'changeset.decide',
  approvalList: 'agent.approvals.list',
  workspaceList: 'workspace.list',
  workspaceOpen: 'workspace.open',
  problemsList: 'problems.list',
  /* M1 — activity monitor (F-UI-2) */
  taskMonitor: 'task.monitor',
  taskSteps: 'task.steps',
  /* M1 — MCP (F-MCP-1) */
  mcpList: 'mcp.list',
  /* R0.5 (§26.5): audited MCP server add, remove, and trust change */
  mcpAdd: 'mcp.add',
  mcpRemove: 'mcp.remove',
  mcpTrust: 'mcp.trust',
  /* R0.5 (F-OBS-3, SEC-9): audit chain verification and JSONL export */
  auditVerify: 'audit.verify',
  auditExport: 'audit.export',
  traceGet: 'trace.get',
  /* M1 — role-based models (F-MDL-4) */
  modelsRoles: 'models.roles',
  modelsUsage: 'models.usage',
  /* M1 — workbench files + terminal (F-UI-1, F-TRM-1) */
  fsTree: 'fs.tree',
  fsRead: 'fs.read',
  fsWrite: 'fs.write',
  terminalRun: 'terminal.run',
  terminalKill: 'terminal.kill',
  /* F-TRM-1 PTY: interactive shell in the workspace sandbox */
  ptyOpen: 'pty.open',
  ptyWrite: 'pty.write',
  ptyKill: 'pty.kill',
  /* F-TRM-1 history: commands + exit codes from PTYs and terminal.run, full-text searchable */
  terminalHistory: 'terminal.history',
  /* F-SBX-3 egress allowlist */
  egressAllow: 'egress.allow',
  egressList: 'egress.list',
  /* F-SBX-4 credential masking */
  secretsBind: 'secrets.bind',
  secretsList: 'secrets.list',
  /* F-AUTH-1 provider keys in the OS keychain */
  vaultStatus: 'vault.status',
  vaultSetKey: 'vault.setKey',
  vaultDeleteKey: 'vault.deleteKey',
  /* F-PRV-1 dev server */
  previewStart: 'preview.start',
  previewStop: 'preview.stop',
  /* F-PRV-2 URL bar route suggestions from the domain index (§11.7) */
  previewRoutes: 'preview.routes',
  /* §18.6 element→source + select-and-instruct */
  previewInspect: 'preview.inspect',
  previewLocate: 'preview.locate',
  previewInstruct: 'preview.instruct',
  /* F-UI-4 verification evidence */
  artifactReverify: 'artifact.reverify',
  /* F-OBS-2 session replay */
  taskBundle: 'task.bundle',
  taskReplay: 'task.replay',
  /* F-GIT-1 minimal Git panel */
  gitStatus: 'git.status',
  gitDiff: 'git.diff',
  gitStageAll: 'git.stageAll',
  gitCommit: 'git.commit',
  /* F-GIT-1 / FR-28 source control completion */
  gitHunks: 'git.hunks',
  gitStageHunk: 'git.stageHunk',
  gitCommitMessage: 'git.commitMessage',
  gitBranches: 'git.branches',
  gitBranchCreate: 'git.branchCreate',
  gitSwitch: 'git.switch',
  gitStash: 'git.stash',
  gitStashList: 'git.stashList',
  gitStashPop: 'git.stashPop',
  gitRebase: 'git.rebase',
  gitRebaseState: 'git.rebaseState',
  gitRebaseSuggest: 'git.rebaseSuggest',
  gitRebaseResolve: 'git.rebaseResolve',
  gitRebaseContinue: 'git.rebaseContinue',
  gitRebaseAbort: 'git.rebaseAbort',
  gitCreatePr: 'git.createPr',
  /* F-GIT-5 user-initiated git through the shared safeguards (`helix git`) */
  gitRun: 'git.run',
} as const;

export const Notifications = {
  event: 'event',
  /** Per-connection live output of `terminal.run` ({ runId, stream, text }); not persisted. */
  terminalOutput: 'terminal.output',
  /** Per-connection PTY output ({ ptyId, data }) and exit ({ ptyId, exitCode }); not persisted. */
  ptyOutput: 'pty.output',
  ptyExit: 'pty.exit',
} as const;
