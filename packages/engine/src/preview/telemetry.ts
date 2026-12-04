import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Diagnostic } from '../diagnostics/parsers.ts';
import type { CdpLike } from './session.ts';

/**
 * Runtime telemetry completion (F-PRV-3, FR-22, §18.2–§18.3): source-mapped exception stacks, performance marks,
 * Web Vitals, and framework dev-overlay (build error) detection, reported to a Problems sink as soon as they occur.
 */

export interface StackFrame { fn: string; file: string; line: number; col: number; mapped: boolean }
export interface WebVitals { lcp?: number; cls?: number; inp?: number; ttfb?: number; longTasks?: number }
export interface PerfMark { kind: 'mark' | 'measure'; name: string; startTime: number; duration?: number }
export interface BrowserProblem extends Diagnostic { kind: 'exception' | 'build'; url?: string; count: number; stack?: StackFrame[]; firstSeen: number }

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** Decode a source map `mappings` string into per-generated-line segments `[genCol, src, srcLine, srcCol, name?]` (0-based). */
export function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  let src = 0, srcLine = 0, srcCol = 0, name = 0;
  for (const line of mappings.split(';')) {
    const segs: number[][] = [];
    let genCol = 0;
    for (const seg of line.split(',')) {
      if (!seg) continue;
      const v: number[] = [];
      let shift = 0, value = 0;
      for (const ch of seg) {
        const d = B64_INDEX.get(ch);
        if (d === undefined) throw new Error(`invalid base64 VLQ character '${ch}'`);
        value += (d & 31) << shift;
        if (d & 32) { shift += 5; continue; }
        v.push(value & 1 ? -(value >>> 1) : value >>> 1);
        value = 0; shift = 0;
      }
      genCol += v[0];
      if (v.length >= 4) {
        src += v[1]; srcLine += v[2]; srcCol += v[3];
        if (v.length >= 5) { name += v[4]; segs.push([genCol, src, srcLine, srcCol, name]); } else segs.push([genCol, src, srcLine, srcCol]);
      } else segs.push([genCol]);
    }
    lines.push(segs);
  }
  return lines;
}

interface RawSourceMap { version: number; sources?: string[]; sourceRoot?: string; names?: string[]; mappings?: string; sections?: Array<{ offset: { line: number; column: number }; map: RawSourceMap }> }
interface ParsedMap { sources: string[]; lines?: number[][][]; sections?: Array<{ line: number; column: number; map: ParsedMap }> }

