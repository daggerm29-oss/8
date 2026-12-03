import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpStdioClient } from '../src/mcp/client.ts';

const modernServer = String.raw`
import { createInterface } from 'node:readline';
const methods = [];
for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  methods.push(method);
  const meta = params?._meta;
  const send = reply => console.log(JSON.stringify({jsonrpc:'2.0', id, ...reply}));
  if (meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28' || !meta['io.modelcontextprotocol/clientCapabilities'] || !meta['io.modelcontextprotocol/clientInfo']?.name) {
    send({error:{code:-32602,message:'missing request metadata'}});
  } else if (method === 'server/discover') {
    send({result:{supportedVersions:['2026-07-28'], serverInfo:{name:'modern',version:'1'}, capabilities:{tools:{}}}});
  } else if (method === 'tools/list') {
    send({result:{tools:[{name:'methods',description:methods.join(' '),inputSchema:{type:'object'}}]}});
  } else send({error:{code:-32601,message:'unsupported'}});
}`;

test('modern stdio sends metadata on discovery and subsequent calls without a legacy handshake', async () => {
  const client = new McpStdioClient({ command: process.execPath, args: ['--input-type=module', '-e', modernServer] });
  try {
    await client.connect();
    assert.equal(client.serverInfo?.name, 'modern');
    assert.equal((await client.listTools())[0].description, 'server/discover tools/list');
  } finally { await client.close(); }
});
