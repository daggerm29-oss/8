import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Methods, PROTOCOL_VERSION, RpcPeer } from '@helix/protocol';
import { startFakeProvider } from '@helix/provider-conformance';
import { Engine, wsTransport } from '../src/engine.ts';

type Hunk = { id: string; kind: string; path: string; from?: string; newLines: string[] };
type Review = { id: string | null; status: string; paths: string[]; hunks: Hunk[] };

const EDIT_BEFORE = 'export function a() {\n  return 1;\n}\n\n\n\n\n\nexport const b = "b";\n';
const RENAME_BODY = Buffer.from([0x6f, 0x6c, 0x64, 0x0d, 0x0a, 0xc3, 0x28, 0x00]);
const DELETE_BODY = 'bye\r\nno newline at end';

function connect(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Origin: `http://127.0.0.1:${port}` } });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function files(repo: string): Record<string, Buffer | null> {
  const out: Record<string, Buffer | null> = {};
  for (const p of ['src/a.js', 'src/new.js', 'src/old.bin', 'src/moved.bin', 'src/gone.txt']) out[p] = existsSync(join(repo, p)) ? readFileSync(join(repo, p)) : null;
  return out;
}

async function runTask() {
  const fake = await startFakeProvider('gemini', ({ index }) => [
    { toolCalls: [{ name: 'create_file', args: { path: 'src/new.js', content: 'export const n = 1;\n' } }], usage: { input: 10, output: 5 } },
    { toolCalls: [{ name: 'edit_file', args: { path: 'src/a.js', old_string: 'return 1', new_string: 'return 2' } }], usage: { input: 10, output: 5 } },
    { toolCalls: [{ name: 'edit_file', args: { path: 'src/a.js', old_string: '"b"', new_string: '"B"' } }], usage: { input: 10, output: 5 } },
    { toolCalls: [{ name: 'rename_file', args: { path: 'src/old.bin', new_path: 'src/moved.bin' } }], usage: { input: 10, output: 5 } },
    { toolCalls: [{ name: 'delete_file', args: { path: 'src/gone.txt' } }], usage: { input: 10, output: 5 } },
    { text: 'done', usage: { input: 10, output: 2 } },
  ][Math.min(index, 5)]);
  const home = mkdtempSync(join(tmpdir(), 'helix-csr-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'helix-csr-repo-'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.js'), EDIT_BEFORE);
  writeFileSync(join(repo, 'src/old.bin'), RENAME_BODY);
  writeFileSync(join(repo, 'src/gone.txt'), DELETE_BODY);
  const before = files(repo);
  const engine = new Engine({ home, env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, indexing: false, retry: { baseDelayMs: 1, maxDelayMs: 2 } });
  const { port, token } = await engine.serve({ ui: true });
  const peer = new RpcPeer(wsTransport(await connect(port)));
  await peer.request(Methods.initialize, { clientName: 't', clientVersion: '0', protocolVersion: PROTOCOL_VERSION, token });
  const t = await peer.request<{ id: string }>(Methods.taskCreate, { workspacePath: repo, goal: 'change files', model: 'gemini-3.8-flash', policyProfile: 'headless', start: true });
  const done = await peer.request<{ status: string }>(Methods.taskWait, { id: t.id, timeoutMs: 30000 });
  assert.equal(done.status, 'done');
  const close = async () => { peer.close(); await engine.close(); await fake.close(); };
  return { repo, before, peer, task: t.id, close };
}

test('changeset rpc: task lists its hunks; rejecting one hunk leaves the others applied', async () => {
  const { repo, peer, task, close } = await runTask();
  try {
    const review = await peer.request<Review>(Methods.changesetHunks, { task });
    assert.ok(review.id, 'the task recorded a changeset');
    assert.equal(review.status, 'open');
    assert.deepEqual(review.hunks.map((h) => `${h.kind}:${h.path}`).sort(), ['add:src/new.js', 'delete:src/gone.txt', 'modify:src/a.js', 'modify:src/a.js', 'rename:src/moved.bin']);

    const first = review.hunks.find((h) => h.kind === 'modify' && h.newLines.some((l) => l.includes('return 2')))!;
    const after = await peer.request<Review>(Methods.changesetDecide, { task, hunk: first.id, decision: 'reject' });
    assert.equal(readFileSync(join(repo, 'src/a.js'), 'utf8'), EDIT_BEFORE.replace('"b"', '"B"'), 'only the rejected hunk reverted');
    assert.equal(readFileSync(join(repo, 'src/new.js'), 'utf8'), 'export const n = 1;\n');
    assert.ok(readFileSync(join(repo, 'src/moved.bin')).equals(RENAME_BODY));
    assert.equal(existsSync(join(repo, 'src/gone.txt')), false);
    assert.equal(after.hunks.length, 4);
    assert.ok(!after.hunks.some((h) => h.id === first.id));

    await assert.rejects(peer.request(Methods.changesetDecide, { task, hunk: 'nope', decision: 'reject' }), /not found/);
    await assert.rejects(peer.request(Methods.changesetDecide, { task, decision: 'maybe' }), /accept or reject/);
  } finally {
    await close();
  }
});

test('changeset rpc: rejecting all restores the files byte-for-byte', async () => {
  const { repo, before, peer, task, close } = await runTask();
  try {
    assert.notDeepEqual(files(repo), before);
    const res = await peer.request<Review>(Methods.changesetDecide, { task, decision: 'reject' });
    assert.equal(res.status, 'rejected');
    assert.deepEqual(res.hunks, []);
    const now = files(repo);
    for (const [p, bytes] of Object.entries(before)) {
      if (bytes === null) assert.equal(now[p], null, `${p} removed`);
      else assert.ok(now[p]?.equals(bytes), `${p} restored byte-for-byte`);
    }
  } finally {
    await close();
  }
});
