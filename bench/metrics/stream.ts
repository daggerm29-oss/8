// R1.38 PERF-13: UI event-stream latency, Engine bus publish → panel WebSocket notification, through the real
// Engine server, auth handshake and topic filter. Prints one JSON line { "PERF-13": { p95, n } | { error } }.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Engine, wsTransport } from '../../packages/engine/src/engine.ts';
import { p95 } from '../lib.mjs';

const require = createRequire(join(import.meta.dirname, '../../packages/engine/package.json'));
const { WebSocket } = require('ws') as typeof import('ws');
const { Methods, PROTOCOL_VERSION, RpcPeer } = await import(require.resolve('@helix/protocol'));

const home = mkdtempSync(join(tmpdir(), 'helix-bench-home-'));
const out: Record<string, unknown> = {};
let engine: Engine | null = null;
try {
  engine = new Engine({ home, recover: false, mcp: false, indexing: false, env: {} });
  const { port, token } = await engine.serve({ ui: false });
  const sock = await new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/`);
    s.once('open', () => resolve(s));
    s.once('error', reject);
  });
  const peer = new RpcPeer(wsTransport(sock));
  const pending = new Map<number, (t: number) => void>();
  peer.onNotification('event', (e: { topic: string; data: { i: number } }) => {
    if (e.topic === 'bench.ping') pending.get(e.data.i)?.(performance.now());
  });
  await peer.request(Methods.initialize, { clientName: 'bench', clientVersion: '0', protocolVersion: PROTOCOL_VERSION, token, topics: ['bench.*'] });
  const samples: number[] = [];
  for (let i = 0; i < 220; i++) {
    const got = new Promise<number>((resolve, reject) => {
      pending.set(i, resolve);
      setTimeout(() => reject(new Error(`event ${i} not delivered within 2 s`)), 2000).unref();
    });
    const t0 = performance.now();
    engine.bus.publish({ topic: 'bench.ping', ws: 'ws_bench', data: { i }, persist: 'log' });
    const t1 = await got;
    pending.delete(i);
    if (i >= 20) samples.push(t1 - t0);
    await new Promise((r) => setTimeout(r, 5));
  }
  out['PERF-13'] = { p95: p95(samples), n: samples.length };
  sock.close();
} catch (e) {
  out['PERF-13'] = { error: (e instanceof Error ? e.message : String(e)).split('\n')[0] };
} finally {
  try { await (engine as unknown as { close?: () => Promise<void> | void })?.close?.(); } catch { /* best effort */ }
  rmSync(home, { recursive: true, force: true });
}
console.log(JSON.stringify(out));
process.exit(0);
