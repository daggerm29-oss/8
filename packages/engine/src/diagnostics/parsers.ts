/**
 * Diagnostic parsers (F-TRM-2, §19.4). Deterministic parsers turn tool output into structured
 * `Diagnostic[]` so the verify loop (§9.5) can feed the model precise failures instead of raw logs.
 * Each parser reports a detection confidence; all parsers that detect run and results are deduped.
 */
export interface Diagnostic {
  source: string;
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  severity: 'error' | 'warning';
  message: string;
  /** Short excerpt (expected/actual, traceback tail) — never the whole log. */
  detail?: string;
}

export interface DiagnosticParser {
  id: string;
  detect(command: string, output: string): number;
  parse(output: string): Diagnostic[];
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const clean = (s: string) => s.replace(ANSI, '').replace(/\r/g, '');
const rel = (p: string) => p.replace(/^file:\/\//, '').replace(/^\.\//, '');

const tsc: DiagnosticParser = {
  id: 'tsc',
  detect: (cmd, out) => (/\btsc\b/.test(cmd) ? 0.9 : /error TS\d+:/.test(out) ? 0.8 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    const re = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.+)$|^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.+)$/gm;
    for (const m of out.matchAll(re)) {
      if (m[1]) res.push({ source: 'tsc', file: rel(m[1]), line: +m[2], column: +m[3], severity: m[4] as 'error', code: m[5], message: m[6] });
      else res.push({ source: 'tsc', file: rel(m[7]), line: +m[8], column: +m[9], severity: m[10] as 'error', code: m[11], message: m[12] });
    }
    return res;
  },
};

