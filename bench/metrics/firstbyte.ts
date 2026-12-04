// R1.38 PERF-3: Engine overhead before the first provider byte (context assembly + routing). Real Engine over its
// WebSocket API on the indexed fixture workspace; the provider is a local fake Gemini endpoint that timestamps the
// moment the request arrives, so the interval is task.create → provider request received (no model latency).
// Run: node bench/metrics/firstbyte.ts <fixtureDir>   Prints one JSON line { "PERF-3": { p95, n } | { error } }.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Engine, wsTransport } from '../../packages/engine/src/engine.ts';
import { p95 } from '../lib.mjs';

const [dir] = process.argv.slice(2);
const require = createRequire(join(import.meta.dirname, '../../packages/engine/package.json'));
const { WebSocket } = require('ws') as typeof import('ws');
const { Methods, PROTOCOL_VERSION, RpcPeer } = await import(require.resolve('@helix/protocol'));
const { startFakeProvider } = await import(require.resolve('@helix/provider-conformance'));

const arrivals: number[] = [];
const fake = await startFakeProvider('gemini', () => {
  arrivals.push(performance.now());
  return { text: 'done', usage: { input: 10, output: 1 } };
});
const home = mkdtempSync(join(tmpdir(), 'helix-bench-fb-'));
const out: Record<string, unknown> = {};
let engine: Engine | null = null;
try {
  engine = new Engine({ home, recover: false, mcp: false, env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url }, retry: { baseDelayMs: 1, maxDelayMs: 2 } });
  const { port, token } = await engine.serve({ ui: false });
  const sock = await new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/`);
    s.once('open', () => resolve(s));
    s.once('error', reject);
  });
  const peer = new RpcPeer(wsTransport(sock));
  await peer.request(Methods.initialize, { clientName: 'bench', clientVersion: '0', protocolVersion: PROTOCOL_VERSION, token });
  await peer.request(Methods.indexUpdate, { workspacePath: dir });
  const samples: number[] = [];
  for (let i = 0; i < 22; i++) {
    const before = arrivals.length;
    const t0 = performance.now();
    const t = await peer.request<{ id: string }>(Methods.taskCreate, { workspacePath: dir, goal: `Explain how fn${(i * 97) % 1000}_3 computes the invoice total`, model: 'gemini-3.8-flash', policyProfile: 'headless', start: true });
    const done = await peer.request<{ status: string }>(Methods.taskWait, { id: t.id, timeoutMs: 60_000 });
    if (arrivals.length === before) throw new Error(`task ${i} finished '${done.status}' without a provider request`);
    if (i >= 2) samples.push(arrivals[before] - t0);
  }
  out['PERF-3'] = { p95: p95(samples), n: samples.length, samples };
  sock.close();
} catch (e) {
  out['PERF-3'] = { error: (e instanceof Error ? e.message : String(e)).split('\n')[0] };
} finally {
  try { await (engine as unknown as { close?: () => Promise<void> | void })?.close?.(); } catch { /* best effort */ }
  await fake.close();
  rmSync(home, { recursive: true, force: true });
}
console.log(JSON.stringify(out));
process.exit(0);
