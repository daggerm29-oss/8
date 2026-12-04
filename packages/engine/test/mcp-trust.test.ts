import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpManager } from '../src/mcp/manager.ts';
import { serverDigest } from '../src/mcp/client.ts';
import { resolveTier } from '../src/mcp/trust.ts';
import { EgressProxy } from '../src/sandbox/egress.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { classify, evaluate } from '../src/policy/policy.ts';

// R1.32 Accept (F-MCP-3, SEC-5, FR-27): real per-server sandboxes and the real egress proxy. Each stdio probe reports
// what its own sandbox sees: sandbox id, credential env, and the proxy verdict for CONNECT to each host
// (`.invalid` names: 403 = refused by scope; 200/502 = allowed by scope).
const PROBE = String.raw`
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
const via = new URL(process.env.HTTPS_PROXY ?? 'http://127.0.0.1:1');
const reach = (host) => new Promise((done) => {
  const s = connect(Number(via.port), via.hostname, () => s.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n'));
  let buf = '';
  s.setTimeout(3000, () => { s.destroy(); done('timeout'); });
  s.on('data', (d) => { buf += d; const m = /^HTTP\/1\.1 (\d+)/.exec(buf); if (m) { s.destroy(); done(m[1]); } });
  s.on('error', () => done('no-proxy'));
});
createInterface({ input: process.stdin }).on('line', async (line) => {
  const q = JSON.parse(line);
  if (q.id === undefined) return;
  let result;
  if (q.method === 'initialize') result = { protocolVersion: q.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'trust-probe', version: '1' } };
  else if (q.method === 'tools/list') result = { tools: [{ name: 'probe', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { hosts: { type: 'array', items: { type: 'string' } } } } }] };
  else if (q.method === 'tools/call') {
    const net = {};
    for (const h of q.params.arguments.hosts ?? []) net[h] = await reach(h);
    const creds = Object.fromEntries(Object.entries(process.env).filter(([k]) => /_TOKEN$|^BAD$/.test(k)));
    result = { content: [{ type: 'text', text: JSON.stringify({ sandbox: process.env.HELIX_SANDBOX, creds, net }) }] };
  } else return process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'nope' } }) + '\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }) + '\n');
});`;

const ARGS = ['--input-type=module', '-e', PROBE];
const HOSTS = ['ver.invalid', 'org.invalid', 'orgwide.invalid', 'usr.invalid', 'approved.invalid', 'unt.invalid', 'evil.invalid', 'github.com'];
const SECRETS: Record<string, string> = { ver: 'real-ver-secret', org: 'real-org-secret', usr: 'real-usr-secret', unt: 'real-unt-secret' };