/** node:test (spec + TAP reporters), which is also what `node --test` prints for TS fixtures. */
const nodeTest: DiagnosticParser = {
  id: 'node-test',
  detect: (cmd, out) => (/node\s+(--[\w-]+\s+)*--test/.test(cmd) ? 0.9 : /^not ok \d+ - |✖ .+\(\d/m.test(out) ? 0.6 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    const lines = out.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const tap = /^\s*not ok \d+ - (.+)$/.exec(lines[i]);
      const spec = /^\s*✖ (.+?) \(\d[\d.]*m?s\)\s*$/.exec(lines[i]);
      const name = tap?.[1] ?? spec?.[1];
      if (!name || /^(failing tests|tests\b)/i.test(name)) continue;
      const block = lines.slice(i + 1, i + 40).join('\n');
      if (spec && !/Error|assert|expected|actual/i.test(block)) continue; // summary repeat of a parent suite
      const loc = /(?:location|at\s.*?\()?['(]?((?:\/|\.\/)?[\w./@-]+\.(?:[cm]?[jt]sx?)):(\d+):(\d+)/.exec(block);
      const msg = /(?:error|message):\s*['"|]?\s*(.+)/.exec(block)?.[1] ?? /(\w*Error[^\n]*)/.exec(block)?.[1] ?? 'test failed';
      const expected = /expected:\s*(.+)/.exec(block)?.[1];
      const actual = /actual:\s*(.+)/.exec(block)?.[1];
      res.push({
        source: 'node-test', severity: 'error', message: `${name}: ${msg.trim().replace(/^['"]|['"]$/g, '')}`,
        file: loc ? rel(loc[1]) : undefined, line: loc ? +loc[2] : undefined, column: loc ? +loc[3] : undefined,
        detail: expected || actual ? `expected ${expected?.trim()} · actual ${actual?.trim()}` : undefined,
      });
    }
    return res;
  },
};

const pytest: DiagnosticParser = {
  id: 'pytest',
  detect: (cmd, out) => (/\b(pytest|unittest)\b/.test(cmd) ? 0.9 : /^(FAIL|ERROR): |^FAILED .+::/m.test(out) ? 0.7 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    // "____ test_name ____" sections end with "path.py:LINE: ErrorType" — the failing line.
    const where = new Map<string, { file: string; line: number }>();
    const sections = out.split(/^_{3,} (\S+) _{3,}$/m);
    for (let i = 1; i < sections.length; i += 2) {
      const locs = [...sections[i + 1].matchAll(/^(\S+\.py):(\d+): \w+/gm)];
      const last = locs[locs.length - 1];
      if (last) where.set(sections[i].split('.').pop()!, { file: rel(last[1]), line: +last[2] });
    }
    for (const m of out.matchAll(/^FAILED (\S+?)::(\S+)(?: - (.+))?$/gm)) {
      const loc = where.get(m[2].split('::').pop()!.replace(/\[.*$/, ''));
      res.push({ source: 'pytest', severity: 'error', file: loc?.file ?? m[1], line: loc?.line, message: `${m[2]}: ${m[3] ?? 'failed'}` });
    }
    // unittest blocks: "FAIL: test_x (mod.Class.test_x)" … traceback … "AssertionError: ..."
    const blocks = out.split(/^={20,}$/m);
    for (const b of blocks) {
      const head = /^(FAIL|ERROR): (\S+) \(([^)]+)\)/m.exec(b);
      if (!head) continue;
      const frames = [...b.matchAll(/File "([^"]+)", line (\d+)/g)];
      const last = frames[frames.length - 1];
      const err = /^(\w+(?:Error|Exception)\b.*)$/m.exec(b)?.[1] ?? head[1];
      res.push({ source: 'unittest', severity: 'error', file: last ? rel(last[1]) : undefined, line: last ? +last[2] : undefined, message: `${head[2]} (${head[3]}): ${err}` });
    }
    return res;
  },
};

const eslint: DiagnosticParser = {
  id: 'eslint',
  detect: (cmd) => (/\beslint\b/.test(cmd) ? 0.9 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    let file: string | undefined;
    for (const line of out.split('\n')) {
      if (/^\S.*\.\w+$/.test(line) && !line.includes(' ')) file = rel(line.trim());
      const m = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s{2,}(\S+)$/.exec(line);
      if (m && file) res.push({ source: 'eslint', file, line: +m[1], column: +m[2], severity: m[3] as 'error', message: m[4], code: m[5] });
    }
    return res;
  },
};

const go: DiagnosticParser = {
  id: 'go',
  detect: (cmd) => (/\bgo (build|test|vet)\b/.test(cmd) ? 0.9 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^\s*([\w./-]+\.go):(\d+)(?::(\d+))?: (.+)$/gm)) res.push({ source: 'go', severity: 'error', file: rel(m[1]), line: +m[2], column: m[3] ? +m[3] : undefined, message: m[4] });
    for (const m of out.matchAll(/^--- FAIL: (\S+)/gm)) if (!res.some((d) => d.message.includes(m[1]))) res.push({ source: 'go', severity: 'error', message: `${m[1]} failed` });
    return res;
  },
};

const firstFrame = (block: string, re: RegExp) => {
  for (const m of block.matchAll(re)) if (!/node_modules|node:internal/.test(m[1])) return { file: rel(m[1]), line: +m[2], column: +m[3] };
  return undefined;
};

const jest: DiagnosticParser = {
  id: 'jest',
  detect: (cmd, out) => (/\bjest\b/.test(cmd) ? 0.9 : /^\s*● .+/m.test(out) && /^Tests:\s+.*failed/m.test(out) ? 0.7 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    const parts = out.split(/^ {2}● (.+)$/m);
    for (let i = 1; i < parts.length; i += 2) {
      const body = parts[i + 1].split(/^(?:Test Suites:|\S)/m)[0];
      const msg = body.split('\n').map((l) => l.trim()).find(Boolean) ?? 'failed';
      const loc = firstFrame(body, /^\s+at .*?\(?((?:\/|\.\/)?[\w./@-]+\.[cm]?[jt]sx?):(\d+):(\d+)\)?$/gm);
      const exp = /Expected: (.+)/.exec(body)?.[1]; const got = /Received: (.+)/.exec(body)?.[1];
      res.push({ source: 'jest', severity: 'error', message: `${parts[i].trim()}: ${msg}`, ...loc, detail: exp || got ? `expected ${exp} · actual ${got}` : undefined });
    }
    return res;
  },
};

const vitest: DiagnosticParser = {
  id: 'vitest',
  detect: (cmd, out) => (/\bvitest\b/.test(cmd) ? 0.9 : /^ FAIL {2}\S+ > /m.test(out) ? 0.7 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    const parts = out.split(/^ FAIL {2}(\S+ > .+)$/m);
    for (let i = 1; i < parts.length; i += 2) {
      const body = parts[i + 1].split(/^⎯{3,}/m)[0];
      const msg = body.split('\n').map((l) => l.trim()).find(Boolean) ?? 'failed';
      const loc = firstFrame(body, /❯ (\S+?):(\d+):(\d+)/g);
      res.push({ source: 'vitest', severity: 'error', message: `${parts[i].trim()}: ${msg}`, ...loc });
    }
    return res;
  },
};

const mypy: DiagnosticParser = {
  id: 'mypy',
  detect: (cmd, out) => (/\b(mypy|pyright)\b/.test(cmd) ? 0.9 : /^\S+\.pyi?:\d+: error: .+ {2}\[[\w-]+\]$/m.test(out) ? 0.8 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^(\S+\.pyi?):(\d+)(?::(\d+))?: (error|warning): (.+?)(?: {2}\[([\w-]+)\])?$/gm))
      res.push({ source: 'mypy', file: rel(m[1]), line: +m[2], column: m[3] ? +m[3] : undefined, severity: m[4] as 'error', message: m[5], code: m[6] });
    return res;
  },
};

