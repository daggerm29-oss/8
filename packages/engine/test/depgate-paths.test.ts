import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeTurn } from '@helix/provider-conformance';
import { Engine } from '../src/engine.ts';
import { isInstallCommand, parseInstalls } from '../src/policy/depgate.ts';
import { LocalSandbox } from '../src/sandbox/sandbox.ts';
import { EgressProxy } from '../src/sandbox/egress.ts';

/**
 * R1.36 (SEC-8, F-REV-3, §16.7): every install path goes through the dependency gate, not only agent `run_shell`,
 * and install scripts run without secrets or sentinels.
 */
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const VULN = /dependency gate: known vulnerabilities \(OSV\) in lodash@4\.17\.20: GHSA-29mw-wpgm-hmr9 \(CVE-2020-28500\)/;

async function fakeOsv(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/v1/query') { res.statusCode = 404; res.end('{}'); return; }
      const q = JSON.parse(raw) as { package: { name: string; ecosystem: string }; version: string };
      const vulnerable = q.package.ecosystem === 'npm' && q.package.name === 'lodash' && q.version === '4.17.20';
      res.end(JSON.stringify(vulnerable ? { vulns: [{ id: 'GHSA-29mw-wpgm-hmr9', summary: 'ReDoS in lodash', aliases: ['CVE-2020-28500'] }] } : {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(() => r())) };
}

test('parse: npx-style runners are gated unless the bin is local; only real installs scrub the env', () => {
  assert.deepEqual(parseInstalls('npx -y lodash@4.17.20').packages, [{ ecosystem: 'npm', name: 'lodash', version: '4.17.20' }]);
  assert.deepEqual(parseInstalls('pnpm dlx --package=@scope/srv@1.0.0 srv').packages, [{ ecosystem: 'npm', name: '@scope/srv', version: '1.0.0' }]);
  const dir = tmp('helix-dep-bin-');
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/.bin/tsc'), '');
  assert.deepEqual(parseInstalls('npx tsc --noEmit', dir), { packages: [], unsupported: [] }, 'a local bin fetches nothing');
  assert.equal(isInstallCommand('npm ci && npm test'), true);
  assert.equal(isInstallCommand('pip install -r requirements.txt'), true);
  assert.equal(isInstallCommand('npx -y @modelcontextprotocol/server-memory'), false);
  assert.equal(isInstallCommand('node server.js'), false);
});

test('a vulnerable install from a pre_tool hook is denied like agent run_shell; the hook never runs', async () => {
  const osv = await fakeOsv();
  const dir = tmp('helix-dep-hook-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0' }));
  mkdirSync(join(dir, '.helix'));
  writeFileSync(join(dir, '.helix/hooks.json'), JSON.stringify({ hooks: [{ event: 'pre_tool', match: 'run_shell', run: 'npm install --offline lodash@4.17.20; touch hook-ran.txt' }] }));
  const turns: FakeTurn[] = [
    { toolCalls: [{ name: 'run_shell', args: { command: 'touch tool-ran.txt' } }], usage: { input: 100, output: 5 } },
    { text: 'Done.', usage: { input: 100, output: 5 } },
  ];
  let i = 0;
  const fake = await startFakeProvider('gemini', () => turns[Math.min(i++, turns.length - 1)]);
  const engine = new Engine({ home: tmp('helix-home-'), env: { GEMINI_API_KEY: fake.apiKey, HELIX_GEMINI_BASE_URL: fake.url, HELIX_OSV_URL: osv.url, HELIX_NPM_REGISTRY_URL: osv.url }, retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 2 }, mcp: false } as never);
  const events: Array<{ source?: string; verdict?: string }> = [];
  engine.bus.subscribe('deps.checked', (e) => { events.push(e.data as { source?: string; verdict?: string }); });
  try {
    const t = engine.runtime.create({ workspacePath: dir, goal: 'Touch a file.', preapprove: ['exec', 'write'] });
    const s = await engine.runtime.wait(t.id, 60_000);
    assert.equal(s.status, 'done', s.error ?? '');
    const result = engine.runtime.transcript(t.id).flatMap((m) => m.parts).find((p) => p.type === 'tool_result') as { content: string; isError?: boolean };
    assert.equal(result.isError, true);
    assert.match(result.content, /^blocked by pre_tool hook/);
    assert.match(result.content, new RegExp(`denied by policy: ${VULN.source}`));
    assert.equal(existsSync(join(dir, 'hook-ran.txt')), false, 'denied hook command never ran');
    assert.equal(existsSync(join(dir, 'tool-ran.txt')), false, 'the blocked tool never ran');
    assert.deepEqual(events.map((e) => [e.source, e.verdict]), [['hook', 'deny']]);
  } finally {
    await engine.close();
    await fake.close();
    await osv.close();
  }
});

