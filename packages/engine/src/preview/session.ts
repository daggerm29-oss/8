import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prefixedId } from '../util/ids.ts';
import { phashDistance, phashPng } from './phash.ts';
import { diffSnapshots, flatten, pruneAxTree, redactUrl, type A11yNode, type ConsoleEntry, type EnvironmentSnapshot, type NetEvent, type RawAx } from './browser.ts';

/** The CDP surface a page session needs (one page target). */
export interface CdpLike {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  on(method: string, fn: (params: Record<string, unknown>) => void): () => void;
}

export type WaitCondition =
  | { ref: string; state: 'visible' | 'hidden' | 'enabled' }
  | { text: string }
  | { networkIdleMs: number }
  | { url: string }
  | { hmr: true };

export type AssertKind = 'visible' | 'text' | 'count' | 'status' | 'no_console_errors' | 'a11y';

/** Structured assertion record (§18.5) kept as verification evidence (§5.6). */
export interface AssertionRecord { kind: AssertKind; target?: string; expected?: unknown; actual: unknown; pass: boolean }

/** One step of a recorded flow: semantic (role + accessible name), not coordinates (§18.5 recording). */
export interface RecordedStep { action: 'navigate' | 'click' | 'fill' | 'select' | 'press'; url?: string; role?: string; name?: string; value?: string; key?: string }

export type BrowserAction =
  | { action: 'navigate'; url: string }
  | { action: 'click' | 'hover'; ref: string }
  | { action: 'fill'; ref: string; value: string }
  | { action: 'select'; ref: string; value: string }
  | { action: 'press'; key: string; ref?: string }
  | { action: 'scroll'; ref?: string; dy?: number }
  | { action: 'wait_for'; condition: WaitCondition; timeoutMs?: number }
  | { action: 'assert'; kind: AssertKind; target?: string; expected?: unknown }
  | { action: 'screenshot'; region?: { ref: string } | { x: number; y: number; w: number; h: number } }
  | { action: 'eval'; expression: string }
  | { action: 'record_start' }
  | { action: 'record_stop' }
  | { action: 'replay'; steps: RecordedStep[] };

export type ActionResult =
  | { status: 'ok'; action: BrowserAction['action']; snapshot?: EnvironmentSnapshot; assertion?: AssertionRecord; screenshot?: { path: string; bytes: number; w: number; h: number }; value?: unknown; recording?: { steps: RecordedStep[]; spec: string }; replayed?: number }
  | { status: 'error'; action: BrowserAction['action']; code: 'STALE_REF' | 'TIMEOUT' | 'EVAL_ERROR' | 'NO_OPTION' | 'REPLAY_TARGET_MISSING' | 'BAD_ARGS'; message: string; ref?: string; freshSnapshot?: EnvironmentSnapshot; assertion?: AssertionRecord };

const SLOW_MS = 1000;
const SETTLE_MS = 400;
/** Width of the downscaled viewport capture hashed on every snapshot, and the pHash change θ that attaches an image on visual tasks. */
const PHASH_CAPTURE_W = 128;
const PHASH_THETA = 0.1;

/** Build status source for snapshots (the tab's telemetry overlay detector, F-PRV-3). */
export interface BuildState { status: 'ok' | 'compiling' | 'error'; errors?: Array<{ source: string; message: string; file?: string; line?: number }> }
const HMR_LOG = /\[vite\] hot updated|\[HMR\] Updated modules|\[Fast Refresh\] done|\[HMR\] App is up to date/i;
const NAMED_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'tab', 'switch', 'slider', 'spinbutton', 'img', 'image']);

interface Key { key: string; code: string; vk: number; text?: string }
const KEYS: Record<string, Key> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, Tab: { key: 'Tab', code: 'Tab', vk: 9 }, Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 }, Delete: { key: 'Delete', code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }, ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 }, End: { key: 'End', code: 'End', vk: 35 }, PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 }, PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
};
function keyFor(name: string): Key | null {
  if (KEYS[name]) return KEYS[name];
  if ([...name].length !== 1) return null;
  const up = name.toUpperCase();
  return { key: name, code: /[A-Z]/.test(up) ? `Key${up}` : /\d/.test(name) ? `Digit${name}` : '', vk: up.charCodeAt(0), text: name };
}

