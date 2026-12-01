import { createHash, randomUUID } from 'node:crypto';
import { FileOpError } from '../sandbox/files.ts';
import { lineOps } from '../util/diff.ts';

/** File operations a changeset needs; `LocalSandbox` satisfies it, so every change runs inside the sandbox (§16.3). */
export interface ChangesetFs {
  readBytes(abs: string, signal?: AbortSignal): Promise<Buffer>;
  writeBytes(abs: string, data: Buffer, signal?: AbortSignal): Promise<void>;
  deleteFile(abs: string, signal?: AbortSignal): Promise<void>;
  renameFile(from: string, to: string, signal?: AbortSignal): Promise<void>;
  relative(abs: string): string;
}

export type HunkKind = 'add' | 'delete' | 'modify' | 'rename';

/** One reviewable unit. `modify` hunks are contiguous changed line blocks (0-based line indices). */
export interface Hunk {
  id: string;
  kind: HunkKind;
  path: string;
  from?: string;
  oldStart: number;
  oldLines: string[];
  newStart: number;
  newLines: string[];
}

export type ChangesetStatus = 'open' | 'accepted' | 'rejected' | 'partial';

type Bytes = Buffer | null;

function isText(b: Buffer): boolean {
  return Buffer.from(b.toString('utf8'), 'utf8').equals(b);
}

function same(a: Bytes, b: Bytes): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/**
 * Atomic changeset (FR-13, §9.3 `edit(changeset)`): every create/edit/rename/delete of one task is recorded
 * against the pre-change bytes of each touched path. The diff from those baselines is split into hunks that can be
 * accepted (folded into the baseline) or rejected (reverted on disk) one at a time; `rejectAll` restores every
 * touched path byte-for-byte.
 */
export class Changeset {
  readonly id: string;
  private readonly baselines = new Map<string, Bytes>();
  /** Net renames: current path → original path. */
  private readonly renames = new Map<string, string>();
  private decided = { accepted: 0, rejected: 0 };
  private closed: 'accepted' | 'rejected' | null = null;

  private readonly fs: ChangesetFs;

  constructor(fs: ChangesetFs, id: string = `cs_${randomUUID().slice(0, 8)}`) {
    this.fs = fs;
    this.id = id;
  }

