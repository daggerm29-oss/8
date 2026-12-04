import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * Shadow checkpoint store (F-GIT-2, §20.3): a bare repository outside the user's `.git`
 * (`$HELIX_HOME/workspaces/<wsid>/shadow.git`). Each agent step becomes one commit whose tree holds the
 * pre-images of the paths that step wrote; commits chain per task (parent = previous checkpoint) under
 * `refs/helix/tasks/<task>/<seq>`. Objects of the user repo are shared read-only via `alternates`;
 * nothing is ever written to the user repository.
 */

const BASE_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

export interface ShadowFile { path: string; content: string | Buffer }
export interface ShadowMeta { task: string; seq: number; checkpoint: string; step?: string | null; agent?: string | null; ledger?: string[] }

const safeRel = (path: string): string => {
  const p = path.split(sep).join('/');
  if (!p || p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '.git' || s === '') || /[\n\0]/.test(p)) throw new Error(`invalid checkpoint path: ${path}`);
  return p;
};

export class ShadowGit {
  readonly dir: string;
  readonly userRoot?: string;

  constructor(dir: string, userRoot?: string) {
    this.dir = resolve(dir);
    this.userRoot = userRoot;
    if (userRoot && !relative(resolve(userRoot, '.git'), this.dir).startsWith('..')) throw new Error("shadow repository must live outside the user's .git");
  }

  private git(args: string[], input?: string | Buffer): Buffer {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', ...args], {
      env: { ...process.env, ...BASE_ENV, GIT_DIR: this.dir }, input, maxBuffer: 1024 * 1024 * 1024, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
  }

  ensure(): void {
    if (existsSync(join(this.dir, 'HEAD'))) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '--bare', '-q', this.dir], { env: { ...process.env, ...BASE_ENV }, stdio: 'ignore' });
    const userObjects = this.userRoot && join(this.userRoot, '.git', 'objects');
    if (userObjects && existsSync(userObjects)) writeFileSync(join(this.dir, 'objects', 'info', 'alternates'), `${userObjects}\n`);
  }

  ref(task: string, seq: number): string {
    if (!/^[A-Za-z0-9_-]+$/.test(task)) throw new Error(`invalid task id: ${task}`);
    return `refs/helix/tasks/${task}/${String(seq).padStart(6, '0')}`;
  }

  /** One commit per step via a single `git fast-import` process (blobs + tree + commit + ref). */
  commit(files: ShadowFile[], meta: ShadowMeta, parent?: string | null): string {
    this.ensure();
    const ref = this.ref(meta.task, meta.seq);
    const chunks: Buffer[] = [];
    const push = (s: string | Buffer) => chunks.push(typeof s === 'string' ? Buffer.from(s) : s);
    const data = (b: Buffer) => { push(`data ${b.length}\n`); push(b); push('\n'); };
    const msg = Buffer.from(`helix checkpoint ${meta.checkpoint}\n\ntask: ${meta.task}\nseq: ${meta.seq}\nstep: ${meta.step ?? ''}\nagent: ${meta.agent ?? ''}\nledger: ${(meta.ledger ?? []).join(',')}\n`);
    push(`commit ${ref}\ncommitter Helix <helix@localhost> ${Math.floor(Date.now() / 1000)} +0000\n`);
    data(msg);
    if (parent) push(`from ${parent}\n`);
    push('deleteall\n');
    for (const f of files) {
      push(`M 100644 inline ${safeRel(f.path)}\n`);
      data(typeof f.content === 'string' ? Buffer.from(f.content) : f.content);
    }
    push('done\n');
    this.git(['fast-import', '--quiet', '--done', '--force'], Buffer.concat(chunks));
    return this.git(['rev-parse', ref]).toString().trim();
  }

  /** Map path → content for the given (commit, paths) pairs, using one `ls-tree` per commit and one `cat-file --batch`. */
  read(wanted: Array<{ commit: string; paths: string[] }>): Map<string, Buffer> {
    const blobs: Array<{ path: string; sha: string }> = [];
    for (const { commit, paths } of wanted) {
      if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`invalid shadow commit: ${commit}`);
      const want = new Set(paths.map(safeRel));
      for (const entry of this.git(['ls-tree', '-r', '-z', commit]).toString().split('\0')) {
        const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
        if (m && want.has(m[2])) blobs.push({ path: m[2], sha: m[1] });
      }
    }
    const out = new Map<string, Buffer>();
    if (!blobs.length) return out;
    const raw = this.git(['cat-file', '--batch'], blobs.map((b) => b.sha).join('\n') + '\n');
    let at = 0;
    for (const b of blobs) {
      const nl = raw.indexOf(0x0a, at);
      const [, type, size] = raw.subarray(at, nl).toString().split(' ');
      if (type !== 'blob') throw new Error(`shadow object ${b.sha} missing (${type})`);
      const start = nl + 1;
      out.set(b.path, raw.subarray(start, start + Number(size)));
      at = start + Number(size) + 1;
    }
    return out;
  }

  /** Atomic per-file restore (temp + rename) of `contents`; paths mapped to null are deleted. */
  static apply(root: string, contents: Map<string, Buffer | null>): { restored: string[]; deleted: string[] } {
    const restored: string[] = [];
    const deleted: string[] = [];
    for (const [path, content] of contents) {
      const abs = join(root, safeRel(path));
      if (content === null) {
        if (existsSync(abs)) { rmSync(abs, { force: true }); deleted.push(path); }
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.helix-restore-${process.pid}`;
      writeFileSync(tmp, content);
      renameSync(tmp, abs);
      restored.push(path);
    }
    return { restored, deleted };
  }

  refs(task?: string): string[] {
    if (!existsSync(join(this.dir, 'HEAD'))) return [];
    return this.git(['for-each-ref', '--format=%(refname)', task ? `refs/helix/tasks/${task}/` : 'refs/helix/']).toString().split('\n').filter(Boolean);
  }
}
