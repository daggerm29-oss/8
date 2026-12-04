import { createServer, type Server, type Socket } from 'node:net';
import { detectDevServer, persistRecipe, type DevRecipe } from './detect.ts';
import { LocalSandbox } from '../sandbox/sandbox.ts';
import type { EgressProxy } from '../sandbox/egress.ts';
import { prefixedId } from '../util/ids.ts';

export { detectDevServer, detectFramework, persistRecipe, readRecipe, ENV_YAML, type DevRecipe } from './detect.ts';

/**
 * Distinct origin per forwarded port (§17.3): `p<port>-<wsid>.localhost:<hostPort>` isolates cookies and storage per
 * app and port (cookies ignore the port, so a shared `127.0.0.1` host would leak them between dev servers).
 */
export function previewOrigin(port: number, workspaceId: string, hostPort: number): string {
  const label = workspaceId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'ws';
  return `http://p${port}-${label}.localhost:${hostPort}`;
}

export interface DevServerInfo {
  /** Per-port origin URL the preview loads (§17.3). */
  url: string;
  /** Same forwarder addressed by IP, for clients that cannot resolve `*.localhost`. */
  loopbackUrl: string;
  hostPort: number;
  port: number;
  command: string;
  framework: string;
  sandbox: string;
  startedAt: string;
  /** True when this start wrote `.helix/env.yaml` (§17.2 step 5). */
  recipePersisted?: boolean;
  recipeSource?: 'detected' | 'env.yaml';
}

interface Running {
  info: DevServerInfo;
  sandbox: LocalSandbox;
  servers: Server[];
  abort: AbortController;
  exited: Promise<void>;
  log: string[];
}

/**
 * TCP health (§17.2 step 4): connect to the in-sandbox port through the sandbox bridge. The connection must open and
 * stay open briefly (a bridge whose upstream refuses closes immediately).
 */
function tcpProbe(sandbox: LocalSandbox, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = sandbox.connectPort(port);
    let done = false;
    const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); resolve(ok); };
    const timer = setTimeout(() => finish(false), 2000);
    sock.once('connect', () => setTimeout(() => finish(!sock.destroyed && sock.readyState === 'open'), 150));
    sock.once('error', () => finish(false));
    sock.once('close', () => finish(false));
  });
}

const listen = (server: Server, port: number, host: string) => new Promise<void>((res, rej) => {
  server.once('error', rej);
  server.listen({ port, host, ipv6Only: host === '::1' }, () => { server.off('error', rej); res(); });
});

/**
 * Loopback-only forwarder on one host port for both 127.0.0.1 and ::1: `*.localhost` may resolve to either family
 * (Node and glibc pick ::1 first), and the origin's port must be the same on both. Retries when ::1 has the port taken;
 * a host without IPv6 loopback keeps the IPv4 listener only.
 */
async function forwardLoopback(onConnection: (client: Socket) => void): Promise<{ servers: Server[]; hostPort: number }> {
  for (let attempt = 0; ; attempt++) {
    const v4 = createServer(onConnection);
    await listen(v4, 0, '127.0.0.1');
    const hostPort = (v4.address() as { port: number }).port;
    const v6 = createServer(onConnection);
    try {
      await listen(v6, hostPort, '::1');
      return { servers: [v4, v6], hostPort };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return { servers: [v4], hostPort };
      v4.close();
      if (attempt >= 4) throw e;
    }
  }
}

/**
 * Managed dev servers, one per workspace (F-PRV-1, §17.2 step 3–4). Each runs as a long-lived command in its own
 * sandbox; the Engine forwards a free host loopback port to the in-sandbox port (§17.3 forwarder, plain TCP).
 */
export class DevServers {
  private readonly running = new Map<string, Running>();
  private readonly starting = new Map<string, Promise<DevServerInfo>>();
  private readonly o: { egress?: EgressProxy; createSandbox?: (root: string) => LocalSandbox; workspaceId?: (root: string) => string; onReady?: (root: string, info: DevServerInfo) => void; onExit?: (root: string, info: DevServerInfo, code: number | null) => void; persistRecipes?: boolean;
    /** Dependency gate (SEC-8) for the start command; a non-allow verdict refuses to launch it. */
    depGate?: (root: string, command: string) => Promise<{ verdict: 'allow' | 'ask' | 'deny'; reason: string } | null> };

  constructor(opts: DevServers['o'] = {}) {
    this.o = opts;
  }

  /** Host loopback ports of running dev servers: the only targets the contained browser may load (R1.7). */
  hostPorts(): number[] {
    return [...this.running.values()].map((r) => r.info.hostPort);
  }

