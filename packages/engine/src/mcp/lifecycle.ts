import type { McpHttpClient } from './http.ts';
import type { McpStdioClient } from './client.ts';
type Client = McpHttpClient | McpStdioClient;
type State = 'connected' | 'stopped' | 'disabled' | 'failed';

export class ManagedMcp {
  private timer?: NodeJS.Timeout;
  private pending?: Promise<Client>;
  private retiring?: Promise<void>;
  private client?: Client;
  private stopped = false;
  private active = 0;
  private attempts: number[] = [];
  private lastUse = Date.now();
  private catalog?: string;
  private state: State = 'stopped';
  readonly create: () => Client;
  readonly options: { healthMs: number; idleMs: number; backoffMs: number; changed: (s: State, error?: string) => void; pinnedVersion?: string };
  constructor(create: () => Client, options: ManagedMcp['options']) { this.create = create; this.options = options; }

  private schedule(delay: number, fn: () => Promise<void>) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => void fn(), delay).unref();
  }
  private change(state: State, error?: string) { this.state = state; this.options.changed(state, error); }
  private async retire() {
    const c = this.client;
    this.client = undefined;
    if (c) this.retiring = c.close().catch(() => {});
    await this.retiring;
  }
  private async connect() {
    await this.retiring;
    if (this.stopped) throw new Error('MCP connection closed');
    const c = this.create();
    try {
      await c.connect();
      if (this.options.pinnedVersion !== undefined && (!this.options.pinnedVersion || c.serverInfo?.version !== this.options.pinnedVersion)) {
        throw new Error('MCP server version differs from registration pin; re-approval required');
      }
      const tools = c.capabilities && !('tools' in c.capabilities) ? [] : await c.listTools();
      // A reconnect cannot silently replace the definitions on which existing approvals depend.
      const catalog = JSON.stringify(tools);
      if (this.catalog !== undefined && this.catalog !== catalog) throw new Error('MCP tool catalog changed; registration needs review');
      if (this.stopped) throw new Error('MCP connection closed');
      this.catalog = catalog;
      this.tools = tools;
      this.client = c;
      this.lastUse = Date.now();
      this.change('connected');
      this.monitor();
      return c;
    } catch (error) { await c.close().catch(() => {}); throw error; }
  }
  tools: Awaited<ReturnType<Client['listTools']>> = [];
  private open() { return this.pending ??= this.connect().finally(() => { this.pending = undefined; }); }
  start() { return this.open(); }
  private monitor() {
    this.schedule(Math.min(this.options.healthMs, this.options.idleMs), async () => {
      const c = this.client;
      if (!c || this.stopped) return;
      if (this.active) { this.monitor(); return; }
      if (Date.now() - this.lastUse >= this.options.idleMs) { this.change('stopped'); await this.retire(); return; }
      try {
        if (!c.running) throw new Error('MCP process exited');
        await c.request('ping', {}, AbortSignal.timeout(this.options.healthMs));
        if (!this.stopped && this.client === c) this.monitor();
      } catch (err) {
        if (this.client !== c || this.stopped) return;
        this.change('failed', String(err)); await this.retire(); this.retry(String(err));
      }
    });
  }
  private retry(error: string) {
    if (this.stopped) return;
    this.attempts = this.attempts.filter(t => Date.now() - t < 600_000);
    if (this.attempts.length >= 5) { this.change('disabled', error); return; }
    this.schedule(this.options.backoffMs * 2 ** this.attempts.length, async () => {
      this.attempts.push(Date.now());
      try { await this.open(); } catch (err) { this.retry(String(err)); }
    });
  }
  async wake() {
    if (this.stopped || this.state === 'disabled' || this.state === 'failed') throw new Error(`MCP server unavailable (${this.state})`);
    this.lastUse = Date.now();
    try { return this.client ?? await this.open(); }
    catch (err) { this.change('failed', String(err)); this.retry(String(err)); throw err; }
  }
  async callTool(...args: Parameters<McpHttpClient['callTool']>) {
    this.active++;
    try { return await (await this.wake()).callTool(...args); }
    finally { this.active--; this.lastUse = Date.now(); }
  }
  async close() { this.stopped = true; clearTimeout(this.timer); await this.pending?.catch(() => {}); await this.retire(); }
}