/**
 * In-page recorder (§18.5): captures user clicks, value changes and keys on a preview tab as semantic steps
 * (implicit ARIA role + accessible name) and reports them through the `__helixRec` CDP binding.
 */
const RECORDER_JS = `(() => {
  if (window.__helixRecInstalled) return; window.__helixRecInstalled = true;
  const implicit = (el) => {
    const t = el.tagName.toLowerCase(), type = (el.getAttribute('type') || 'text').toLowerCase();
    if (el.getAttribute('role')) return el.getAttribute('role');
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'a' && el.hasAttribute('href')) return 'link';
    if (t === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') return ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox' })[type] || 'textbox';
    return null;
  };
  const text = (n) => (n ? (n.innerText || n.textContent || '') : '').replace(/\\s+/g, ' ').trim();
  const name = (el) => {
    const a = el.getAttribute('aria-label'); if (a) return a.trim();
    const by = el.getAttribute('aria-labelledby'); if (by) return by.split(/\\s+/).map((id) => text(document.getElementById(id))).join(' ').trim();
    if (el.labels && el.labels.length) { const l = el.labels[0].cloneNode(true); l.querySelectorAll('input, select, textarea, button').forEach((c) => c.remove()); return text(l) || text(el.labels[0]); }
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return el.value;
    return (el.getAttribute('alt') || el.getAttribute('title') || (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) ? el.getAttribute('placeholder') || '' : text(el))).trim();
  };
  const target = (e) => { for (let el = e.target; el && el.nodeType === 1; el = el.parentElement) { const r = implicit(el); if (r) return { el, role: r }; } return null; };
  const send = (step) => { if (!window.__helixRecOff) window.__helixRec(JSON.stringify(step)); };
  const VALUE_ROLES = ['textbox', 'searchbox', 'spinbutton', 'slider'];
  const recorded = new WeakMap();
  const fill = (t) => { if (recorded.get(t.el) === t.el.value) return; recorded.set(t.el, t.el.value); send({ action: 'fill', role: t.role, name: name(t.el), value: t.el.value }); };
  document.addEventListener('input', (e) => { const t = target(e); if (t) recorded.delete(t.el); }, true);
  // detail 0 = click synthesized by the keyboard (Enter/Space activation, implicit form submit); the key itself is recorded.
  document.addEventListener('click', (e) => { const t = target(e); if (!t || e.detail === 0 || VALUE_ROLES.includes(t.role) || ['combobox', 'listbox'].includes(t.role)) return; send({ action: 'click', role: t.role, name: name(t.el) }); }, true);
  document.addEventListener('change', (e) => { const t = target(e); if (!t) return;
    if (t.role === 'combobox' || t.role === 'listbox') { const o = t.el.selectedOptions[0]; send({ action: 'select', role: t.role, name: name(t.el), value: o ? o.label : t.el.value }); }
    else if (VALUE_ROLES.includes(t.role)) fill(t); }, true);
  document.addEventListener('keydown', (e) => { if (!['Enter', 'Escape', 'Tab', ' '].includes(e.key)) return; const t = target(e);
    if (t && VALUE_ROLES.includes(t.role)) fill(t);
    if (e.key === ' ' && (!t || VALUE_ROLES.includes(t.role))) return;
    send({ action: 'press', key: e.key === ' ' ? 'Space' : e.key, ...(t ? { role: t.role, name: name(t.el) } : {}) }); }, true);
})()`;

const q = (s: string) => JSON.stringify(s);

/** Compile a recorded flow to a Playwright test using role-based locators (§18.5); the test becomes a task gate. */
export function compileToPlaywright(steps: RecordedStep[], title = 'recorded flow'): string {
  const loc = (s: RecordedStep) => `page.getByRole(${q(s.role ?? 'generic')}${s.name ? `, { name: ${q(s.name)}, exact: true }` : ''})`;
  const lines = steps.map((s) => {
    switch (s.action) {
      case 'navigate': return `  await page.goto(${q(s.url ?? '/')});`;
      case 'click': return `  await ${loc(s)}.click();`;
      case 'fill': return `  await ${loc(s)}.fill(${q(s.value ?? '')});`;
      case 'select': return `  await ${loc(s)}.selectOption({ label: ${q(s.value ?? '')} });`;
      case 'press': return s.role ? `  await ${loc(s)}.press(${q(s.key ?? 'Enter')});` : `  await page.keyboard.press(${q(s.key ?? 'Enter')});`;
    }
  });
  return `import { test } from '@playwright/test';\n\ntest(${q(title)}, async ({ page }) => {\n${lines.join('\n')}\n});\n`;
}

