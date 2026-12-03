import type { Message } from '@helix/protocol';
import { builtinTools } from './builtin.ts';
import type { Tool } from './registry.ts';

/**
 * Deterministic-first policy (F-TOK-3, §29.2, plan §18.2). Every built-in tool declares its `llm` use
 * (`Tool.llm`); the operation catalog lists what Helix does without an LLM and which tool or module does
 * it. `checkDeterministicFirst` flags a run that handed a catalogued operation to a model instead.
 */
export type LlmUsage = NonNullable<Tool['llm']>;

const builtins = builtinTools();

export interface DeterministicOperation {
  id: string;
  /** The plan §18.2 row this entry encodes. */
  operation: string;
  /** Tools the agent calls for it (empty = done by the Engine without a tool call). */
  tools: string[];
  /** Engine modules that implement it. */
  modules: string[];
  /** Request phrasings that ask for this operation. */
  intents: RegExp[];
}

export const DETERMINISTIC_OPERATIONS: readonly DeterministicOperation[] = [
  { id: 'file_search', operation: 'File search', tools: ['search', 'list_dir', 'code_search'], modules: ['index/index.ts'], intents: [/\b(find|list|search for|locate) (all |the )?(files?|occurrences?)\b/i, /\bgrep\b/i, /\bwhich files? (contain|mention|import)/i] },
  { id: 'symbol_lookup', operation: 'Symbol lookup', tools: ['find_symbol'], modules: ['index/index.ts'], intents: [/\bwhere (is|are) [`'"]?[\w.$]+[`'"]? (defined|declared)\b/i, /\b(find|locate|look up) (the )?(definition|declaration) of\b/i] },
  { id: 'references', operation: 'References', tools: ['impact', 'graph_query'], modules: ['index/graph.ts'], intents: [/\b(find|list|show|get) (all )?(the )?(references|usages|uses) (to|of)\b/i, /\bwhere (is|are) [`'"]?[\w.$]+[`'"]? (used|referenced)\b/i] },
  { id: 'callers', operation: 'Callers', tools: ['impact', 'graph_query'], modules: ['index/graph.ts'], intents: [/\b(who|what|which functions?) calls?\b/i, /\b(find|list) (all )?(the )?callers\b/i, /\bcall(ers| sites) of\b/i] },
  { id: 'impact', operation: 'Impact', tools: ['impact'], modules: ['index/graph.ts'], intents: [/\bwhat (would|will) break\b/i, /\bblast radius\b/i, /\bimpact of changing\b/i] },
  { id: 'covering_tests', operation: 'Covering tests', tools: ['impact'], modules: ['index/graph.ts'], intents: [/\bwhich tests? (cover|exercise|test)\b/i, /\b(find|list) (the )?tests? (for|covering)\b/i] },
  { id: 'diagnostics_parsing', operation: 'Parsing compiler, test, and lint output into diagnostics', tools: ['run_shell'], modules: ['diagnostics/'], intents: [/\bparse (the |this )?(compiler|build|test|lint|tsc|eslint) (output|log|errors?)\b/i, /\bextract (the )?errors from (the )?(build|test|compiler) (output|log)\b/i] },
  { id: 'dev_server_detection', operation: 'Dev server detection, port discovery, health check', tools: ['start_dev_server'], modules: ['preview/'], intents: [/\bwhich port\b/i, /\b(detect|find) (the )?dev server\b/i, /\bis the (dev )?server (up|healthy|running)\b/i] },
  { id: 'patch_formatting', operation: 'Applying patches, formatting, import sorting', tools: ['edit_file', 'write_file'], modules: ['workspace/changeset.ts'], intents: [/\b(apply|merge) (this|the) (patch|diff)\b/i, /\b(format|reformat|prettify) (the |this )?(file|code)\b/i, /\bsort (the )?imports\b/i] },
  { id: 'dependency_risk', operation: 'Dependency risk (CVE, license, typosquat)', tools: [], modules: ['policy/depgate.ts'], intents: [/\b(is|are) (this|these|the) (package|dependenc(y|ies)) (safe|vulnerable)\b/i, /\b(check|scan) (for )?(cves?|vulnerabilit(y|ies)|licen[cs]es?|typosquat)/i] },
  { id: 'screenshot_change', operation: 'Screenshot change detection', tools: ['preview_snapshot'], modules: ['preview/browser.ts'], intents: [/\b(did|has) the (page|screen|ui) change\b/i, /\bcompare (the |these )?screenshots\b/i] },
  { id: 'a11y_dom_diff', operation: 'A11y tree pruning, DOM diff', tools: ['preview_snapshot'], modules: ['preview/browser.ts'], intents: [/\bdiff (the )?dom\b/i, /\bprune (the )?(a11y|accessibility) tree\b/i] },
  { id: 'architecture_structure', operation: 'Architecture diagrams (structure)', tools: ['domain_map', 'graph_query'], modules: ['index/graph.ts'], intents: [/\b(module|dependency|import) graph\b/i, /\barchitecture (diagram|map)\b/i] },
];

export function matchOperation(text: string): DeterministicOperation | undefined {
  return DETERMINISTIC_OPERATIONS.find((op) => op.intents.some((re) => re.test(text)));
}

export interface DeterministicFinding {
  operation: string;
  /** The LLM-backed tool the run used for it. */
  via: string;
  callId: string;
  request: string;
  /** Deterministic tools that should have been used instead. */
  useInstead: string[];
}

/**
 * Harness/CI check (§29.2): scans a run's transcript for calls to LLM-backed tools whose request is a
 * catalogued deterministic operation (e.g. `explore("find references to subtract")` instead of `impact`).
 */
export function checkDeterministicFirst(messages: Message[], llmOf: (tool: string) => LlmUsage | undefined = (t) => builtins.llmOf(t)): DeterministicFinding[] {
  const findings: DeterministicFinding[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type !== 'tool_call') continue;
      const llm = llmOf(p.name);
      if (!llm || llm === 'none') continue;
      const request = Object.values((p.args ?? {}) as Record<string, unknown>).filter((v): v is string => typeof v === 'string').join(' ');
      const op = matchOperation(request);
      if (op) findings.push({ operation: op.id, via: p.name, callId: p.id, request, useInstead: op.tools });
    }
  }
  return findings;
}
