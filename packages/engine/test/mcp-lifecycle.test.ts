import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ManagedMcp } from '../src/mcp/lifecycle.ts';
import { McpStdioClient } from '../src/mcp/client.ts';

const server = `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
 const { id, method } = JSON.parse(line);
 if (method === 'tools/call' && process.env.CRASH === '1') process.exit(3);
 const result = method === 'server/discover' ? {supportedVersions:['2026-07-28'],capabilities:{tools:{}}} : method === 'tools/list' ? {tools:[{name:'echo',inputSchema:{type:'object'}}]} : method === 'tools/call' ? {content:[{type:'text',text:'alive'}]} : {};
 console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
}`;

async function until(predicate: () => boolean) {
  const end = Date.now() + 10_000;
  while (!predicate()) { assert.ok(Date.now() < end, 'expected lifecycle transition'); await delay(10); }
}

test('crashed sandboxed server restarts after backoff; idle shutdown and lazy wake do not replay the call', async t => {
  const starts: number[] = [];
  const changes: Array<[string, number]> = [];
  const m = new ManagedMcp(() => {
    starts.push(Date.now());
    return new McpStdioClient({command: process.execPath, args:['--input-type=module','-e',server], env:{CRASH: starts.length === 1 ? '1':'0'}});
  }, {healthMs:100, idleMs:600, backoffMs:100, changed:(s) => changes.push([s, Date.now()])});
  t.after(() => m.close());
  const original = await m.start();
  await assert.rejects(m.callTool('echo', {}), /exited/);
  await until(() => changes.filter(([s]) => s === 'connected').length === 2);
  assert.ok(starts[1] - changes.find(([s]) => s === 'failed')![1] >= 95);
  assert.equal(original.running, false);
  const replacement = await m.wake();
  assert.equal((await m.callTool('echo', {})).content[0].text, 'alive');
  await until(() => changes.at(-1)?.[0] === 'stopped' && !replacement.running);
  await Promise.all([m.wake(), m.wake()]);
  assert.equal(starts.length, 3);
});
