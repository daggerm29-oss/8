// R1.38 Engine-side PERF metrics on the generated fixture, run in a dedicated child process so PERF-12 sees one Engine
// workspace only. Prints one JSON object { "PERF-x": { p95, n, samples? } | { error } } on the last stdout line.
// Run: node --expose-gc bench/metrics/engine.ts <fixtureDir> <files>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../../packages/engine/src/storage/db.ts';
import { WorkspaceIndex } from '../../packages/engine/src/index/index.ts';
import { LocalSandbox } from '../../packages/engine/src/sandbox/sandbox.ts';
import { ShadowGit } from '../../packages/engine/src/workspace/shadow-git.ts';
import { p95, sample } from '../lib.mjs';

type Result = { p95: number; n: number; samples: number[] } | { error: string };
const [dir, filesArg] = process.argv.slice(2);
const files = Number(filesArg);
const mod = (i: number) => `packages/pkg${Math.floor(i / 100)}/src/mod${i}.ts`;
const pick = (k: number) => (k * 7919) % files;
const out: Record<string, Result> = {};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0];

async function metric(id: string, fn: () => Promise<number[]>) {
  try {
    const s = await fn();
    out[id] = { p95: p95(s), n: s.length, samples: s };
  } catch (e) {
    out[id] = { error: errText(e) };
  }
  console.log(JSON.stringify({ metric: id, result: out[id] }));
  process.stderr.write(`[bench] ${id} ${JSON.stringify(out[id])}\n`);
}

const scratch = mkdtempSync(join(tmpdir(), 'helix-bench-engine-'));
const db = new Db(join(scratch, 'index.db'));
const index = new WorkspaceIndex(db, 'ws_bench', dir);

await metric('PERF-6', async () => {
  const times: number[] = [];
  for (let i = 0; i < 6; i++) {
    const last = i === 5;
    const path = join(scratch, 'cold-' + i);
    if (!last) mkdirSync(path);
    const coldDb = last ? db : new Db(join(path, 'index.db'));
    try {
      const cold = last ? index : new WorkspaceIndex(coldDb, 'ws_bench', dir);
      const start = performance.now();
      const stats = cold.update();
      const elapsed = performance.now() - start;
      if (stats.indexed < files) throw new Error('incomplete cold index');
      if (i > 0) times.push(elapsed);
    } finally {
      if (!last) {
        coldDb.close();
        rmSync(path, { recursive: true });
      }
    }
  }
  return times;
});

await metric('PERF-5', () => sample(async (i) => {
  const hits = index.search(`invoice total step ${i % 24} module ${pick(i)}`, { limit: 20, rerank: 'never' });
  if (!hits.length) throw new Error('hybrid retrieval returned nothing');
}, { n: 40 }));

await metric('PERF-8', () => sample(async (i) => {
  const impact = index.impact(mod(pick(i + 1)), {});
  if (impact.kind !== 'file' || !impact.definitions.length) throw new Error('missing indexed impact target');
}, { n: 30 }));

await metric('PERF-7', async () => {
  const times: number[] = [];
  for (let i = 0; i < 32; i++) {
    const p = mod(pick(i + 3));
    const abs = join(dir, p);
    const original = readFileSync(abs, 'utf8');
    try {
      writeFileSync(abs, original + 'export const saved = 1;\n');
      const start = performance.now();
      const result = index.update([p]);
      const elapsed = performance.now() - start;
      if (result.indexed !== 1) throw new Error('incremental update missed the save');
      if (i >= 2) times.push(elapsed);
    } finally {
      writeFileSync(abs, original);
      index.update([p]);
    }
  }
  return times;
});

let sbx: LocalSandbox | null = null;
await metric('PERF-9-cold', async () => {
  const samples: number[] = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const sandbox = new LocalSandbox('sbx_bench_cold_' + i, dir);
    try {
      const result = await sandbox.exec('true');
      const elapsed = performance.now() - start;
      if (result.exitCode !== 0) throw new Error('sandbox command failed');
      if (i > 0) samples.push(elapsed);
    } finally { sandbox.destroy(); }
  }
  return samples;
});

await metric('PERF-9', async () => {
  sbx = new LocalSandbox('sbx_bench_warm', dir);
  await sbx.exec('true');
  const s: number[] = [];
  for (let i = 0; i < 12; i++) {
    await sbx.suspend();
    const t0 = performance.now();
    sbx.resume();
    const r = await sbx.exec('true');
    if (r.exitCode !== 0) throw new Error(`exec exit ${r.exitCode}`);
    s.push(performance.now() - t0);
  }
  return s.slice(2);
});

await metric('PERF-4', () => sample(async (i) => {
  const text = await sbx!.searchText(sbx!.root, `function fn${pick(i + 5)}_7`);
  if (!text.trim()) throw new Error('exact search found nothing');
}, { n: 30 }));
sbx?.destroy();

await metric('PERF-11', async () => {
  const root = join(scratch, 'ckpt');
  const paths = Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts`);
  mkdirSync(join(root, 'src'), { recursive: true });
  for (const p of paths) writeFileSync(join(root, p), `export const v = 0; // ${p}\n`);
  const shadow = new ShadowGit(join(scratch, 'shadow', 'shadow.git'), root);
  const create: number[] = [];
  const restore: number[] = [];
  const shas: string[] = [];
  let parent: string | null = null;
  for (let r = 0; r < 12; r++) {
    const t0 = performance.now();
    const content = paths.map((path) => ({ path, content: readFileSync(join(root, path), 'utf8') }));
    parent = shadow.commit(content, { task: 'task_bench', seq: r, checkpoint: `ckpt_${r}`, step: `step_${r}` }, parent);
    create.push(performance.now() - t0);
    shas.push(parent);
    for (const p of paths) writeFileSync(join(root, p), `export const v = ${r + 1}; // ${p}\n`);
  }
  for (const sha of shas) {
    const t0 = performance.now();
    const res = ShadowGit.apply(root, shadow.read([{ commit: sha, paths }]));
    restore.push(performance.now() - t0);
    if (res.restored.length !== 1000) throw new Error(`restored ${res.restored.length}/1000`);
  }
  out['PERF-11-restore'] = { p95: p95(restore.slice(1)), n: restore.length - 1, samples: restore.slice(1) };
  return create.slice(1);
});

db.close();

rmSync(scratch, { recursive: true, force: true });
console.log(JSON.stringify(out));
process.exit(0);