const webpack: DiagnosticParser = {
  id: 'webpack',
  detect: (cmd, out) => (/\bwebpack\b/.test(cmd) ? 0.9 : /^(ERROR|WARNING) in \S+/m.test(out) ? 0.7 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^(ERROR|WARNING) in (\S+?)(?: (\d+):(\d+)(?:-\d+)?)?\n(.+)$/gm))
      res.push({ source: 'webpack', file: rel(m[2]), line: m[3] ? +m[3] : undefined, column: m[4] ? +m[4] : undefined, severity: m[1] === 'ERROR' ? 'error' : 'warning', message: m[5].trim() });
    return res;
  },
};

/** Vite 6+ (rolldown) code frames `[plugin] message` + `╭─[ file:line:col ]`, and Vite ≤5 `file: path:line:col`. */
const vite: DiagnosticParser = {
  id: 'vite',
  detect: (cmd, out) => (/\bvite\b/.test(cmd) ? 0.9 : /error during build:|^\[vite[:\w-]*\]/m.test(out) ? 0.7 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^\[([\w:-]+)\] (.+)\n(?:.*\n){0,3}?\s*╭─\[ ?(\S+?):(\d+):(\d+) ?\]/gm))
      res.push({ source: 'vite', code: m[1], file: rel(m[3]), line: +m[4], column: +m[5], severity: 'error', message: m[2].trim() });
    if (!res.length) {
      const msg = /^\[(vite:[\w-]+)\] (.+)$/m.exec(out); const loc = /^file: (\S+?):(\d+):(\d+)/m.exec(out);
      if (msg) res.push({ source: 'vite', code: msg[1], severity: 'error', message: msg[2], file: loc ? rel(loc[1]) : undefined, line: loc ? +loc[2] : undefined, column: loc ? +loc[3] : undefined });
    }
    return res;
  },
};

/** next build/dev: Turbopack `./file:line:col\nError: msg` and webpack `./file:line:col\nType error: msg`. */
const next: DiagnosticParser = {
  id: 'next',
  detect: (cmd, out) => (/\bnext (build|dev)\b/.test(cmd) ? 0.9 : /Turbopack build failed|Failed to compile/.test(out) ? 0.8 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^(\.\/\S+?):(\d+):(\d+)\n(?:(?:Type )?[Ee]rror: )?(.+)$/gm))
      res.push({ source: 'next', file: rel(m[1]), line: +m[2], column: +m[3], severity: 'error', message: m[4].trim() });
    return res;
  },
};

const cargo: DiagnosticParser = {
  id: 'cargo',
  detect: (cmd, out) => (/\b(cargo|rustc)\b/.test(cmd) ? 0.9 : /"reason":"compiler-message"|^error\[E\d+\]/m.test(out) ? 0.8 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const line of out.split('\n')) {
      if (!line.startsWith('{"reason":"compiler-message"')) continue;
      try {
        const msg = JSON.parse(line).message;
        const span = msg.spans?.find((s: { is_primary: boolean }) => s.is_primary);
        if (msg.level === 'error' || msg.level === 'warning')
          res.push({ source: 'cargo', severity: msg.level, code: msg.code?.code, message: msg.message, file: span ? rel(span.file_name) : undefined, line: span?.line_start, column: span?.column_start });
      } catch { /* partial line */ }
    }
    for (const m of out.matchAll(/^(error|warning)(?:\[(\w+)\])?: (.+)\n\s*--> (\S+?):(\d+):(\d+)/gm))
      res.push({ source: 'cargo', severity: m[1] as 'error', code: m[2], message: m[3], file: rel(m[4]), line: +m[5], column: +m[6] });
    return res;
  },
};

/** BuildKit: `Dockerfile:N` code frame followed by `ERROR: … failed to solve: <reason>`. */
const docker: DiagnosticParser = {
  id: 'docker',
  detect: (cmd, out) => (/\bdocker\b.*\bbuild\b|\bbuildx\b/.test(cmd) ? 0.9 : /failed to solve:/.test(out) ? 0.8 : 0),
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^(?:ERROR: )?(?:failed to build: )?failed to solve: (.+)$/gm)) {
      const before = out.slice(0, m.index);
      const locs = [...before.matchAll(/^(\S*Dockerfile[\w.-]*):(\d+)$/gm)];
      const loc = locs[locs.length - 1];
      res.push({ source: 'docker', severity: 'error', message: m[1].trim(), file: loc ? rel(loc[1]) : undefined, line: loc ? +loc[2] : undefined });
    }
    return res;
  },
};

