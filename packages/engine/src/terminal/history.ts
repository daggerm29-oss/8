/**
 * Terminal history (F-TRM-1, architecture §19.2–19.3). Agent and user terminals are separate PTYs:
 * users can watch an agent terminal, interrupt it, or take it over; the agent can never type into a
 * user terminal and reads one only when policy allows. Each finished shell command is captured via a
 * bash PROMPT_COMMAND hook (OSC 633 marker, like VS Code shell integration) and stored with its exit
 * code, cwd and output tail in SQLite, full-text searchable.
 */
import type { Db } from '../storage/db.ts';
import { prefixedId } from '../util/ids.ts';

export type TerminalKind = 'agent' | 'user';
export type Writer = 'agent' | 'user';

export interface TerminalCommand {
  id: number; ws: string; terminal: string; kind: TerminalKind; label: string;
  command: string; exitCode: number | null; cwd: string | null; startedAt: string; endedAt: string; output: string;
}

interface PtyHandle { write(data: string): void; kill(): void }
interface PtyHost {
  pty(opts: { cols?: number; rows?: number; cwd?: string; shellInit?: string; onData: (d: string) => void; onExit: (c: number | null) => void }): PtyHandle;
}

export class TerminalWriteDenied extends Error {
  override name = 'TerminalWriteDenied';
}

/** Emits `ESC ] 633 ; D ; <exit> ; b64(cwd) ; b64(history 1) BEL` before every prompt. In-memory history only. */
export const SHELL_INTEGRATION =
  `export HISTFILE= HISTCONTROL= HISTTIMEFORMAT=; export PROMPT_COMMAND='__hx_ec=$?; printf "\\033]633;D;%s;%s;%s\\007" "$__hx_ec" "$(printf %s "$PWD" | base64 -w0)" "$(builtin history 1 | base64 -w0)"'`;

// eslint-disable-next-line no-control-regex
const MARKER = /\x1b\]633;D;(-?\d*);([A-Za-z0-9+/=]*);([A-Za-z0-9+/=]*)\x07/g;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
const OUTPUT_TAIL = 4096;
const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

export class TerminalHistory {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  record(c: Omit<TerminalCommand, 'id'>): number {
    return this.db.run(
      'INSERT INTO term_commands (ws, terminal, kind, label, command, exit_code, cwd, started_at, ended_at, output) VALUES (?,?,?,?,?,?,?,?,?,?)',
      c.ws, c.terminal, c.kind, c.label, c.command, c.exitCode, c.cwd, c.startedAt, c.endedAt, c.output,
    ).lastInsertRowid;
  }

  /** Full-text search over command + output; filters by terminal kind and failures. Newest first. */
  search(ws: string, query: string, opts: { kind?: TerminalKind; failed?: boolean; limit?: number } = {}): TerminalCommand[] {
    const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const where = ['c.ws = ?']; const params: (string | number)[] = [ws];
    if (terms.length) { where.push('term_fts MATCH ?'); params.push(terms.map((t) => `"${t}"*`).join(' AND ')); }
    if (opts.kind) { where.push('c.kind = ?'); params.push(opts.kind); }
    if (opts.failed) where.push('c.exit_code IS NOT NULL AND c.exit_code <> 0');
    const from = terms.length ? 'term_fts JOIN term_commands c ON c.id = term_fts.rowid' : 'term_commands c';
    return this.db.all<Row>(`SELECT c.* FROM ${from} WHERE ${where.join(' AND ')} ORDER BY c.id DESC LIMIT ?`, ...params, opts.limit ?? 50).map(toCommand);
  }

  forTerminal(terminal: string): TerminalCommand[] {
    return this.db.all<Row>('SELECT * FROM term_commands WHERE terminal = ? ORDER BY id', terminal).map(toCommand);
  }
}

interface Row { id: number; ws: string; terminal: string; kind: string; label: string; command: string; exit_code: number | null; cwd: string | null; started_at: string; ended_at: string; output: string }
const toCommand = (r: Row): TerminalCommand => ({
  id: r.id, ws: r.ws, terminal: r.terminal, kind: r.kind as TerminalKind, label: r.label, command: r.command,
  exitCode: r.exit_code, cwd: r.cwd, startedAt: r.started_at, endedAt: r.ended_at, output: r.output,
});

export interface TerminalOptions {
  ws: string; kind: TerminalKind; label: string; cols?: number; rows?: number; cwd?: string;
  /** User terminals only: whether the agent may read the transcript (policy, §19.2). */
  agentMayRead?: boolean;
  onCommand?: (c: TerminalCommand) => void;
  onExit?: (exitCode: number | null) => void;
}