  private async current(abs: string): Promise<Bytes> {
    try {
      return await this.fs.readBytes(abs);
    } catch (e) {
      if (e instanceof FileOpError && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  private async snap(abs: string): Promise<void> {
    if (this.closed) throw new Error(`changeset ${this.id} is ${this.closed}`);
    if (!this.baselines.has(abs)) this.baselines.set(abs, await this.current(abs));
  }

  /** Paths touched by this changeset (relative to the workspace). */
  paths(): string[] {
    return [...this.baselines.keys()].map((p) => this.fs.relative(p)).sort();
  }

  async create(abs: string, content: string | Buffer): Promise<void> {
    await this.snap(abs);
    if ((await this.current(abs)) !== null) throw new FileOpError('EEXIST', `${this.fs.relative(abs)} already exists`);
    await this.fs.writeBytes(abs, Buffer.from(content));
  }

  async write(abs: string, content: string | Buffer): Promise<void> {
    await this.snap(abs);
    await this.fs.writeBytes(abs, Buffer.from(content));
  }

  async delete(abs: string): Promise<void> {
    await this.snap(abs);
    await this.fs.deleteFile(abs);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.snap(from);
    await this.snap(to);
    await this.fs.renameFile(from, to);
    const origin = this.renames.get(from) ?? from;
    this.renames.delete(from);
    if (origin !== to) this.renames.set(to, origin);
  }

  status(): ChangesetStatus {
    if (this.closed) return this.closed;
    if (this.decided.accepted && this.decided.rejected) return 'partial';
    return 'open';
  }

  async hunks(): Promise<Hunk[]> {
    const out: Hunk[] = [];
    const renameSources = new Set(this.renames.values());
    for (const [abs, base] of this.baselines) {
      const origin = this.renames.get(abs);
      const cur = await this.current(abs);
      if (origin !== undefined) {
        const originBase = this.baselines.get(origin) ?? null;
        out.push(this.hunk({ kind: 'rename', path: abs, from: origin, oldStart: 0, oldLines: [], newStart: 0, newLines: [] }));
        out.push(...this.contentHunks(abs, originBase, cur));
        continue;
      }
      if (renameSources.has(abs) && (await this.current(abs)) === null) continue;
      out.push(...this.contentHunks(abs, base, cur));
    }
    return out;
  }

  private hunk(h: Omit<Hunk, 'id'>): Hunk {
    const rel = { ...h, path: this.fs.relative(h.path), ...(h.from ? { from: this.fs.relative(h.from) } : {}) };
    const id = createHash('sha1').update(JSON.stringify(rel)).digest('hex').slice(0, 12);
    return { id, ...rel };
  }

  private contentHunks(abs: string, base: Bytes, cur: Bytes): Hunk[] {
    if (same(base, cur)) return [];
    if (base === null) return [this.hunk({ kind: 'add', path: abs, oldStart: 0, oldLines: [], newStart: 0, newLines: isText(cur!) ? cur!.toString('utf8').split('\n') : [] })];
    if (cur === null) return [this.hunk({ kind: 'delete', path: abs, oldStart: 0, oldLines: isText(base) ? base.toString('utf8').split('\n') : [], newStart: 0, newLines: [] })];
    if (!isText(base) || !isText(cur)) return [this.hunk({ kind: 'modify', path: abs, oldStart: 0, oldLines: [], newStart: 0, newLines: [] })];
    const ops = lineOps(base.toString('utf8').split('\n'), cur.toString('utf8').split('\n'));
    const out: Hunk[] = [];
    let i = 0;
    while (i < ops.length) {
      if (ops[i].t === ' ') { i++; continue; }
      const start = ops[i];
      const oldLines: string[] = [];
      const newLines: string[] = [];
      while (i < ops.length && ops[i].t !== ' ') {
        if (ops[i].t === '-') oldLines.push(ops[i].line); else newLines.push(ops[i].line);
        i++;
      }
      out.push(this.hunk({ kind: 'modify', path: abs, oldStart: start.a, oldLines, newStart: start.b, newLines }));
    }
    return out;
  }

  private async find(id: string): Promise<{ hunk: Hunk; abs: string; from?: string }> {
    const hunk = (await this.hunks()).find((h) => h.id === id);
    const abs = hunk && [...this.baselines.keys()].find((p) => this.fs.relative(p) === hunk.path);
    if (hunk && abs) return { hunk, abs, from: this.renames.get(abs) };
    throw new Error(`hunk ${id} not found in changeset ${this.id}`);
  }

  /** The base content a hunk at `abs` was computed against (the original path's baseline for renamed files). */
  private baseKey(abs: string): string {
    return this.renames.get(abs) ?? abs;
  }

  /** Keep the hunk: fold it into the baseline so it no longer shows as pending and survives `rejectAll`. */
  async acceptHunk(id: string): Promise<void> {
    const { hunk, abs, from } = await this.find(id);
    const cur = await this.current(abs);
    if (hunk.kind === 'rename' && from) {
      this.baselines.set(abs, this.baselines.get(from) ?? null);
      this.baselines.set(from, null);
      this.renames.delete(abs);
    } else if (hunk.kind === 'add' || (hunk.kind === 'modify' && hunk.oldLines.length === 0 && hunk.newLines.length === 0)) {
      this.baselines.set(this.baseKey(abs), cur);
    } else if (hunk.kind === 'delete') {
      this.baselines.set(abs, null);
    } else {
      const key = this.baseKey(abs);
      const lines = this.baselines.get(key)!.toString('utf8').split('\n');
      lines.splice(hunk.oldStart, hunk.oldLines.length, ...hunk.newLines);
      this.baselines.set(key, Buffer.from(lines.join('\n'), 'utf8'));
    }
    this.decided.accepted++;
    await this.settle();
  }

  /** Drop the hunk: revert just that change on disk, leaving every other hunk applied. */
  async rejectHunk(id: string): Promise<void> {
    const { hunk, abs, from } = await this.find(id);
    const cur = await this.current(abs);
    if (hunk.kind === 'rename' && from) {
      await this.fs.renameFile(abs, from);
      this.renames.delete(abs);
    } else if (hunk.kind === 'add') {
      await this.fs.deleteFile(abs);
    } else if (hunk.kind === 'delete' || (hunk.oldLines.length === 0 && hunk.newLines.length === 0)) {
      await this.fs.writeBytes(abs, this.baselines.get(this.baseKey(abs))!);
    } else {
      const lines = cur!.toString('utf8').split('\n');
      lines.splice(hunk.newStart, hunk.newLines.length, ...hunk.oldLines);
      await this.fs.writeBytes(abs, Buffer.from(lines.join('\n'), 'utf8'));
    }
    this.decided.rejected++;
    await this.settle();
  }

  async acceptAll(): Promise<void> {
    for (const abs of this.baselines.keys()) this.baselines.set(abs, await this.current(abs));
    this.renames.clear();
    this.closed = 'accepted';
  }

  /** Restore every touched path to its baseline bytes (deletions first, so renamed paths are free to restore). */
  async rejectAll(): Promise<void> {
    const entries = [...this.baselines];
    for (const [abs, base] of entries) if (base === null && (await this.current(abs)) !== null) await this.fs.deleteFile(abs);
    for (const [abs, base] of entries) if (base !== null && !same(base, await this.current(abs))) await this.fs.writeBytes(abs, base);
    this.renames.clear();
    this.closed = 'rejected';
  }

  private async settle(): Promise<void> {
    if ((await this.hunks()).length) return;
    this.closed = this.decided.rejected && !this.decided.accepted ? 'rejected' : 'accepted';
  }
}
