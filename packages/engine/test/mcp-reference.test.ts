import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { McpHttpClient } from '../src/mcp/http.ts';
import { Negotiation, MODERN_VERSION } from '../src/mcp/negotiation.ts';

test('Everything reference server: modern discovery, paginated tools and a real echo', async t => {
  const path = '@modelcontextprotocol/server-everything/dist/transports/streamableHttp.js';
  const { createApp } = await import(path);
  const { app, shutdown } = createApp();
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await shutdown(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const methods: string[] = [];
  const client = new McpHttpClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, fetch: (url, init) => {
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