type Collected = Omit<ConsoleEntry, 'count'>;

/**
 * One preview tab driven over CDP (F-PRV-3/4/5, §18.3–§18.5): a persistent telemetry collector, Environment
 * Snapshots with stable refs, and automation tools that address those refs. Every action re-derives refs from
 * the live accessibility tree, so a ref that no longer exists fails deterministically with `STALE_REF` and a
 * fresh snapshot instead of acting on the wrong element.
 */
export class PageSession {
  private readonly cdp: CdpLike;
  private readonly outDir: string;
  private readonly build?: () => BuildState;
  private console: Collected[] = [];
  private navConsole: Collected[] = [];
  private requests = new Map<string, NetEvent & { t0: number; done: boolean; doneAt?: number }>();
  private lastNetActivity = Date.now();
  private hmrCount = 0;
  private documentStatus?: number;
  private prev?: EnvironmentSnapshot;
  private seq = 0;
  private recording: RecordedStep[] | null = null;
  private recorderScript?: string;
  private bindingAdded = false;
  readonly assertions: AssertionRecord[] = [];

  constructor(cdp: CdpLike, opts: { outDir: string; build?: () => BuildState }) {
    this.cdp = cdp;
    this.outDir = opts.outDir;
    this.build = opts.build;
    const push = (e: Collected) => { this.console.push(e); this.navConsole.push(e); if (HMR_LOG.test(e.text)) this.hmrCount++; };
    cdp.on('Network.requestWillBeSent', (p) => {
      const r = p.request as { method: string; url: string };
      this.lastNetActivity = Date.now();
      if (r.url.startsWith('data:')) return;
      this.requests.set(String(p.requestId), { method: r.method, url: redactUrl(r.url), type: p.type as string | undefined, t0: Number(p.timestamp), done: false });
    });
    cdp.on('Network.responseReceived', (p) => {
      const q2 = this.requests.get(String(p.requestId));
      const status = (p.response as { status: number }).status;
      if (p.type === 'Document') this.documentStatus = status;
      if (q2) { q2.status = status; q2.type = (p.type as string | undefined) ?? q2.type; }
    });
    const finish = (p: Record<string, unknown>, failed?: string) => {
      this.lastNetActivity = Date.now();
      const q2 = this.requests.get(String(p.requestId));
      if (!q2) return;
      q2.done = true; q2.doneAt = Date.now(); q2.ms = Math.round((Number(p.timestamp) - q2.t0) * 1000);
      if (failed !== undefined) q2.failed = failed;
    };
    cdp.on('Network.loadingFinished', (p) => finish(p));
    cdp.on('Network.loadingFailed', (p) => finish(p, String(p.errorText ?? 'failed')));
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const args = (p.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      push({ level: String(p.type), text: args.map((a) => (a.value !== undefined ? String(a.value) : a.description ?? '')).join(' '), source: 'console' });
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails as { text?: string; exception?: { description?: string }; url?: string; lineNumber?: number };
      push({ level: 'error', text: d.exception?.description ?? d.text ?? 'exception', source: 'exception', url: d.url, line: d.lineNumber });
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = p.entry as { level: string; text: string; url?: string; lineNumber?: number };
      push({ level: e.level, text: e.text, source: 'log', url: e.url, line: e.lineNumber });
    });
    cdp.on('Runtime.bindingCalled', (p) => {
      if (p.name !== '__helixRec' || !this.recording) return;
      try { this.recording.push(JSON.parse(String(p.payload)) as RecordedStep); } catch { /* malformed payload from the page */ }
    });
  }

  private async evaluate<T>(expression: string): Promise<T> {
    const r = await this.cdp.send<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'evaluation failed');
    return r.result.value as T;
  }

  /** Wait until the document is complete and the network has been quiet briefly (after a navigation or an action). */
  private async settle(ms = 120, timeoutMs = 5000): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = await this.evaluate<string>('document.readyState').catch(() => 'loading');
      if (ready === 'complete' && this.pending() === 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private pending(): number { return [...this.requests.values()].filter((r) => !r.done).length; }

  /** Navigate the tab and wait for load plus a short settle. */
  async navigate(url: string, timeoutMs = 15_000): Promise<'loaded' | 'timeout'> {
    let loaded!: () => void;
    const onLoad = new Promise<void>((r) => { loaded = r; });
    const off = this.cdp.on('Page.loadEventFired', () => loaded());
    this.navConsole = [];
    this.documentStatus = undefined;
    try {
      await this.cdp.send('Page.navigate', { url });
      let timer: NodeJS.Timeout | undefined;
      const status = await Promise.race([onLoad.then(() => 'loaded' as const), new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), timeoutMs); })]);
      clearTimeout(timer);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      return status;
    } finally { off(); }
  }

  private async axTree(): Promise<{ raw: RawAx[]; tree: A11yNode[]; focused?: string; nodes: Map<string, number> }> {
    const ax = await this.cdp.send<{ nodes: RawAx[] }>('Accessibility.getFullAXTree');
    return { raw: ax.nodes, ...pruneAxTree(ax.nodes) };
  }

  /**
   * Environment Snapshot of the current page (F-PRV-4): pruned AX tree with stable refs plus console errors and
   * failed/slow requests collected since the previous snapshot of this tab, and a ref-level diff against it.
   */
  async snapshot(opts: { visual?: boolean; visualTask?: boolean } = {}): Promise<EnvironmentSnapshot> {
    const { tree, focused } = await this.axTree();
    const page = await this.evaluate<{ url: string; title: string; w: number; h: number; y: number; maxY: number; text: string }>(
      '({ url: location.href, title: document.title, w: innerWidth, h: innerHeight, y: Math.round(scrollY), maxY: Math.max(0, document.documentElement.scrollHeight - innerHeight), text: document.body ? document.body.innerText : "" })');
    const thumb = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: page.y, width: Math.max(1, page.w), height: Math.max(1, page.h), scale: Math.min(1, PHASH_CAPTURE_W / Math.max(1, page.w)) } });
    const phash = phashPng(Buffer.from(thumb.data, 'base64'));
    const changedFromPrev = this.prev ? phashDistance(this.prev.visual.phash, phash) : 1;
    let imageRef: EnvironmentSnapshot['visual']['imageRef'];
    if (opts.visual || (opts.visualTask && changedFromPrev > PHASH_THETA)) {
      const shot = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(shot.data, 'base64');
      mkdirSync(this.outDir, { recursive: true });
      const path = join(this.outDir, `snapshot-${this.seq + 1}-${phash}.png`);
      writeFileSync(path, buf);
      imageRef = { path, w: page.w, h: page.h, bytes: buf.length };
    }
    const b = this.build?.();
    const build: EnvironmentSnapshot['build'] = b && b.status !== 'ok'
      ? { status: b.status, ...(b.errors?.length ? { errors: b.errors.slice(0, 5).map((e) => ({ source: e.source, message: e.message, ...(e.file ? { file: e.file } : {}), ...(e.line !== undefined ? { line: e.line } : {}) })) } : {}) }
      : { status: 'ok' };
    const deduped: ConsoleEntry[] = [];
    for (const e of this.console) {
      const same = deduped.find((d) => d.level === e.level && d.text === e.text && d.source === e.source);
      if (same) same.count++; else deduped.push({ ...e, count: 1 });
    }
    const reqs = [...this.requests.values()].map(({ t0: _t, done: _d, doneAt: _a, ...n }) => n);
    const snap: EnvironmentSnapshot = {
      v: 1, seq: ++this.seq, at: new Date().toISOString(),
      page: { url: page.url, title: page.title, viewport: { w: page.w, h: page.h }, scroll: { y: page.y, maxY: page.maxY } },
      build,
      ui: { tree, textDigest: createHash('sha1').update(page.text).digest('hex').slice(0, 12), ...(focused ? { focused } : {}) },
      visual: { phash, changedFromPrev, ...(imageRef ? { imageRef } : {}) },
      console: { newErrors: deduped.filter((e) => e.level === 'error'), newWarnings: deduped.filter((e) => e.level === 'warning' || e.level === 'warn').reduce((n, e) => n + e.count, 0) },
      network: { failed: reqs.filter((n) => n.failed || (n.status ?? 0) >= 400), slow: reqs.filter((n) => !n.failed && (n.ms ?? 0) > SLOW_MS), pending: this.pending() },
    };
    if (this.prev) snap.diff = diffSnapshots(this.prev, snap);
    this.prev = snap;
    this.console = [];
    for (const [id, r] of this.requests) if (r.done) this.requests.delete(id);
    return snap;
  }

  /** Resolve a ref against the live tree; a ref that is gone yields the deterministic STALE_REF error. */
  private async resolve(action: BrowserAction['action'], ref: string): Promise<{ backendNodeId: number } | Extract<ActionResult, { status: 'error' }>> {
    const id = (await this.axTree()).nodes.get(ref);
    if (id !== undefined) return { backendNodeId: id };
    return { status: 'error', action, code: 'STALE_REF', ref, message: `${ref} is not in the current page (stale ref); use a ref from the fresh snapshot`, freshSnapshot: await this.snapshot() };
  }

  private async center(backendNodeId: number): Promise<{ x: number; y: number; box: { x: number; y: number; w: number; h: number } }> {
    await this.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
    const { model } = await this.cdp.send<{ model: { border: number[]; width: number; height: number } }>('DOM.getBoxModel', { backendNodeId });
    const xs = [model.border[0], model.border[2], model.border[4], model.border[6]];
    const ys = [model.border[1], model.border[3], model.border[5], model.border[7]];
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, box: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y } };
  }

  private async callOn<T>(backendNodeId: number, fn: string, args: unknown[] = []): Promise<T> {
    const { object } = await this.cdp.send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId });
    const r = await this.cdp.send<{ result: { value?: T }; exceptionDetails?: { text?: string } }>('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? 'call failed');
    return r.result.value as T;
  }

  private async key(k: Key): Promise<void> {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  private async conditionMet(c: WaitCondition, since: { hmr: number }): Promise<boolean> {
    if ('ref' in c) {
      const { tree, nodes } = await this.axTree();
      if (c.state === 'hidden') return !nodes.has(c.ref);
      const node = flatten(tree).get(c.ref);
      return !!node && (c.state === 'visible' || !(node.state ?? []).includes('disabled'));
    }
    if ('text' in c) return (await this.evaluate<string>('document.body ? document.body.innerText : ""')).includes(c.text);
    if ('networkIdleMs' in c) return this.pending() === 0 && Date.now() - this.lastNetActivity >= c.networkIdleMs;
    if ('url' in c) return new RegExp(c.url).test(await this.evaluate<string>('location.href'));
    return this.hmrCount > since.hmr;
  }

  private async assert(kind: AssertKind, target: string | undefined, expected: unknown): Promise<AssertionRecord> {
    const rec = (actual: unknown, pass: boolean): AssertionRecord => ({ kind, ...(target !== undefined ? { target } : {}), ...(expected !== undefined ? { expected } : {}), actual, pass });
    switch (kind) {
      case 'visible': { const n = target ? flatten((await this.axTree()).tree).get(target) : undefined; return rec(n ? 'visible' : 'absent', !!n); }
      case 'text': {
        const want = String(expected ?? '');
        if (target) { const n = flatten((await this.axTree()).tree).get(target); const actual = n ? `${n.name ?? ''} ${n.value ?? ''}`.trim() : null; return rec(actual, actual !== null && actual.includes(want)); }
        const body = await this.evaluate<string>('document.body ? document.body.innerText : ""');
        const at = body.indexOf(want);
        return rec(at >= 0 ? body.slice(Math.max(0, at - 20), at + want.length + 20) : body.slice(0, 120), at >= 0);
      }
      case 'count': {
        const m = /^(\S+)(?:\s+"(.*)")?$/.exec(target ?? '');
        const nodes = [...flatten((await this.axTree()).tree).values()].filter((n) => m && n.role === m[1] && (m[2] === undefined || n.name === m[2]));
        return rec(nodes.length, nodes.length === Number(expected));
      }
      case 'status': return rec(this.documentStatus ?? null, this.documentStatus === Number(expected ?? 200));
      case 'no_console_errors': { const errors = this.navConsole.filter((e) => e.level === 'error').map((e) => e.text.slice(0, 200)); return rec(errors, errors.length === 0); }
      case 'a11y': {
        const { raw, nodes } = await this.axTree();
        const scope = target ? nodes.get(target) : undefined;
        const unnamed = raw.filter((n) => !n.ignored && NAMED_ROLES.has(String(n.role?.value ?? '')) && !String(n.name?.value ?? '').trim() && (scope === undefined || n.backendDOMNodeId === scope))
          .map((n) => `${n.role?.value} without an accessible name`);
        return rec(unnamed, unnamed.length === 0);
      }
    }
  }

  private async findByRoleName(role: string | undefined, name: string | undefined): Promise<string | undefined> {
    const all = [...flatten((await this.axTree()).tree).values()].filter((n) => n.role === role);
    return (all.find((n) => (n.name ?? '') === (name ?? '')) ?? all.find((n) => !!name && (n.name ?? '').startsWith(name)))?.ref;
  }

  private async startRecording(): Promise<void> {
    if (!this.bindingAdded) { await this.cdp.send('Runtime.addBinding', { name: '__helixRec' }); this.bindingAdded = true; }
    const { identifier } = await this.cdp.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER_JS });
    this.recorderScript = identifier;
    this.recording = [{ action: 'navigate', url: await this.evaluate<string>('location.href') }];
    await this.evaluate(`window.__helixRecOff = false; ${RECORDER_JS}`);
  }

  private async stopRecording(): Promise<RecordedStep[]> {
    await new Promise((r) => setTimeout(r, 50));
    const steps = this.recording ?? [];
    this.recording = null;
    if (this.recorderScript) await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.recorderScript }).catch(() => {});
    this.recorderScript = undefined;
    await this.evaluate('window.__helixRecOff = true').catch(() => {});
    return steps;
  }

  /** Run one automation tool (F-PRV-5, §18.5). Interaction tools return the post-action snapshot (diff mode). */
  async act(a: BrowserAction): Promise<ActionResult> {
    const ok = async (extra: Partial<Extract<ActionResult, { status: 'ok' }>> = {}, snap = true): Promise<ActionResult> => {
      if (snap) await this.settle();
      return { status: 'ok', action: a.action, ...(snap ? { snapshot: await this.snapshot() } : {}), ...extra };
    };
    switch (a.action) {
      case 'navigate': await this.navigate(a.url); return ok();
      case 'click': case 'hover': {
        const r = await this.resolve(a.action, a.ref); if ('status' in r) return r;
        const { x, y } = await this.center(r.backendNodeId);
        await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        if (a.action === 'click') {
          await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
          await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        }
        return ok();
      }
      case 'fill': {
        const r = await this.resolve(a.action, a.ref); if ('status' in r) return r;
        await this.center(r.backendNodeId);
        await this.cdp.send('DOM.focus', { backendNodeId: r.backendNodeId });
        await this.callOn(r.backendNodeId, 'function () { if (typeof this.select === "function") this.select(); else { const g = getSelection(), n = document.createRange(); n.selectNodeContents(this); g.removeAllRanges(); g.addRange(n); } }');
        if (a.value) await this.cdp.send('Input.insertText', { text: a.value }); else await this.key(KEYS.Delete);
        await this.callOn(r.backendNodeId, 'function () { this.dispatchEvent(new Event("change", { bubbles: true })); }');
        return ok();
      }
      case 'select': {
        const r = await this.resolve(a.action, a.ref); if ('status' in r) return r;
        const res = await this.callOn<{ ok: boolean; options?: string[] }>(r.backendNodeId, `function (v) {
          if (!this.options) return { ok: false, options: [] };
          const o = [...this.options].find((o) => o.value === v || o.label === v || o.text.trim() === v);
          if (!o) return { ok: false, options: [...this.options].map((o) => o.label) };
          this.value = o.value; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        }`, [a.value]);
        if (!res.ok) return { status: 'error', action: a.action, code: 'NO_OPTION', ref: a.ref, message: `no option "${a.value}" (options: ${(res.options ?? []).join(', ') || 'none — not a select'})` };
        return ok();
      }
      case 'press': {
        const k = keyFor(a.key);
        if (!k) return { status: 'error', action: a.action, code: 'BAD_ARGS', message: `unknown key "${a.key}" (use a single character or one of ${Object.keys(KEYS).join(', ')})` };
        if (a.ref) { const r = await this.resolve(a.action, a.ref); if ('status' in r) return r; await this.cdp.send('DOM.focus', { backendNodeId: r.backendNodeId }); }
        await this.key(k);
        return ok();
      }
      case 'scroll': {
        if (a.ref) { const r = await this.resolve(a.action, a.ref); if ('status' in r) return r; await this.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: r.backendNodeId }); }
        else await this.evaluate(`window.scrollBy(0, ${Number(a.dy ?? 600)})`);
        return ok();
      }
      case 'wait_for': {
        const since = { hmr: this.hmrCount };
        const deadline = Date.now() + (a.timeoutMs ?? 5000);
        while (Date.now() < deadline) {
          if (await this.conditionMet(a.condition, since)) return ok({}, true);
          await new Promise((r) => setTimeout(r, 50));
        }
        return { status: 'error', action: a.action, code: 'TIMEOUT', message: `condition not met within ${a.timeoutMs ?? 5000} ms: ${JSON.stringify(a.condition)}`, freshSnapshot: await this.snapshot() };
      }
      case 'assert': {
        if (a.target?.startsWith('@e') && a.kind !== 'count') {
          const r = await this.resolve(a.action, a.target);
          if ('status' in r && a.kind !== 'visible') return r;
        }
        const assertion = await this.assert(a.kind, a.target, a.expected);
        this.assertions.push(assertion);
        return { status: 'ok', action: a.action, assertion };
      }
      case 'screenshot': {
        let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
        if (a.region && 'ref' in a.region) {
          const r = await this.resolve(a.action, a.region.ref); if ('status' in r) return r;
          const { box } = await this.center(r.backendNodeId);
          const scroll = await this.evaluate<{ x: number; y: number }>('({ x: scrollX, y: scrollY })');
          clip = { x: box.x + scroll.x, y: box.y + scroll.y, width: box.w, height: box.h, scale: 1 };
        } else if (a.region) {
          const g = a.region as { x: number; y: number; w: number; h: number };
          clip = { x: g.x, y: g.y, width: g.w, height: g.h, scale: 1 };
        }
        const shot = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) });
        const buf = Buffer.from(shot.data, 'base64');
        mkdirSync(this.outDir, { recursive: true });
        const path = join(this.outDir, `${prefixedId('shot')}.png`);
        writeFileSync(path, buf);
        return { status: 'ok', action: a.action, screenshot: { path, bytes: buf.length, w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) } };
      }
      case 'eval': {
        try { return { status: 'ok', action: a.action, value: await this.evaluate(a.expression) }; }
        catch (e) { return { status: 'error', action: a.action, code: 'EVAL_ERROR', message: (e as Error).message.slice(0, 500) }; }
      }
      case 'record_start': await this.startRecording(); return { status: 'ok', action: a.action };
      case 'record_stop': { const steps = await this.stopRecording(); return { status: 'ok', action: a.action, recording: { steps, spec: compileToPlaywright(steps) } }; }
      case 'replay': {
        for (const [i, s] of a.steps.entries()) {
          if (s.action === 'navigate') { await this.navigate(s.url ?? 'about:blank'); continue; }
          let ref: string | undefined;
          if (s.role) {
            ref = await this.findByRoleName(s.role, s.name);
            if (!ref) return { status: 'error', action: a.action, code: 'REPLAY_TARGET_MISSING', message: `step ${i + 1}: no ${s.role} named "${s.name ?? ''}" on the page`, freshSnapshot: await this.snapshot() };
          }
          const step: BrowserAction | null = s.action === 'click' ? { action: 'click', ref: ref! } : s.action === 'fill' ? { action: 'fill', ref: ref!, value: s.value ?? '' }
            : s.action === 'select' ? { action: 'select', ref: ref!, value: s.value ?? '' } : { action: 'press', key: s.key ?? 'Enter', ...(ref ? { ref } : {}) };
          const r = await this.act(step);
          if (r.status === 'error') return { ...r, action: a.action, message: `step ${i + 1}: ${r.message}` };
        }
        return ok({ replayed: a.steps.length });
      }
    }
  }
}
