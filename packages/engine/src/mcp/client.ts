import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_RO_PATHS, LocalSandbox, SandboxUnavailableError } from '../sandbox/sandbox.ts';
import { hostPathDenylist, isDeniedHostPath } from '../vault/vault.ts';
import type { EgressProxy } from '../sandbox/egress.ts';

const PACKAGE_MARKERS = ['package.json', 'pyproject.toml', 'setup.py', 'Cargo.toml', 'go.mod'];
const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Host directories holding the registered stdio server's own code (§14.3 registration `command|package`), exposed
 * read-only inside its sandbox so `node /abs/server.mjs` can load its entrypoint and sibling modules. Each
 * absolute command/arg that names an existing file maps to its nearest package root (else its directory).
 * A root that is `/`, the home or temp directory (or an ancestor of either), or that is or contains a denied
 * credential path, is refused: the server fails closed rather than seeing host home (SEC-1, ADR-016).
 */
export function serverPackageRoots(command: string, args: string[] = [], sandboxRoot?: string): string[] {
  const home = realpathSync(homedir());
  const tmp = realpathSync(tmpdir());
  const denied = hostPathDenylist();
  const roots = new Set<string>();
  for (const candidate of [command, ...args]) {
    if (!isAbsolute(candidate) || !existsSync(candidate)) continue;
    const file = realpathSync(candidate);
    if (!statSync(file).isFile()) continue;
    if (DEFAULT_RO_PATHS.some((p) => within(file, p)) || (sandboxRoot && within(file, realpathSync(sandboxRoot)))) continue;
    if (isDeniedHostPath(file)) throw new SandboxUnavailableError(`MCP server file '${candidate}' is on the host denylist`);
    let root = dirname(file);
    for (let dir = root; dir !== dirname(dir) && dir !== home && dir !== tmp; dir = dirname(dir)) {
      if (PACKAGE_MARKERS.some((m) => existsSync(join(dir, m)))) { root = dir; break; }
    }
    const unsafe = root === dirname(root) || within(home, root) || within(tmp, root)
      || isDeniedHostPath(root) || denied.some((d) => within(d, root));
    if (unsafe) throw new SandboxUnavailableError(`MCP server package '${root}' would expose host home, temp or credential paths; move the server into its own package directory`);
    roots.add(root);
  }
  return [...roots];
}

/**
 * Minimal MCP client over stdio (F-MCP-1, Arch §14.1): newline-delimited JSON-RPC 2.0, `initialize` →
 * `notifications/initialized`, paginated `tools/list`, `tools/call`. Streamable HTTP lands next (§14.2).
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MODERN_VERSION = '2026-07-28';

class McpRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`MCP error ${code}: ${message}`);
    this.code = code;
  }
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean; title?: string };
}

export interface McpCallResult {
  content: Array<{ type: string; text?: string; mimeType?: string; resource?: { uri?: string; text?: string } }>;
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpStdioOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  requestTimeoutMs?: number;
  /** stderr lines from the server (logged, never parsed as protocol). */
  onStderr?: (line: string) => void;
  /** Engine egress proxy; the server's HTTP(S) goes through it under its own per-tool allowlist (F-SBX-3). */
  egress?: EgressProxy;
  /** Per-tool allowlist identity, `mcp:<server>`. */
  tool?: string;
}

export class McpStdioClient {
  private proc?: ChildProcess;
  private sandbox?: LocalSandbox;
  private ownedRoot?: string;
  private stop?: () => void;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private exited = false;
  private modern = false;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;

  private readonly o: McpStdioOptions;

  constructor(o: McpStdioOptions) {
    this.o = o;
  }

  async connect(): Promise<void> {
    try { await this.connectContained(); }
    catch (error) { await this.close(); throw error; }
  }

