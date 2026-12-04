import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { McpHttpClient } from '../src/mcp/http.ts';
import { Negotiation, MODERN_VERSION } from '../src/mcp/negotiation.ts';

test('Everything reference server: modern discovery, paginated tools and a real echo', async t => {
  // The upstream shutdown handler calls process.exit(0); it must never run inside the test runner.
  const server = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createApp } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server-everything/dist/transports/streamableHttp.js'))};
    const { app } = createApp();
    const s = app.listen(0, '127.0.0.1', () => process.send(s.address().port));
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { PATH: process.env.PATH } });
  const exit = once(server, 'exit');
  t.after(async () => { server.kill(); await exit; });
  const [port] = await once(server, 'message', { signal: AbortSignal.timeout(5000) });
  const methods: string[] = [];
  const client = new McpHttpClient({ url: `http://127.0.0.1:${port}/mcp`, fetch: (url, init) => {
    const headers = new Headers(init?.headers);
    const msg = JSON.parse(String(init?.body));
    methods.push(msg.method);
    assert.equal(headers.get('mcp-method'), msg.method);
    assert.equal(headers.get('mcp-protocol-version'), MODERN_VERSION);
    assert.equal(msg.params._meta['io.modelcontextprotocol/protocolVersion'], MODERN_VERSION);
    assert.equal(headers.has('mcp-session-id'), false);
    return fetch(url, init);
  } });
  t.after(() => client.close());
  await client.connect();
  const tools = await client.listTools();
  assert.ok(tools.some(t => t.name === 'echo'));
  const r = await client.callTool('echo', { message: 'reference handshake' });
  assert.match(JSON.stringify(r.content), /reference handshake/);
  assert.equal(methods[0], 'server/discover');
  assert.ok(!methods.includes('initialize'));
});

test('request capabilities narrow to offered supported extensions only', () => {
  const n = new Negotiation();
  for (const id of ['tasks', 'skills', 'ui']) {
    const key = 'io.modelcontextprotocol/' + id;
    n.accept({ extensions: { [key]: {}, 'vendor.example/other': {} } });
    assert.deepEqual(Object.keys(n.params({})._meta['io.modelcontextprotocol/clientCapabilities'].extensions ?? {}), [key]);
  }
  n.accept({});
  assert.deepEqual(n.params({})._meta['io.modelcontextprotocol/clientCapabilities'], {});
});
