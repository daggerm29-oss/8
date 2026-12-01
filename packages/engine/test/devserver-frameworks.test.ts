import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { DevServers, detectDevServer, ENV_YAML, readRecipe } from '../src/preview/devserver.ts';

const FIXTURES = resolve(import.meta.dirname, '../../../fixtures/m1/frameworks');
const expected = JSON.parse(readFileSync(join(FIXTURES, 'expected.json'), 'utf8')) as Record<string, { framework: string; port: number; command: string }>;

function app(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'helix-devfw-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  return root;
}

test('framework fixtures: 25 frameworks detected with framework, start command and port (F-PRV-1)', () => {
  const names = readdirSync(FIXTURES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.equal(names.length, 25);
  const misses: string[] = [];
  for (const name of names) {
    const r = detectDevServer(join(FIXTURES, name));
    const want = expected[name];
    if (!r || r.framework !== want.framework || r.port !== want.port || r.command !== want.command) misses.push(`${name}: got ${JSON.stringify(r && { framework: r.framework, port: r.port, command: r.command })}`);
  }
  console.log(`detected ${25 - misses.length}/25${misses.length ? `; misses: ${misses.join('; ')}` : ''}`);
  assert.ok(25 - misses.length >= 23, misses.join('\n'));
});

const SERVER = `const http = require('http'), fs = require('fs'), crypto = require('crypto');
const clients = new Set();
const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(fs.readFileSync('index.html')); });
srv.on('upgrade', (req, sock) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  clients.add(sock); sock.on('close', () => clients.delete(sock)); sock.on('error', () => clients.delete(sock));
});
fs.watch('index.html', () => { const p = Buffer.from(JSON.stringify({ type: 'update', path: '/index.html' })); for (const c of clients) c.write(Buffer.concat([Buffer.from([0x81, p.length]), p])); });
srv.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening on ' + process.env.PORT));
`;

test('recipe: the first healthy start persists .helix/env.yaml and later starts reuse it', async () => {
  const root = app({ 'package.json': JSON.stringify({ name: 'fx', scripts: { dev: 'node server.js --port 3311' } }), 'server.js': SERVER, 'index.html': '<h1>v1</h1>' });
  const devs = new DevServers();
  try {
    const first = await devs.start(root, { timeoutMs: 60_000 });
    assert.equal(first.recipeSource, 'detected');
    assert.equal(first.recipePersisted, true);
    assert.ok(existsSync(join(root, ENV_YAML)));
    assert.deepEqual({ ...readRecipe(root), source: undefined }, { command: 'npm run dev', port: 3311, framework: 'node', packageManager: 'npm', script: 'dev', install: 'npm install', source: undefined });
    devs.stop(root);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fx', scripts: { start: 'exit 7' } }));
    writeFileSync(join(root, ENV_YAML), readFileSync(join(root, ENV_YAML), 'utf8').replace('"npm run dev"', '"node server.js"'));
    const second = await devs.start(root, { timeoutMs: 60_000 });
    assert.equal(second.recipeSource, 'env.yaml');
    assert.equal(second.recipePersisted, false, 'an existing env.yaml is never overwritten');
    assert.equal(second.command, 'node server.js');
    assert.match(await (await fetch(second.url)).text(), /v1/);
  } finally {
    await devs.closeAll();
  }
});

test('HMR passthrough: an edit pushes an update over the HMR websocket through the forwarder, no reload', async () => {
  const root = app({ 'package.json': JSON.stringify({ name: 'fx', scripts: { dev: 'node server.js' } }), 'server.js': SERVER, 'index.html': '<h1>v1</h1>' });
  const devs = new DevServers({ persistRecipes: false });
  try {
    const info = await devs.start(root, { timeoutMs: 60_000 });
    assert.equal(existsSync(join(root, ENV_YAML)), false, 'persistRecipes: false leaves the workspace untouched');
    const ws = new WebSocket(info.url.replace('http', 'ws'));
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    const update = new Promise<string>((res) => ws.once('message', (m) => res(String(m))));
    writeFileSync(join(root, 'index.html'), '<h1>v2</h1>');
    assert.deepEqual(JSON.parse(await update), { type: 'update', path: '/index.html' });
    assert.equal(ws.readyState, WebSocket.OPEN, 'the HMR socket stays open (no full reload)');
    assert.match(await (await fetch(info.url)).text(), /v2/);
    ws.close();
  } finally {
    await devs.closeAll();
  }
});

/**
 * Live run (A-local on a machine with every toolchain, or CI): installs and starts each real fixture and requires
 * ≥ 23/25 healthy over TCP. Set HELIX_DEVSERVER_LIVE=1.
 */
test('framework fixtures: ≥ 23/25 start and are healthy over TCP (live toolchains)', { skip: process.env.HELIX_DEVSERVER_LIVE !== '1' && 'set HELIX_DEVSERVER_LIVE=1 (needs node, python, ruby, php, java, go, elixir, hugo, deno toolchains)' }, async () => {
  const healthy: string[] = [];
  const failed: string[] = [];
  for (const name of Object.keys(expected)) {
    const root = mkdtempSync(join(tmpdir(), `helix-live-${name}-`));
    cpSync(join(FIXTURES, name), root, { recursive: true });
    const recipe = detectDevServer(root)!;
    const devs = new DevServers({ persistRecipes: false });
    try {
      if (recipe.install) execSync(recipe.install, { cwd: root, stdio: 'ignore', timeout: 600_000 });
      await devs.start(root, { timeoutMs: 180_000, recipe });
      healthy.push(name);
    } catch (e) {
      failed.push(`${name}: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      await devs.closeAll();
    }
  }
  console.log(`healthy ${healthy.length}/25; failed: ${failed.join('; ') || 'none'}`);
  assert.ok(healthy.length >= 23, failed.join('\n'));
});