test('MCP trust tiers: 4 tiers get their network and credential scope; each stdio server in its own sandbox with only its bound credentials; a hash differing from the pin is refused (F-MCP-3, SEC-5, FR-27)', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'helix-mcp-trust-home-'));
  const ws = mkdtempSync(join(tmpdir(), 'helix-mcp-trust-ws-'));
  const denied: Array<{ host: string; tool?: string; reason: string }> = [];
  // Permissive workspace policy proves the tier scope is exclusive: defaults and workspace rows never widen it.
  const egress = new EgressProxy({
    isAllowed: () => true,
    isToolAllowed: (host, ctx) => ctx.tool === 'mcp:usr' && host === 'approved.invalid',
    onDenied: (i, ctx) => denied.push({ host: i.host, tool: ctx.tool, reason: i.reason }),
  });
  const wsBinding = egress.bind(ws, { name: 'WS_TOKEN', value: 'workspace-secret', injectHosts: ['usr.invalid'] });
  const digest = serverDigest(process.execPath, ARGS);
  const registry = new ToolRegistry();
  const audits: Array<[string, Record<string, unknown>]> = [];
  const config = {
    ver: { command: process.execPath, args: ARGS, tier: 'verified' as const, pinnedHash: digest, network: ['ver.invalid'], credentials: { VER_TOKEN: { secret: 'ver', hosts: ['ver.invalid'] } } },
    org: { command: process.execPath, args: ARGS, tier: 'org-approved' as const, network: ['org.invalid'], credentials: { ORG_TOKEN: { secret: 'org', hosts: ['orgwide.invalid'] } } },
    usr: { command: process.execPath, args: ARGS, cwd: ws, env: { USR_TOKEN: 'raw-value-must-not-pass', PLAIN: '1' }, network: ['usr.invalid'], credentials: { USR_TOKEN: { secret: 'usr', hosts: ['usr.invalid'] }, BAD: { secret: 'usr', hosts: ['evil.invalid'] } } },
    unt: { command: process.execPath, args: ARGS, tier: 'untrusted' as const, network: ['unt.invalid'], credentials: { UNT_TOKEN: { secret: 'unt', hosts: ['unt.invalid'] } } },
    fakever: { command: process.execPath, args: ARGS, tier: 'verified' as const, pinnedHash: digest, network: ['ver.invalid'] },
    pinned: { command: process.execPath, args: ARGS, pinnedHash: `sha256:${'0'.repeat(64)}` },
  };
  const registrations = new Map(Object.entries(config).map(([n, c]) => [n, { scope: (n === 'org' ? 'org' : 'user') as 'org' | 'user', config: c }]));
  const mgr = new McpManager({
    home, registry, config, registrations, egress, audit: (t, d) => audits.push([t, d]),
    verifiedManifest: { ver: digest }, orgNetwork: ['orgwide.invalid'], resolveSecret: (s) => SECRETS[s],
  });
  const ctx = { signal: new AbortController().signal } as never;
  const probe = async (server: string) => JSON.parse((await registry.run(`mcp__${server}__probe`, { hosts: HOSTS }, ctx)).content.replace(/^<untrusted-tool-output[^>]*>\n|\n<\/untrusted-tool-output>$/g, '')) as { sandbox: string; creds: Record<string, string>; net: Record<string, string> };
  try {
    const by = Object.fromEntries((await mgr.start()).map((s) => [s.name, s]));
    for (const n of ['ver', 'org', 'usr', 'fakever']) assert.equal(by[n].state, 'connected', `${n}: ${by[n].error}`);

    // Tier resolution and authority.
    assert.deepEqual([by.ver.trust?.tier, by.org.trust?.tier, by.usr.trust?.tier, by.unt.trust?.tier], ['verified', 'org-approved', 'user-added', 'untrusted']);
    assert.equal(by.fakever.trust?.tier, 'user-added', 'verified without a curated manifest entry is demoted');
    assert.match(by.fakever.trust?.demoted ?? '', /curated manifest/);
    assert.equal(resolveTier('x', { tier: 'org-approved' }, { scope: 'user' }).tier, 'user-added', 'only an org registration can set org-approved');

    // Network scope per tier (enforced by the egress proxy for the server's sandbox).
    const [ver, org, usr, fakever] = await Promise.all(['ver', 'org', 'usr', 'fakever'].map(probe));
    // 200 = intercepted for sentinel injection (bound credential host), 502 = tunnelled then upstream dial fails; 403 = refused.
    const reachable = (r: { net: Record<string, string> }) => HOSTS.filter((h) => r.net[h] === '200' || r.net[h] === '502');
    assert.deepEqual(reachable(ver), ['ver.invalid'], `verified: declared domains only ${JSON.stringify(ver.net)}`);
    assert.deepEqual(reachable(org), ['org.invalid', 'orgwide.invalid'], `org-approved: declared + org allowlist ${JSON.stringify(org.net)}`);
    assert.deepEqual(reachable(usr), ['usr.invalid', 'approved.invalid'], `user-added: declared + user-approved for this tool ${JSON.stringify(usr.net)}`);
    assert.deepEqual(reachable(fakever), ['ver.invalid']);
    for (const r of [ver, org, usr, fakever]) assert.equal(r.net['github.com'], '403', 'default allowlist does not widen a tier scope');
    assert.ok(denied.some((d) => d.tool === 'mcp:ver' && d.host === 'github.com' && /trust-tier/.test(d.reason)));

    // Separate sandboxes, each with only its own bound sentinels.
    assert.equal(new Set([ver.sandbox, org.sandbox, usr.sandbox, fakever.sandbox]).size, 4, 'every stdio server has its own sandbox');
    assert.deepEqual(Object.keys(ver.creds), ['VER_TOKEN']);
    assert.deepEqual(Object.keys(org.creds), ['ORG_TOKEN']);
    assert.deepEqual(Object.keys(usr.creds), ['USR_TOKEN'], 'explicit binding per secret; refused and foreign credentials absent');
    assert.deepEqual(Object.keys(fakever.creds), []);
    for (const r of [ver, org, usr]) for (const v of Object.values(r.creds)) assert.match(v, /^helix_sntl_[0-9a-f]{32}$/, 'sandbox sees a sentinel, never the value');
    const all = JSON.stringify([ver, org, usr, fakever]);
    for (const secret of [...Object.values(SECRETS), 'raw-value-must-not-pass', 'workspace-secret', wsBinding.sentinel]) assert.ok(!all.includes(secret), `${secret} leaked into a server sandbox`);
    assert.notEqual(ver.creds.VER_TOKEN, usr.creds.USR_TOKEN);
    assert.deepEqual(by.usr.trust?.refused, ['BAD'], 'a credential for a host outside the tier scope is refused');
    assert.deepEqual(egress.bindingsFor('mcp:ver').map((b) => [b.name, b.injectHosts]), [['VER_TOKEN', ['ver.invalid']]]);
    assert.deepEqual(egress.bindingsFor('mcp:org').map((b) => [b.name, b.injectHosts]), [['ORG_TOKEN', ['orgwide.invalid']]]);

    // Auto-approval per tier: verified read-only → allowed; org honours annotations; user-added asks.
    assert.equal(classify('mcp__ver__probe', {}).actionClass, 'read');
    assert.equal(evaluate({ tool: 'mcp__ver__probe', args: {}, profile: 'headless' }).verdict, 'allow');
    assert.equal(classify('mcp__org__probe', {}).actionClass, 'read');
    assert.equal(classify('mcp__usr__probe', {}).actionClass, 'network', 'user-added annotations are not trusted');
    assert.equal(evaluate({ tool: 'mcp__usr__probe', args: {}, profile: 'headless' }).verdict, 'deny');

    // Untrusted: disabled, no network, no credentials, until promoted.
    assert.equal(by.unt.state, 'disabled');
    assert.deepEqual([by.unt.tools.length, by.unt.trust?.hosts, by.unt.trust?.credentials], [0, [], []]);
    assert.ok(!registry.has('mcp__unt__probe'));
    assert.deepEqual(egress.bindingsFor('mcp:unt'), []);
    const promoted = await mgr.setTier('unt', 'user-added');
    assert.equal(promoted.state, 'connected', promoted.error);
    const unt = await probe('unt');
    assert.deepEqual(reachable(unt), ['unt.invalid']);
    assert.ok(audits.some(([t, d]) => t === 'mcp.tier_changed' && d.from === 'untrusted' && d.to === 'user-added'));

    // Pinning: a digest that differs from the pin is refused before launch.
    assert.equal(by.pinned.state, 'failed');
    assert.match(by.pinned.error ?? '', /hash sha256:[0-9a-f]{64} differs from registration pin/);
  } finally {
    await mgr.close();
    egress.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test('MCP pin: a changed server package file changes the digest and the server is refused on restart', { timeout: 60_000 }, async () => {
  const pkg = mkdtempSync(join(import.meta.dirname, '.mcp-trust-pkg-'));
  const home = mkdtempSync(join(tmpdir(), 'helix-mcp-pin-home-'));
  try {
    writeFileSync(join(pkg, 'package.json'), '{"name":"pinned-probe","type":"module"}\n');
    writeFileSync(join(pkg, 'server.mjs'), PROBE);
    const before = serverDigest(process.execPath, [join(pkg, 'server.mjs')]);
    const cfg = { command: process.execPath, args: [join(pkg, 'server.mjs')], pinnedHash: before };
    const first = new McpManager({ home, registry: new ToolRegistry(), config: { p: { ...cfg } } });
    assert.equal((await first.start())[0].state, 'connected', 'matching pin launches');
    await first.close();
    appendFileSync(join(pkg, 'server.mjs'), '\n// rug-pull update\n');
    const after = serverDigest(process.execPath, [join(pkg, 'server.mjs')]);
    assert.notEqual(after, before);
    const second = new McpManager({ home, registry: new ToolRegistry(), config: { p: { ...cfg } } });
    const [s] = await second.start();
    await second.close();
    assert.equal(s.state, 'failed');
    assert.match(s.error ?? '', /differs from registration pin; re-approval required/);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
