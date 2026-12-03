import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { McpManager } from './manager.ts';
import { registrationsFor } from './scopes.ts';
import { ToolClasses } from '../policy/policy.ts';
import type { ToolRegistry } from '../tools/registry.ts';

export interface ToolView {
  registry: ToolRegistry;
  classes?: ToolClasses;
  manager: McpManager;
  current: () => boolean;
}

type Entry = { fingerprint: string; ready: Promise<void>; view: ToolView };
export class WorkspaceMcp {
  private readonly entries = new Map<string, Entry>();
  private readonly closing = new Set<Promise<void>>();
  constructor(privateOptions: Pick<ConstructorParameters<typeof McpManager>[0], 'home' | 'logger' | 'egress' | 'audit' | 'toolSearchThreshold'>, tools: () => ToolRegistry) {
    this.options = privateOptions;
    this.tools = tools;
  }
  private readonly options: Pick<ConstructorParameters<typeof McpManager>[0], 'home' | 'logger' | 'egress' | 'audit' | 'toolSearchThreshold'>;
  private readonly tools: () => ToolRegistry;

  async forRoot(path: string, trusted: boolean): Promise<ToolView> {
    const root = realpathSync(path);
    const registrations = registrationsFor(this.options.home, {root, trusted});
    const fingerprint = createHash('sha256').update(JSON.stringify([root, trusted, [...registrations]])).digest('hex');
    let entry = this.entries.get(root);
    if (entry?.fingerprint !== fingerprint) {
      this.invalidate(root);
      const registry = this.tools(), classes = new ToolClasses();
      const manager = new McpManager({...this.options, registry, classes, registrations, resultScope: fingerprint});
      const view: ToolView = {registry, classes, manager, current: () => this.entries.get(root)?.view === view};
      entry = {fingerprint, view, ready: manager.start().then(() => {})};
      this.entries.set(root, entry);
    }
    await entry.ready;
    if (!entry.view.current()) throw new Error('Workspace MCP configuration changed during discovery');
    return entry.view;
  }

  invalidate(root: string) {
    const entry = this.entries.get(root);
    if (!entry) return;
    this.entries.delete(root);
    const closing = entry.ready.catch(() => {}).then(() => entry.view.manager.close());
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }

  async close() {
    for (const root of this.entries.keys()) this.invalidate(root);
    await Promise.all(this.closing);
  }
}
