import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandbox } from '../src/sandbox/sandbox.ts';
import { builtinTools } from '../src/tools/builtin.ts';
import { Changeset } from '../src/workspace/changeset.ts';

const EDIT_BEFORE = ['line 1', 'alpha', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'beta', 'line 10', ''].join('\n');
const RENAME_BODY = Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x0a, 0xff, 0x00, 0x01, 0x0d, 0x0a]);
const DELETE_BODY = 'remove me\r\nkeep CRLF\r\nno trailing newline';

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'helix-cs-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'edit.ts'), EDIT_BEFORE);
  writeFileSync(join(root, 'src', 'old-name.bin'), RENAME_BODY);
  writeFileSync(join(root, 'src', 'gone.txt'), DELETE_BODY);
  return root;
}

function snapshot(root: string): Record<string, Buffer | null> {
  const out: Record<string, Buffer | null> = {};
  for (const p of ['src/new.ts', 'src/edit.ts', 'src/old-name.bin', 'src/renamed.bin', 'src/gone.txt']) {
    out[p] = existsSync(join(root, p)) ? readFileSync(join(root, p)) : null;
  }
  return out;
}

async function runFourTools(root: string) {
  const sandbox = new LocalSandbox(`sbx_cs_${Math.random().toString(36).slice(2, 8)}`, root);
  const changeset = new Changeset(sandbox);
  const tools = builtinTools();
  const ctx = { sandbox, signal: new AbortController().signal, changeset };
  const results = [
    await tools.run('create_file', { path: 'src/new.ts', content: 'export const created = true;\n' }, ctx),
    await tools.run('edit_file', { path: 'src/edit.ts', old_string: 'alpha', new_string: 'ALPHA' }, ctx),
    await tools.run('edit_file', { path: 'src/edit.ts', old_string: 'beta', new_string: 'BETA' }, ctx),
    await tools.run('rename_file', { path: 'src/old-name.bin', new_path: 'src/renamed.bin' }, ctx),
    await tools.run('delete_file', { path: 'src/gone.txt' }, ctx),
  ];
  for (const r of results) assert.equal(r.isError, undefined, r.content);
  return { sandbox, changeset };
}

test('changeset: create + edit + rename + delete form one changeset', async () => {
  const root = workspace();
  const { sandbox, changeset } = await runFourTools(root);
  try {
    assert.deepEqual(changeset.paths(), ['src/edit.ts', 'src/gone.txt', 'src/new.ts', 'src/old-name.bin', 'src/renamed.bin']);
    const hunks = await changeset.hunks();
    const kinds = hunks.map((h) => `${h.kind}:${h.path}`).sort();
    assert.deepEqual(kinds, ['add:src/new.ts', 'delete:src/gone.txt', 'modify:src/edit.ts', 'modify:src/edit.ts', 'rename:src/renamed.bin']);
    assert.equal(hunks.find((h) => h.kind === 'rename')!.from, 'src/old-name.bin');
    assert.equal(new Set(hunks.map((h) => h.id)).size, hunks.length, 'hunk ids are unique');
    assert.equal(changeset.status(), 'open');
  } finally {
    sandbox.destroy();
  }
});

test('changeset: rejecting one hunk leaves the others applied', async () => {
  const root = workspace();
  const { sandbox, changeset } = await runFourTools(root);
  try {
    const alpha = (await changeset.hunks()).find((h) => h.kind === 'modify' && h.newLines.includes('ALPHA'))!;
    await changeset.rejectHunk(alpha.id);
    const edit = readFileSync(join(root, 'src', 'edit.ts'), 'utf8');
    assert.ok(edit.includes('\nalpha\n') && edit.includes('\nBETA\n'), 'only the alpha hunk was reverted');
    assert.equal(edit, EDIT_BEFORE.replace('beta', 'BETA'));
    assert.equal(readFileSync(join(root, 'src', 'new.ts'), 'utf8'), 'export const created = true;\n');
    assert.ok(readFileSync(join(root, 'src', 'renamed.bin')).equals(RENAME_BODY));
    assert.equal(existsSync(join(root, 'src', 'old-name.bin')), false);
    assert.equal(existsSync(join(root, 'src', 'gone.txt')), false);
    const remaining = (await changeset.hunks()).map((h) => h.kind).sort();
    assert.deepEqual(remaining, ['add', 'delete', 'modify', 'rename']);

    const rename = (await changeset.hunks()).find((h) => h.kind === 'rename')!;
    await changeset.rejectHunk(rename.id);
    assert.ok(readFileSync(join(root, 'src', 'old-name.bin')).equals(RENAME_BODY), 'rejected rename moves the file back byte-for-byte');
    assert.equal(existsSync(join(root, 'src', 'renamed.bin')), false);
    assert.equal(existsSync(join(root, 'src', 'new.ts')), true, 'other hunks stay applied');

    const add = (await changeset.hunks()).find((h) => h.kind === 'add')!;
    await changeset.acceptHunk(add.id);
    assert.equal(changeset.status(), 'partial');
    assert.deepEqual((await changeset.hunks()).map((h) => h.kind).sort(), ['delete', 'modify']);
  } finally {
    sandbox.destroy();
  }
});

test('changeset: rejecting the changeset restores all four files byte-for-byte', async () => {
  const root = workspace();
  const before = snapshot(root);
  const { sandbox, changeset } = await runFourTools(root);
  try {
    assert.notDeepEqual(snapshot(root), before);
    await changeset.rejectAll();
    const after = snapshot(root);
    for (const [p, bytes] of Object.entries(before)) {
      if (bytes === null) assert.equal(after[p], null, `${p} removed`);
      else assert.ok(after[p]?.equals(bytes), `${p} restored byte-for-byte`);
    }
    assert.equal(changeset.status(), 'rejected');
    await assert.rejects(changeset.write(join(root, 'src', 'edit.ts'), 'x'), /rejected/);
  } finally {
    sandbox.destroy();
  }
});

test('changeset: create_file refuses to overwrite, rename refuses an existing destination', async () => {
  const root = workspace();
  const sandbox = new LocalSandbox('sbx_cs_guard', root);
  try {
    const changeset = new Changeset(sandbox);
    const ctx = { sandbox, signal: new AbortController().signal, changeset };
    const tools = builtinTools();
    assert.equal((await tools.run('create_file', { path: 'src/edit.ts', content: 'x' }, ctx)).isError, true);
    assert.equal((await tools.run('rename_file', { path: 'src/edit.ts', new_path: 'src/gone.txt' }, ctx)).isError, true);
    assert.equal((await tools.run('delete_file', { path: '../outside.txt' }, ctx)).isError, true);
    assert.equal(readFileSync(join(root, 'src', 'edit.ts'), 'utf8'), EDIT_BEFORE);
    assert.deepEqual(await changeset.hunks(), []);
  } finally {
    sandbox.destroy();
  }
});