/** Fallback: `path:line:col: message` and Python tracebacks (§19.4 unknown output). */
const generic: DiagnosticParser = {
  id: 'generic',
  detect: () => 0.1,
  parse(out) {
    const res: Diagnostic[] = [];
    for (const m of out.matchAll(/^((?:\.{0,2}\/)?[\w./@-]+\.\w{1,5}):(\d+):(?:(\d+):)?\s*(?:(error|warning)\s*:?\s*)?(.+)$/gm)) {
      if (/^(https?|node):/.test(m[1])) continue;
      res.push({ source: 'generic', file: rel(m[1]), line: +m[2], column: m[3] ? +m[3] : undefined, severity: (m[4] as 'error') ?? 'error', message: m[5].trim() });
    }
    const tb = /Traceback \(most recent call last\):([\s\S]+?)^(\w+(?:Error|Exception)\b.*)$/m.exec(out);
    if (tb) {
      const frames = [...tb[1].matchAll(/File "([^"]+)", line (\d+)/g)];
      const last = frames[frames.length - 1];
      res.push({ source: 'python', severity: 'error', file: last ? rel(last[1]) : undefined, line: last ? +last[2] : undefined, message: tb[2] });
    }
    return res;
  },
};

export const PARSERS: DiagnosticParser[] = [tsc, nodeTest, jest, vitest, pytest, mypy, eslint, go, cargo, webpack, vite, next, docker, generic];

/** Parse output with every parser that detects it; the generic parser only runs when nothing else matched. */
export function parseDiagnostics(command: string, rawOutput: string, opts: { root?: string; limit?: number } = {}): Diagnostic[] {
  const output = clean(rawOutput);
  const ranked = PARSERS.map((p) => ({ p, c: p.detect(command, output) })).filter((x) => x.c > 0.2).sort((a, b) => b.c - a.c);
  let out: Diagnostic[] = [];
  for (const { p } of ranked) out.push(...p.parse(output));
  if (!out.length) out = generic.parse(output);
  const seen = new Set<string>();
  const root = opts.root ? `${opts.root.replace(/\/$/, '')}/` : null;
  return out
    .map((d) => (root && d.file?.startsWith(root) ? { ...d, file: d.file.slice(root.length) } : d))
    .filter((d) => {
      if (d.file && /node_modules|node:internal|^internal\//.test(d.file)) return false;
      const k = `${d.file}:${d.line}:${d.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, opts.limit ?? 30);
}

/**
 * §19.4 last resort: only when no parser found anything *and* the command failed, ask a Tier-S model
 * to extract diagnostics from the output tail (≤ 200 lines). Each result is validated against the
 * workspace — the file must exist and the line must be within it — so hallucinated locations are dropped.
 */
export async function parseDiagnosticsWithFallback(
  command: string, rawOutput: string, exitCode: number | null,
  opts: { root?: string; limit?: number; complete?: (prompt: string) => Promise<string>; lineCount?: (file: string) => number | undefined } = {},
): Promise<Diagnostic[]> {
  const parsed = parseDiagnostics(command, rawOutput, opts);
  if (parsed.length || !exitCode || !opts.complete || !opts.lineCount) return parsed;
  const tail = clean(rawOutput).split('\n').slice(-200).join('\n');
  const reply = await opts.complete(
    `Extract compiler/test diagnostics from this output of \`${command}\`. Reply with JSON only: [{"file","line","severity":"error"|"warning","code"?,"message"}]. Use [] if none.\n\n${tail}`,
  );
  let items: unknown;
  try { items = JSON.parse(/\[[\s\S]*\]/.exec(reply)?.[0] ?? '[]'); } catch { return []; }
  if (!Array.isArray(items)) return [];
  return items
    .filter((d): d is Diagnostic => !!d && typeof d.file === 'string' && Number.isInteger(d.line) && typeof d.message === 'string')
    .filter((d) => { const n = opts.lineCount!(d.file!); return n !== undefined && d.line! >= 1 && d.line! <= n; })
    .map((d) => ({ source: 'model', file: rel(d.file!), line: d.line, severity: d.severity === 'warning' ? 'warning' : 'error', code: typeof d.code === 'string' ? d.code : undefined, message: d.message }) as Diagnostic)
    .slice(0, opts.limit ?? 30);
}

export function formatDiagnostics(diags: Diagnostic[]): string {
  return diags
    .map((d) => `- [${d.source}${d.code ? ` ${d.code}` : ''}] ${d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''} ` : ''}${d.message}${d.detail ? ` (${d.detail})` : ''}`)
    .join('\n');
}