  private async connectContained(): Promise<void> {
    if (this.sandbox) throw new Error('MCP client is already connected');
    const root = this.o.cwd ?? (this.ownedRoot = mkdtempSync(join(tmpdir(), 'helix-mcp-root-')));
    const roPaths = serverPackageRoots(this.o.command, this.o.args, root);
    this.sandbox = new LocalSandbox(`mcp-${randomUUID()}`, root, { roPaths, egress: this.o.egress, egressScope: { ws: 'engine', tool: this.o.tool } });
    if (this.sandbox.isolation !== 'full') throw new SandboxUnavailableError('MCP stdio requires full per-server filesystem and network isolation');
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const command = 'exec ' + [this.o.command, ...(this.o.args ?? [])].map(quote).join(' ');
    const session = await this.sandbox.openStdio(command, { env: this.o.env });
    const proc = session.process;
    this.proc = proc;
    this.stop = session.kill;
    proc.on('exit', (code, signal) => {
      this.exited = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`MCP server exited (${signal ?? code})`)); }
      this.pending.clear();
    });
    createInterface({ input: proc.stdout! }).on('line', (line) => this.onLine(line));
    createInterface({ input: proc.stderr! }).on('line', (line) => this.o.onStderr?.(line));
    this.modern = true;
    let discovery: { supportedVersions: string[]; capabilities?: Record<string, unknown>; serverInfo?: { name?: string; version?: string } } | undefined;
    try {
      discovery = await this.request('server/discover', {}, AbortSignal.timeout(Math.min(2000, this.o.requestTimeoutMs ?? 2000)));
    } catch (error) {
      if (this.exited || (error instanceof McpRpcError && error.code === -32022)) throw error;
      this.modern = false;
    }
    // Some legacy servers return a generic result for unknown methods rather than method-not-found.
    if (!Array.isArray(discovery?.supportedVersions)) this.modern = false;
    if (this.modern && discovery) {
      if (!discovery.supportedVersions.includes(MODERN_VERSION)) throw new Error('No mutually supported modern MCP version');
      this.serverInfo = discovery.serverInfo;
      this.capabilities = discovery.capabilities ?? {};
      return;
    }
    const init = await this.request<{ protocolVersion: string; capabilities?: Record<string, unknown>; serverInfo?: { name?: string; version?: string } }>('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'helix-engine', version: '0.1.0' },
    });
    this.serverInfo = init.serverInfo;
    this.capabilities = init.capabilities ?? {};
    this.notify('notifications/initialized');
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: { id?: number | string; method?: string; result?: unknown; error?: { code: number; message: string } };
    try { msg = JSON.parse(trimmed); } catch { this.o.onStderr?.(`[non-JSON stdout] ${trimmed.slice(0, 200)}`); return; }
    if (msg.method !== undefined) {
      // Server→client requests (sampling, roots, elicitation) are not supported yet: answer with method-not-found.
      if (!this.modern && msg.id !== undefined) this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `client does not support ${msg.method}` } });
      return;
    }
    const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    this.pending.delete(msg.id as number);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new McpRpcError(msg.error.code, msg.error.message));
    else p.resolve(msg.result);
  }

  private write(obj: unknown): void {
    if (this.exited || !this.proc?.stdin?.writable) throw new Error('MCP server is not running');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  private notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  request<T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = this.o.requestTimeoutMs ?? 60_000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' }); } catch { /* server gone */ }
        reject(new Error(`MCP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      signal?.addEventListener('abort', () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        try { this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' }); } catch { /* server gone */ }
        reject(new Error('aborted'));
      }, { once: true });
      const fields = (params ?? {}) as Record<string, unknown>;
      const wireParams = this.modern ? { ...fields, _meta: { ...(fields._meta as Record<string, unknown>),
        'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'helix-engine', version: '0.1.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      } } : params;
      try { this.write({ jsonrpc: '2.0', id, method, ...(wireParams === undefined ? {} : { params: wireParams }) }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e as Error); }
    });
  }

  async listTools(): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.request<{ tools: McpToolInfo[]; nextCursor?: string }>('tools/list', cursor ? { cursor } : {});
      tools.push(...(r.tools ?? []));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return tools;
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    return this.request<McpCallResult>('tools/call', { name, arguments: args }, signal);
  }

  get running(): boolean {
    return !!this.proc && !this.exited;
  }

  async close(): Promise<void> {
    this.exited = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('MCP client closed')); }
    this.pending.clear();
    this.proc?.stdin?.end();
    this.stop?.();
    try { await this.sandbox?.stopProcesses(); }
    finally {
      this.sandbox?.destroy();
      this.proc = undefined;
      this.sandbox = undefined;
      this.stop = undefined;
      if (this.ownedRoot) { rmSync(this.ownedRoot, { recursive: true, force: true }); this.ownedRoot = undefined; }
    }
  }
}
