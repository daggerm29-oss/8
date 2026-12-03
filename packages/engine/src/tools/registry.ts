import type { EnvironmentSnapshot, NetEvent } from '../preview/browser.ts';
import type { ActionResult, BrowserAction } from '../preview/session.ts';
import type { Embedder } from '../index/embedders.ts';
import type { Ledger } from '../models/ledger.ts';
import type { Provenance } from '@helix/protocol';
import type { JsonSchema, ToolSpec } from '@helix/protocol';
import type { LocalSandbox } from '../sandbox/sandbox.ts';
import type { WorkspaceIndex } from '../index/index.ts';
import type { SpanRunner } from '../obs/tracing.ts';
import type { Changeset } from '../workspace/changeset.ts';

export interface ToolContext {
  sandbox: LocalSandbox;
  signal: AbortSignal;
  index?: WorkspaceIndex;
  /** Semantic embedder for query vectors (F-IDX-6); absent = lexical retrieval only. */
  embedder?: Embedder;
  /** Records embedding calls as `embedder` ledger rows. */
  ledger?: Pick<Ledger, 'record'>;
  taskId?: string;
  /** Runs a unit of work inside a trace span (§26.1); absent when the caller is not traced. */
  trace?: SpanRunner;
  /** Persist a task artifact (plan, report); returns the artifact id (§5.6). */
  submitArtifact?: (kind: string, title: string, data: unknown) => string;
  /** Called with the previous content (null = new file) before any write, for checkpoints (§20.3). */
  beforeWrite?: (absPath: string, previous: string | null) => void;
  /** The task's atomic changeset (FR-13); file tools record create/edit/rename/delete into it when present. */
  changeset?: Changeset;
  /** Start (or reuse) the workspace dev server (F-PRV-1); resolves once it answers HTTP. */
  startDevServer?: () => Promise<{ url: string; command: string; port: number }>;
  /** Run the read-only explore subagent (F-ORC-1) on a question; resolves to its short summary. */
  explore?: (question: string) => Promise<string>;
  /** Headless browser bound to the workspace's running dev server (F-PRV-5); `path` is relative to its URL. */
  previewBrowser?: {
    screenshot: (path?: string) => Promise<PreviewCapture & { path: string; bytes: number }>;
    console: (path?: string) => Promise<PreviewCapture>;
    /** `current` snapshots the page as it is now (after actions) instead of loading `path`. */
    snapshot: (path?: string, opts?: { current?: boolean; visual?: boolean }) => Promise<EnvironmentSnapshot>;
    /** Automation tools on the current page (F-PRV-5, §18.5); navigation targets stay on the dev server. */
    act: (action: BrowserAction) => Promise<ActionResult>;
  };
}

export interface PreviewCapture {
  url: string;
  title: string;
  text: string;
  console: Array<{ level: string; text: string; source: string; url?: string; line?: number; count: number }>;
  network: NetEvent[];
  pending: number;
  status: 'loaded' | 'timeout';
}

export interface ToolOutput {
  content: string;
  isError?: boolean;
  summary?: string;
  /** Defaults to builtin/trusted; MCP tools mark untrusted output as tainted (F-MCP-5). */
  provenance?: Provenance;
  /** Full result stored out of band (F-MCP-4), e.g. `mcpres_…`. */
  dataRef?: string;
  truncated?: boolean;
}

export interface Tool {
  spec: ToolSpec;
  /** LLM use (§29.2 operation catalog): every built-in declares it; MCP tools leave it unset. */
  llm?: 'none' | 'small' | 'routed';
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

export const MAX_RESULT_CHARS = 16_000;

export function truncate(text: string, max = MAX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7));
  const tail = text.slice(-Math.floor(max * 0.25));
  return `${head}\n…[${text.length - head.length - tail.length} chars truncated]…\n${tail}`;
}

/** Minimal JSON-schema validation for tool arguments (types, required, enum, bounds). */
export function validate(schema: JsonSchema, value: unknown, path = 'args'): string[] {
  const errors: string[] = [];
  const t = schema.type;
  if (t === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path} must be an object`];
    const obj = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (obj[r] === undefined || obj[r] === null) errors.push(`${path}.${r} is required`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (obj[k] !== undefined && obj[k] !== null) errors.push(...validate(sub, obj[k], `${path}.${k}`));
    if (schema.additionalProperties === false) for (const k of Object.keys(obj)) if (!schema.properties?.[k]) errors.push(`${path}.${k} is not allowed`);
  } else if (t === 'string') {
    if (typeof value !== 'string') errors.push(`${path} must be a string`);
    else if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
  } else if (t === 'integer' || t === 'number') {
    if (typeof value !== 'number' || (t === 'integer' && !Number.isInteger(value))) errors.push(`${path} must be ${t === 'integer' ? 'an integer' : 'a number'}`);
    else if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) errors.push(`${path} out of range`);
  } else if (t === 'boolean' && typeof value !== 'boolean') errors.push(`${path} must be a boolean`);
  else if (t === 'array' && !Array.isArray(value)) errors.push(`${path} must be an array`);
  return errors;
}

/** Tool framework (§15.1–15.3): registration, schema exposure, validation, uniform error handling. */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly deferred = new Set<string>();

  /** Deferred tools are callable but not sent to the model until a `tool_search` activates them (X7). */
  defer(name: string): void {
    if (this.tools.has(name)) this.deferred.add(name);
  }

  isDeferred(name: string): boolean {
    return this.deferred.has(name);
  }

  deferredSpecs(): ToolSpec[] {
    return [...this.deferred].map((n) => this.tools.get(n)!.spec);
  }

  register(tool: Tool): void {
    if (this.tools.has(tool.spec.name)) throw new Error(`tool '${tool.spec.name}' already registered`);
    this.tools.set(tool.spec.name, tool);
  }

  /** Removes a dynamically registered tool (MCP server removal or reconnect, R0.5). */
  unregister(name: string): boolean {
    this.deferred.delete(name);
    return this.tools.delete(name);
  }

  specs(filter?: (name: string) => boolean): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec).filter((s) => !filter || filter(s.name));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  llmOf(name: string): Tool['llm'] {
    return this.tools.get(name)?.llm;
  }

  async run(name: string, args: unknown, ctx: ToolContext): Promise<ToolOutput> {
    const tool = this.tools.get(name);
    if (!tool) return { content: `unknown tool '${name}'. Available: ${[...this.tools.keys()].join(', ')}`, isError: true };
    const errors = validate(tool.spec.inputSchema, args);
    if (errors.length) return { content: `invalid arguments: ${errors.join('; ')}`, isError: true };
    try {
      ctx.signal.throwIfAborted();
      const out = await tool.run(args as Record<string, unknown>, ctx);
      return { ...out, content: truncate(out.content) };
    } catch (error) {
      return { content: `${(error as Error).name}: ${(error as Error).message}`, isError: true };
    }
  }
}