export class Terminal {
  readonly id = prefixedId('term');
  private kindNow: TerminalKind;
  private readonly watchers = new Set<(data: string) => void>();
  private readonly handle: PtyHandle;
  private pending = '';
  private transcriptText = '';
  private sinceLast = '';
  private lastHistNo = -1;
  private enteredAt: string | null = null;
  private exited = false;
  private readonly history: TerminalHistory;
  private readonly opts: TerminalOptions;

  constructor(host: PtyHost, history: TerminalHistory, opts: TerminalOptions) {
    this.history = history;
    this.opts = opts;
    this.kindNow = opts.kind;
    this.handle = host.pty({
      cols: opts.cols, rows: opts.rows, cwd: opts.cwd, shellInit: SHELL_INTEGRATION,
      onData: (d) => this.ingest(d),
      onExit: (c) => { this.exited = true; opts.onExit?.(c); },
    });
  }

  get kind(): TerminalKind { return this.kindNow; }
  get label(): string { return this.opts.label; }

  /** Input is single-writer: the agent never types into a user terminal; a user may only interrupt an agent terminal until taking it over. */
  write(data: string, by: Writer): void {
    if (this.exited) throw new Error(`terminal ${this.id} has exited`);
    if (this.kindNow === 'user' && by === 'agent') throw new TerminalWriteDenied(`agent may not type into user terminal ${this.opts.label}`);
    if (this.kindNow === 'agent' && by === 'user' && data !== '\x03') throw new TerminalWriteDenied(`terminal ${this.opts.label} is driven by the agent; interrupt (Ctrl-C) or take it over first`);
    if (/[\r\n]/.test(data) && !this.enteredAt) this.enteredAt = new Date().toISOString();
    this.handle.write(data);
  }

  /** User takes over an agent terminal: from now on it is a user terminal and the agent loses input. */
  takeOver(): void { this.kindNow = 'user'; }

  /** Observe output (users watching an agent terminal, the agent reading a permitted user terminal). */
  watch(fn: (data: string) => void, by: Writer = 'user'): () => void {
    this.assertReadable(by);
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  transcript(by: Writer = 'user'): string {
    this.assertReadable(by);
    return this.transcriptText.replace(ANSI, '');
  }

  commands(): TerminalCommand[] { return this.history.forTerminal(this.id); }

  kill(): void { this.handle.kill(); }

  private assertReadable(by: Writer): void {
    if (by === 'agent' && this.kindNow === 'user' && !this.opts.agentMayRead) throw new TerminalWriteDenied(`policy: agent may not read user terminal ${this.opts.label}`);
  }

  private ingest(chunk: string): void {
    let data = this.pending + chunk;
    this.pending = '';
    const cut = data.lastIndexOf('\x1b]633');
    if (cut !== -1 && data.indexOf('\x07', cut) === -1) { this.pending = data.slice(cut); data = data.slice(0, cut); }
    let visible = '';
    let at = 0;
    for (const m of data.matchAll(MARKER)) {
      const before = data.slice(at, m.index);
      visible += before;
      this.sinceLast += before;
      at = m.index! + m[0].length;
      this.finishCommand(m[1] === '' ? null : Number(m[1]), b64(m[2]), b64(m[3]));
    }
    const rest = data.slice(at);
    visible += rest;
    this.sinceLast = (this.sinceLast + rest).slice(-OUTPUT_TAIL * 4);
    this.transcriptText = (this.transcriptText + visible).slice(-256 * 1024);
    if (visible) for (const w of this.watchers) w(visible);
  }

  private finishCommand(exitCode: number | null, cwd: string, histLine: string): void {
    const output = this.sinceLast.replace(ANSI, '').replace(/\r/g, '');
    this.sinceLast = '';
    const m = /^\s*(\d+)\*?\s+([\s\S]*?)\s*$/.exec(histLine);
    if (!m) return; // first prompt: empty history
    const no = Number(m[1]);
    if (no === this.lastHistNo) return; // empty Enter re-shows the previous entry
    this.lastHistNo = no;
    const endedAt = new Date().toISOString();
    const row = {
      ws: this.opts.ws, terminal: this.id, kind: this.kindNow, label: this.opts.label, command: m[2],
      exitCode, cwd: cwd || null, startedAt: this.enteredAt ?? endedAt, endedAt, output: output.slice(-OUTPUT_TAIL),
    };
    this.enteredAt = null;
    const id = this.history.record(row);
    this.opts.onCommand?.({ id, ...row });
  }
}

export function openTerminal(host: PtyHost, history: TerminalHistory, opts: TerminalOptions): Terminal {
  return new Terminal(host, history, opts);
}