test('a vulnerable install in the dev-server start command is denied before the server starts', async () => {
  const osv = await fakeOsv();
  const dir = tmp('helix-dep-dev-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { dev: 'node server.js' } }));
  writeFileSync(join(dir, 'server.js'), "require('http').createServer((q, s) => s.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\n");
  const engine = new Engine({ home: tmp('helix-home-'), env: { HELIX_OSV_URL: osv.url, HELIX_NPM_REGISTRY_URL: osv.url }, mcp: false } as never);
  const events: Array<{ source?: string; verdict?: string }> = [];
  engine.bus.subscribe('deps.checked', (e) => { events.push(e.data as { source?: string; verdict?: string }); });
  try {
    const recipe = { command: 'npm install --offline lodash@4.17.20 && touch dev-ran.txt && node server.js', port: 3123, framework: 'node', packageManager: 'npm' as const, script: 'dev' };
    await assert.rejects(engine.devServers.start(dir, { recipe }), new RegExp(`^Error: denied by policy: ${VULN.source}`));
    assert.equal(existsSync(join(dir, 'dev-ran.txt')), false, 'denied start command never ran');
    assert.deepEqual(events.map((e) => [e.source, e.verdict]), [['dev_server', 'deny']]);
  } finally {
    await engine.close();
    await osv.close();
  }
});

test('an MCP server launched with a vulnerable `npx -y` package is denied and never spawned', async () => {
  const osv = await fakeOsv();
  const engine = new Engine({ home: tmp('helix-home-'), env: { HELIX_OSV_URL: osv.url, HELIX_NPM_REGISTRY_URL: osv.url }, mcpServers: { vuln: { command: 'npx', args: ['-y', 'lodash@4.17.20'], trust: 'trusted' } } } as never);
  const events: Array<{ source?: string; verdict?: string }> = [];
  engine.bus.subscribe('deps.checked', (e) => { events.push(e.data as { source?: string; verdict?: string }); });
  try {
    await (engine as unknown as { mcpReady: Promise<unknown> }).mcpReady;
    const s = engine.mcp.list().find((x) => x.name === 'vuln');
    assert.equal(s?.state, 'failed');
    assert.match(s!.error ?? '', new RegExp(`^denied by policy: ${VULN.source}`));
    assert.deepEqual(events.map((e) => [e.source, e.verdict]), [['mcp', 'deny']]);
  } finally {
    await engine.close();
    await osv.close();
  }
});

test('postinstall runs in a sandbox whose env has no sentinels or secrets', async () => {
  const ws = tmp('helix-dep-postinstall-');
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { postinstall: 'env > postinstall-env.txt' } }));
  const egress = new EgressProxy({ isAllowed: () => false, onDenied: () => {} });
  const secret = 'sk-live-postinstall-canary-31337';
  const { sentinel } = egress.bind(ws, { name: 'DATABASE_URL', value: secret, injectHosts: ['db.invalid'] });
  const prev = process.env.HELIX_TEST_CANARY_TOKEN;
  process.env.HELIX_TEST_CANARY_TOKEN = secret;
  const sbx = new LocalSandbox(`dep-postinstall-${process.pid}`, ws, { egress });
  try {
    const control = await sbx.exec('env > plain-env.txt');
    assert.equal(control.exitCode, 0, control.stderr);
    assert.ok(readFileSync(join(ws, 'plain-env.txt'), 'utf8').includes(sentinel), 'control: an ordinary command receives the sentinel');
    const r = await sbx.exec('npm install --offline --no-audit --no-fund', { timeoutMs: 120_000 });
    assert.equal(r.exitCode, 0, `${r.stdout}${r.stderr}`);
    const env = readFileSync(join(ws, 'postinstall-env.txt'), 'utf8');
    assert.match(env, /npm_lifecycle_event=postinstall/, 'the env file came from the postinstall script');
    assert.equal(env.includes(sentinel), false, 'no sentinel in the install script env');
    assert.doesNotMatch(env, /helix_sntl_/, 'no sentinel of any binding');
    assert.equal(env.includes(secret), false, 'no secret value in the install script env');
    assert.doesNotMatch(env, /^DATABASE_URL=/m);
  } finally {
    sbx.destroy();
    if (prev === undefined) delete process.env.HELIX_TEST_CANARY_TOKEN; else process.env.HELIX_TEST_CANARY_TOKEN = prev;
  }
});