  /** Workspace root of the running dev server forwarded on `hostPort`. */
  rootForPort(hostPort: number): string | null {
    for (const [root, r] of this.running) if (r.info.hostPort === hostPort) return root;
    return null;
  }

  get(root: string): DevServerInfo | null {
    return this.running.get(root)?.info ?? null;
  }

  logTail(root: string): string {
    return (this.running.get(root)?.log ?? []).join('').slice(-4000);
  }

  /** Start (or return the already running) dev server for `root`. Resolves once it answers HTTP on the host port. */
  start(root: string, opts: { timeoutMs?: number; recipe?: DevRecipe } = {}): Promise<DevServerInfo> {
    const existing = this.running.get(root);
    if (existing) return Promise.resolve(existing.info);
    const pending = this.starting.get(root);
    if (pending) return pending;
    const p = this.launch(root, opts).finally(() => this.starting.delete(root));
    this.starting.set(root, p);
    return p;
  }

  private async launch(root: string, opts: { timeoutMs?: number; recipe?: DevRecipe }): Promise<DevServerInfo> {
    const recipe = opts.recipe ?? detectDevServer(root);
    if (!recipe) throw new Error('no dev server found: package.json needs a "dev" or "start" script');
    const dep = this.o.depGate ? await this.o.depGate(root, recipe.command) : null;
    if (dep && dep.verdict !== 'allow') throw new Error(`denied by policy: ${dep.reason}`);
    const sandbox = this.o.createSandbox ? this.o.createSandbox(root) : new LocalSandbox(prefixedId('dev'), root, { egress: this.o.egress });
    const { servers, hostPort } = await forwardLoopback((client: Socket) => {
      const up = sandbox.connectPort(recipe.port);
      client.pipe(up);
      up.pipe(client);
      const kill = () => { client.destroy(); up.destroy(); };
      client.on('error', kill);
      up.on('error', kill);
      client.on('close', kill);
      up.on('close', kill);
    });
    const origin = previewOrigin(recipe.port, this.o.workspaceId?.(root) ?? sandbox.id, hostPort);
    const info: DevServerInfo = { url: `${origin}/`, loopbackUrl: `http://127.0.0.1:${hostPort}/`, hostPort, port: recipe.port, command: recipe.command, framework: recipe.framework, sandbox: sandbox.id, startedAt: new Date().toISOString(), recipeSource: recipe.source === 'env.yaml' ? 'env.yaml' : 'detected' };
    const abort = new AbortController();
    const log: string[] = [];
    let exitCode: number | null | undefined;
    const exited = sandbox.exec(recipe.command, {
      timeoutMs: 24 * 3600_000, maxOutputBytes: 16 * 1024 * 1024, signal: abort.signal, exposePorts: [recipe.port],
      env: { PORT: String(recipe.port), HOST: '127.0.0.1', BROWSER: 'none' },
      onOutput: (_s, text) => { log.push(text); if (log.length > 200) log.splice(0, log.length - 200); },
    }).then((r) => { exitCode = r.exitCode; }, () => { exitCode = null; });
    const run: Running = { info, sandbox, servers, abort, exited, log };
    const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
    while (Date.now() < deadline && exitCode === undefined) {
      if (await tcpProbe(sandbox, recipe.port)) {
        this.running.set(root, run);
        if (this.o.persistRecipes !== false && !opts.recipe) { try { info.recipePersisted = persistRecipe(root, recipe); } catch { info.recipePersisted = false; } }
        void exited.then(() => {
          if (this.running.get(root) !== run) return;
          this.teardown(root, run);
          this.o.onExit?.(root, info, exitCode ?? null);
        });
        this.o.onReady?.(root, info);
        return info;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const tail = log.join('').slice(-2000);
    this.teardown(root, run);
    throw new Error(`dev server '${recipe.command}' ${exitCode !== undefined ? `exited with code ${exitCode}` : 'did not accept TCP connections in time'}${tail ? `\n${tail}` : ''}`);
  }

  private teardown(root: string, run: Running): void {
    if (this.running.get(root) === run) this.running.delete(root);
    run.abort.abort();
    for (const s of run.servers) s.close();
    void run.exited.then(() => run.sandbox.destroy());
  }

  stop(root: string): boolean {
    const run = this.running.get(root);
    if (!run) return false;
    this.teardown(root, run);
    return true;
  }

  async closeAll(): Promise<void> {
    const all = [...this.running.entries()];
    for (const [root, run] of all) this.teardown(root, run);
    await Promise.all(all.map(([, r]) => r.exited));
  }
}
