#!/usr/bin/env node
// R1.38: deterministic synthetic monorepo for PERF budgets (plan §17, §15.7). Default 1,000,000 LOC of TypeScript with a
// real import graph (every module imports two others) plus test files, so index, search and impact work on realistic shape.
// Run: node bench/fixture.mjs [--loc 1000000] [--out <dir>]  → prints the fixture directory.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const FIXTURE_VERSION = 1;
const FNS_PER_FILE = 24;
const LINES_PER_FILE = 6 + FNS_PER_FILE * 8; // header + functions, see moduleSource

const modPath = (i) => `packages/pkg${Math.floor(i / 100)}/src/mod${i}.ts`;
const rel = (from, to) => {
  const a = Math.floor(from / 100);
  const b = Math.floor(to / 100);
  return a === b ? `./mod${to}` : `../../pkg${b}/src/mod${to}`;
};

function moduleSource(i, n) {
  const d1 = (i * 7 + 1) % n;
  const d2 = (i * 13 + 3) % n;
  const out = [
    `import { fn${d1}_0 } from '${rel(i, d1)}';`,
    `import { fn${d2}_0 } from '${rel(i, d2)}';`,
    `export interface Record${i} { id: number; name: string; total: number }`,
    `export const MODULE_${i} = 'mod${i}';`,
    `const cache${i} = new Map<number, number>();`,
    '',
  ];
  for (let k = 0; k < FNS_PER_FILE; k++) {
    const callee = k === 0 ? `fn${d1}_0(x - 1) + fn${d2}_0(x - 2)` : `fn${i}_${k - 1}(x)`;
    out.push(
      `/** Computes invoice total step ${k} for module ${i}. */`,
      `export function fn${i}_${k}(x: number): number {`,
      `  if (x <= 0) return ${k};`,
      `  const hit = cache${i}.get(x * ${k + 1});`,
      `  if (hit !== undefined) return hit;`,
      `  const v = ${k === 0 ? `x > 3 ? ${callee} : x` : callee} + ${k};`,
      `  cache${i}.set(x * ${k + 1}, v); return v;`,
      `}`,
    );
  }
  return out.join('\n') + '\n';
}

const testSource = (i) => `import { fn${i}_0 } from './mod${i}';\nimport assert from 'node:assert';\nassert.equal(typeof fn${i}_0(1), 'number');\n`;

export function fixtureDir(loc) {
  return join(tmpdir(), `helix-bench-fixture-v${FIXTURE_VERSION}-${loc}`);
}

/** Generates (or reuses) the fixture; returns { dir, files, loc }. */
export function ensureFixture(loc = 1_000_000, out = fixtureDir(loc)) {
  const marker = join(out, '.helix-fixture.json');
  if (existsSync(marker)) return JSON.parse(readFileSync(marker, 'utf8'));
  rmSync(out, { recursive: true, force: true });
  const n = Math.max(2, Math.round(loc / LINES_PER_FILE));
  let lines = 0;
  for (let i = 0; i < n; i++) {
    const p = join(out, modPath(i));
    if (i % 100 === 0) {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(join(out, `packages/pkg${Math.floor(i / 100)}/package.json`), JSON.stringify({ name: `pkg${Math.floor(i / 100)}`, private: true }) + '\n');
    }
    const src = moduleSource(i, n);
    writeFileSync(p, src);
    lines += src.split('\n').length - 1;
    if (i % 10 === 0) {
      const t = testSource(i);
      writeFileSync(p.replace(/\.ts$/, '.test.ts'), t);
      lines += t.split('\n').length - 1;
    }
  }
  writeFileSync(join(out, 'package.json'), JSON.stringify({ name: 'helix-bench-fixture', private: true, workspaces: ['packages/*'] }) + '\n');
  const meta = { dir: out, files: n, loc: lines, version: FIXTURE_VERSION, modPath: 'packages/pkg<i/100>/src/mod<i>.ts' };
  writeFileSync(marker, JSON.stringify(meta) + '\n');
  return meta;
}

export { modPath };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { loc: { type: 'string', default: '1000000' }, out: { type: 'string' } } });
  const loc = Number(values.loc);
  const meta = ensureFixture(loc, values.out ?? fixtureDir(loc));
  console.log(JSON.stringify(meta));
}