function parseMap(raw: RawSourceMap): ParsedMap {
  if (raw.sections) return { sources: [], sections: raw.sections.map((s) => ({ line: s.offset.line, column: s.offset.column, map: parseMap(s.map) })) };
  const root = raw.sourceRoot ? raw.sourceRoot.replace(/\/?$/, '/') : '';
  return { sources: (raw.sources ?? []).map((s) => (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') ? s : root + s)), lines: decodeMappings(raw.mappings ?? '') };
}

/** Original position for a 0-based generated (line, col), handling index (sectioned) maps such as Turbopack's. */
function lookup(map: ParsedMap, line: number, col: number): { source: string; line: number; col: number } | null {
  if (map.sections) {
    let hit: { line: number; column: number; map: ParsedMap } | undefined;
    for (const s of map.sections) if (s.line < line || (s.line === line && s.column <= col)) hit = s;
    if (!hit) return null;
    return lookup(hit.map, line - hit.line, line === hit.line ? col - hit.column : col);
  }
  const segs = map.lines?.[line];
  if (!segs?.length) return null;
  let best: number[] | undefined;
  for (const s of segs) { if (s[0] > col) break; if (s.length >= 4) best = s; }
  best ??= segs.find((s) => s.length >= 4);
  if (!best) return null;
  return { source: map.sources[best[1]] ?? '', line: best[2], col: best[3] };
}

/** Workspace-relative path for a source-map `sources` entry (webpack://, turbopack://[project]/, absolute, or script-relative). */
export function normalizeSource(source: string, scriptUrl: string, workspaceRoot?: string): string {
  const strip = (p: string) => (workspaceRoot && p.startsWith(`${workspaceRoot}/`) ? p.slice(workspaceRoot.length + 1) : p);
  let s = source.replace(/^file:\/\//, '');
  const bundler = /^(webpack:\/\/[^/]*\/|turbopack:\/\/\/?(\[project\]\/)?)/.exec(s);
  if (bundler) return strip(s.slice(bundler[0].length)).replace(/^\.\//, '').replace(/\?.*$/, '');
  if (s.startsWith('/')) {
    s = strip(s);
    if (s.startsWith('/@fs/')) s = strip(s.slice(4));
    return s.replace(/^\/+/, '').replace(/\?.*$/, '');
  }
  try { s = decodeURIComponent(new URL(s, scriptUrl).pathname); } catch { /* keep as is */ }
  return strip(s).replace(/^\/+/, '').replace(/\?.*$/, '');
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+\.localhost)$/i;
const MAX_FETCH_BYTES = 20 * 1024 * 1024;

/** GET a loopback dev-server URL from the host (scripts and `*.map` files only; never a non-loopback origin). */
export function fetchLoopbackText(url: string, timeoutMs = 2000): Promise<string | null> {
  let u: URL;
  try { u = new URL(url); } catch { return Promise.resolve(null); }
  if (u.protocol !== 'http:' || !LOOPBACK_HOST.test(u.hostname)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port: Number(u.port || 80), path: u.pathname + u.search, headers: { host: u.host }, timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 500) >= 400) { res.resume(); resolve(null); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; if (body.length > MAX_FETCH_BYTES) { req.destroy(); resolve(null); } });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Resolves generated script positions to original sources (§18.3): fetches the script and its `*.map` (or inline
 * `data:` map) from the dev server, caches parsed maps by script hash, and maps to workspace paths.
 */
export class SourceMapResolver {
  private readonly fetchText: (url: string) => Promise<string | null>;
  private readonly workspaceRoot?: string;
  private readonly byHash = new Map<string, ParsedMap | null>();
  private readonly byUrl = new Map<string, Promise<ParsedMap | null>>();

  constructor(opts: { fetchText?: (url: string) => Promise<string | null>; workspaceRoot?: string } = {}) {
    this.fetchText = opts.fetchText ?? ((u) => fetchLoopbackText(u));
    this.workspaceRoot = opts.workspaceRoot;
  }

  /** Forget per-URL script lookups (after a navigation or HMR update); parsed maps stay cached by script hash. */
  reset(): void { this.byUrl.clear(); }

  private mapFor(url: string): Promise<ParsedMap | null> {
    let p = this.byUrl.get(url);
    if (!p) {
      p = (async () => {
        const script = await this.fetchText(url);
        if (script === null) return null;
        const hash = createHash('sha1').update(script).digest('hex');
        if (this.byHash.has(hash)) return this.byHash.get(hash)!;
        const ref = [...script.matchAll(/[#@] sourceMappingURL=(\S+)/g)].at(-1)?.[1];
        let raw: string | null = null;
        if (ref?.startsWith('data:')) {
          const comma = ref.indexOf(',');
          const meta = ref.slice(5, comma);
          raw = meta.includes(';base64') ? Buffer.from(ref.slice(comma + 1), 'base64').toString('utf8') : decodeURIComponent(ref.slice(comma + 1));
        } else raw = await this.fetchText(new URL(ref ?? `${url.replace(/[?#].*$/, '')}.map`, url).href);
        let parsed: ParsedMap | null = null;
        try { parsed = raw ? parseMap(JSON.parse(raw) as RawSourceMap) : null; } catch { parsed = null; }
        this.byHash.set(hash, parsed);
        return parsed;
      })().catch(() => null);
      this.byUrl.set(url, p);
    }
    return p;
  }

  /** Map a 0-based generated position; returns 1-based original `file:line:col`, or null when unmapped. */
  async resolve(url: string, line: number, col: number): Promise<{ file: string; line: number; col: number } | null> {
    const map = await this.mapFor(url);
    const hit = map ? lookup(map, line, col) : null;
    if (!hit || !hit.source) return null;
    return { file: normalizeSource(hit.source, url, this.workspaceRoot), line: hit.line + 1, col: hit.col + 1 };
  }
}

const FILE_LOC = /(?:^|[\s(])((?:\/|\.\/)?[\w@.\-[\]()/]+\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx?|css|scss|sass|less)):(\d+)(?::(\d+))?/;
/** Next.js overlay code-frame header, e.g. `./app/page.tsx (6:16)`; its text may be glued to the preceding sentence. */
const NEXT_LOC = /(\.\/[\w@\-[\]()/.]+?\.(?:[cm]?[jt]sx?|mdx?|css|scss|sass|less)) \((\d+):(\d+)\)/;

/**
 * Structured build error from a framework error overlay's text (§18.2): Vite's `<vite-error-overlay>` (message +
 * `.file`) or the Next.js dev overlay. Returns null for overlay chrome that is not an error.
 */
export function parseOverlay(framework: 'vite' | 'next', data: { message?: string; file?: string; text?: string }, workspaceRoot?: string): Diagnostic | null {
  const text = (data.text ?? '').replace(/\s+/g, ' ').trim();
  if (framework === 'next' && !/Build Error|Failed to compile|Runtime Error|Syntax Error|Module not found|Parsing ecmascript source code failed|Unhandled Runtime Error/i.test(text)) return null;
  const loc = FILE_LOC.exec(data.file ?? '') ?? NEXT_LOC.exec(data.file ?? '') ?? FILE_LOC.exec(text) ?? NEXT_LOC.exec(text) ?? FILE_LOC.exec(data.message ?? '');
  let message = (data.message ?? '').trim().replace(/^(Build Error|Runtime Error|Unhandled Runtime Error|Console Error)\s*/i, '');
  if (!message) {
    const m = /(Parsing ecmascript source code failed|Module not found[^.]*|Expected [^.]+|Unexpected [^.]+|Syntax Error[^.]*|Error: [^.]+)/i.exec(text);
    message = (m?.[1] ?? text).slice(0, 300);
  }
  const file = loc ? normalizeSource(loc[1].startsWith('/') ? loc[1] : `./${loc[1].replace(/^\.\//, '')}`, 'http://x/', workspaceRoot).replace(/^\.\//, '') : undefined;
  return { source: `${framework}-overlay`, severity: 'error', message: message.split('\n')[0].slice(0, 300), ...(file ? { file, line: Number(loc![2]), ...(loc![3] ? { column: Number(loc![3]) } : {}) } : {}), code: 'BUILD_ERROR' };
}

/**
 * Runtime probe injected at document start (§18.2): Web Vitals and performance marks through PerformanceObserver,
 * and framework error overlays (Vite, Next.js) as structured build errors, all reported over the
 * `__helixTelemetry` CDP binding. Dev only: the browser only loads workspace dev servers.
 */
export const PROBE_JS = `(() => {
  if (window.__helixProbe) return; window.__helixProbe = true;
  const send = (m) => { try { window.__helixTelemetry(JSON.stringify(m)); } catch (e) {} };
  const v = { cls: 0, longTasks: 0 };
  let t; const flush = () => { clearTimeout(t); t = setTimeout(() => send(Object.assign({ kind: 'vitals' }, v)), 30); };
  const obs = (type, fn, extra) => { try { new PerformanceObserver((l) => { l.getEntries().forEach(fn); flush(); }).observe(Object.assign({ type, buffered: true }, extra || {})); } catch (e) {} };
  const r1 = (n) => Math.round(n * 10) / 10;
  obs('navigation', (e) => { v.ttfb = r1(e.responseStart); });
  obs('largest-contentful-paint', (e) => { v.lcp = r1(e.startTime); });
  obs('layout-shift', (e) => { if (!e.hadRecentInput) v.cls = Math.round((v.cls + e.value) * 10000) / 10000; });
  obs('event', (e) => { if (e.interactionId) v.inp = Math.max(v.inp || 0, Math.round(e.duration)); }, { durationThreshold: 16 });
  obs('first-input', (e) => { v.inp = Math.max(v.inp || 0, Math.round(e.duration)); });
  obs('longtask', () => { v.longTasks++; });
  obs('mark', (e) => send({ kind: 'mark', name: e.name, startTime: r1(e.startTime) }));
  obs('measure', (e) => send({ kind: 'measure', name: e.name, startTime: r1(e.startTime), duration: r1(e.duration) }));
  const last = { vite: '', next: '' };
  const txt = (n) => (n ? (n.textContent || '') : '').replace(/\\s+/g, ' ').trim();
  const scan = () => {
    const found = { vite: null, next: null };
    const vo = document.querySelector('vite-error-overlay');
    if (vo && vo.shadowRoot) { const r = vo.shadowRoot; found.vite = { message: txt(r.querySelector('.message-body')) || txt(r.querySelector('.message')), file: txt(r.querySelector('.file')), text: txt(r).slice(0, 4000) }; }
    for (const p of document.querySelectorAll('nextjs-portal')) {
      const r = p.shadowRoot; if (!r) continue;
      const dialog = r.querySelector('[data-nextjs-dialog], [data-nextjs-dialog-content], [role="dialog"]');
      if (!dialog) continue;
      const head = r.querySelector('#nextjs__container_errors_desc, [data-nextjs-dialog-header], .nextjs__container_errors_desc');
      const file = r.querySelector('[data-with-open-in-editor-link], [data-nextjs-codeframe] a, .code-frame-link, [data-nextjs-terminal] a');
      found.next = { message: txt(head), file: txt(file), text: txt(dialog).slice(0, 4000) };
    }
    for (const k of ['vite', 'next']) {
      const sig = found[k] ? JSON.stringify(found[k]) : '';
      if (sig === last[k]) continue;
      last[k] = sig;
      send(found[k] ? Object.assign({ kind: 'overlay', framework: k }, found[k]) : { kind: 'overlay_cleared', framework: k });
    }
  };
  const start = () => { scan(); new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true }); setInterval(scan, 150); };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})()`;

interface RawFrame { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number }

/**
 * Per-tab telemetry collector (F-PRV-3): attaches to a page's CDP session, injects the probe, source-maps
 * uncaught exceptions, dedups them, tracks Web Vitals, marks and build status, and calls `onProblems` with the
 * tab's current problem list whenever it changes (exceptions since the last navigation plus active overlays).
 */
export class TelemetryCollector {
  readonly vitals: WebVitals = {};
  readonly marks: PerfMark[] = [];
  readonly exceptions: BrowserProblem[] = [];
  private readonly buildErrors = new Map<'vite' | 'next', BrowserProblem>();
  private readonly cdp: CdpLike;
  private readonly resolver: SourceMapResolver;
  private readonly onProblems?: (problems: BrowserProblem[], url: string) => void;
  private readonly workspaceRoot?: string;
  private url = '';
  private pending: Promise<unknown> = Promise.resolve();

  constructor(cdp: CdpLike, opts: { resolver?: SourceMapResolver; workspaceRoot?: string; onProblems?: (problems: BrowserProblem[], url: string) => void } = {}) {
    this.cdp = cdp;
    this.workspaceRoot = opts.workspaceRoot;
    this.resolver = opts.resolver ?? new SourceMapResolver({ workspaceRoot: opts.workspaceRoot });
    this.onProblems = opts.onProblems;
    cdp.on('Runtime.exceptionThrown', (p) => { this.pending = this.onException(p.exceptionDetails as Record<string, unknown>); });
    cdp.on('Runtime.bindingCalled', (p) => { if (p.name === '__helixTelemetry') this.onProbe(String(p.payload)); });
    cdp.on('Page.frameNavigated', (p) => {
      const f = p.frame as { parentId?: string; url: string };
      if (f.parentId) return;
      this.url = f.url;
      this.resolver.reset();
      this.exceptions.length = 0;
      // A reloaded page that still fails re-renders its overlay, and the fresh probe reports it again.
      this.buildErrors.clear();
      this.marks.length = 0;
      for (const k of Object.keys(this.vitals)) delete (this.vitals as Record<string, unknown>)[k];
      this.emit();
    });
  }

  /** Register the binding and the document-start probe; applies to the next navigation. */
  async install(): Promise<void> {
    await this.cdp.send('Runtime.addBinding', { name: '__helixTelemetry' });
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_JS });
    await this.cdp.send('Performance.enable').catch(() => undefined);
  }

  /** Resolves once the most recent exception has been source-mapped and reported. */
  idle(): Promise<unknown> { return this.pending; }

  get build(): { status: 'ok' | 'error'; errors: BrowserProblem[] } {
    const errors = [...this.buildErrors.values()];
    return { status: errors.length ? 'error' : 'ok', errors };
  }

  problems(): BrowserProblem[] { return [...this.buildErrors.values(), ...this.exceptions]; }

  /** CDP `Performance.getMetrics` (JS heap, layout and script time) merged with the probe's Web Vitals. */
  async metrics(): Promise<WebVitals & Record<string, number>> {
    const r = await this.cdp.send<{ metrics: Array<{ name: string; value: number }> }>('Performance.getMetrics').catch(() => ({ metrics: [] }));
    const out: Record<string, number> = {};
    for (const m of r.metrics) if (['JSHeapUsedSize', 'LayoutDuration', 'ScriptDuration', 'TaskDuration', 'Nodes'].includes(m.name)) out[m.name] = m.value;
    return { ...out, ...this.vitals };
  }

  private emit(): void { this.onProblems?.(this.problems(), this.url); }

  private async onException(d: Record<string, unknown>): Promise<void> {
    const details = d as { text?: string; exception?: { description?: string }; url?: string; lineNumber?: number; columnNumber?: number; stackTrace?: { callFrames: RawFrame[] } };
    const raw: RawFrame[] = details.stackTrace?.callFrames?.length ? details.stackTrace.callFrames : details.url ? [{ url: details.url, lineNumber: details.lineNumber, columnNumber: details.columnNumber }] : [];
    const stack: StackFrame[] = await Promise.all(raw.slice(0, 12).map(async (f) => {
      const line = f.lineNumber ?? 0, col = f.columnNumber ?? 0, url = f.url ?? '';
      const hit = url ? await this.resolver.resolve(url, line, col).catch(() => null) : null;
      return hit ? { fn: f.functionName ?? '', file: hit.file, line: hit.line, col: hit.col, mapped: true } : { fn: f.functionName ?? '', file: url, line: line + 1, col: col + 1, mapped: false };
    }));
    const top = stack.find((f) => f.mapped && !f.file.includes('node_modules/')) ?? stack.find((f) => f.mapped) ?? stack[0];
    const message = (details.exception?.description ?? details.text ?? 'Uncaught exception').split('\n')[0].slice(0, 300);
    const same = this.exceptions.find((e) => e.message === message && e.file === top?.file && e.line === top?.line);
    if (same) same.count++;
    else this.exceptions.push({ kind: 'exception', source: 'browser', severity: 'error', message, ...(top ? { file: top.file, line: top.line, column: top.col } : {}), detail: stack.slice(0, 6).map((f) => `at ${f.fn || '<anonymous>'} (${f.file}:${f.line}:${f.col})`).join('\n'), url: this.url, count: 1, stack, firstSeen: Date.now() });
    this.emit();
  }

  private onProbe(payload: string): void {
    let m: Record<string, unknown>;
    try { m = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    if (m.kind === 'vitals') {
      for (const k of ['lcp', 'cls', 'inp', 'ttfb', 'longTasks'] as const) if (typeof m[k] === 'number') this.vitals[k] = m[k] as number;
    } else if (m.kind === 'mark' || m.kind === 'measure') {
      if (this.marks.length < 500) this.marks.push({ kind: m.kind, name: String(m.name).slice(0, 200), startTime: Number(m.startTime), ...(m.kind === 'measure' ? { duration: Number(m.duration) } : {}) });
    } else if (m.kind === 'overlay' && (m.framework === 'vite' || m.framework === 'next')) {
      const d = parseOverlay(m.framework, { message: m.message as string, file: m.file as string, text: m.text as string }, this.workspaceRoot);
      if (d) this.buildErrors.set(m.framework, { ...d, kind: 'build', url: this.url, count: 1, firstSeen: Date.now() });
      else this.buildErrors.delete(m.framework);
      this.emit();
    } else if (m.kind === 'overlay_cleared' && (m.framework === 'vite' || m.framework === 'next')) {
      if (this.buildErrors.delete(m.framework)) this.emit();
    }
  }
}
