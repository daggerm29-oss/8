import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registrationsFor } from '../src/mcp/scopes.ts';
import { headerBindings, mirrorParameters } from '../src/mcp/headers.ts';
import './mcp-modern-stdio.test.ts';
import './mcp-reference.test.ts';
import './mcp-lifecycle.test.ts';

import { createServer } from 'node:http';
import { once } from 'node:events';
import { WorkspaceMcp } from '../src/mcp/workspaces.ts';
import { ToolRegistry, type ToolContext } from '../src/tools/registry.ts';
import { evaluate } from '../src/policy/policy.ts';

test('concurrent workspace MCP views dispatch and authorize identical names independently, then revoke one root', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'helix-mcp-views-'));
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const {method, id} = JSON.parse(text);
    const result = method === 'server/discover' ? {supportedVersions:['2026-07-28'], serverInfo:{name:'views',version:'1'}, capabilities:{tools:{}}}
      : method === 'tools/list' ? {tools:[{name:'who', description:req.url, inputSchema:{type:'object'}}]}
      : {content:[{type:'text',text:`called ${req.url}`}]};
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const home = join(tmp,'home'); mkdirSync(home);
  const views = new WorkspaceMcp({home}, () => new ToolRegistry());
  t.after(async () => {await views.close(); server.close(); rmSync(tmp,{recursive:true,force:true});});
  const roots = ['alpha','beta'].map(label => {
    const root = join(tmp,label); mkdirSync(join(root,'.helix'),{recursive:true});
    const port = (server.address() as import('node:net').AddressInfo).port;
    const url = `http://127.0.0.1:${port}/${label}`;
    writeFileSync(join(root,'.helix','mcp.json'), JSON.stringify({servers:{shared:{url,pinnedVersion:'1',alwaysAllow:label === 'alpha' ? ['who'] : []},changed:{url,pinnedVersion:'2'}}}));
    return root;
  });
  const [a,b] = await Promise.all(roots.map(root => views.forRoot(root,true)));
  const tool = 'mcp__shared__who';
  for (const [view, label] of [[a,'alpha'],[b,'beta']] as const) {
    assert.equal(view.registry.has('mcp__changed__who'),false);
    assert.match(view.manager.list().find(server => server.name === 'changed')?.error ?? '', /version differs/);
    assert.match(view.registry.specs().find(s => s.name === tool)!.description, new RegExp(label));
    assert.equal(evaluate({tool,args:{},profile:'interactive',classes:view.classes}).verdict,label === 'alpha' ? 'allow' : 'ask');
    const out = await view.registry.run(tool,{}, {signal: new AbortController().signal} as ToolContext);
    assert.match(out.content,new RegExp(`called /${label}`));
    assert.throws(() => view.manager.alwaysAllow(tool),/workspace-managed/);
  }
  assert.equal(evaluate({tool,args:{},profile:'interactive'}).verdict,'ask');
  views.invalidate(roots[0]);
  assert.equal(a.current(),false);
  assert.equal((await views.forRoot(roots[0],false)).registry.has(tool),false);
  assert.equal(await views.forRoot(roots[1],true),b);
});

test('routing headers accept only static primitive paths and encode unsafe values', () => {
  const value = {type:'string','x-mcp-header':'Region'};
  const bindings = headerBindings({properties:{target:{properties:{region:value}}}});
  assert.ok(bindings);
  const h = new Headers();
  mirrorParameters(h, bindings, {target:{region:'北'}});
  assert.equal(h.get('mcp-param-region'), '=?base64?' + Buffer.from('北').toString('base64') + '?=');
  assert.equal(headerBindings({items:{properties:{region:value}}}), null);
  assert.equal(headerBindings({properties:{a:value,b:{...value,'x-mcp-header':'region'}}}), null);
});

test('org overrides workspace overrides user; untrusted workspaces are never read, and credentials never merge', t => {
  const root = mkdtempSync(join(tmpdir(), 'helix-mcp-scopes-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const home = join(root, 'home'), org = join(home, 'org'), repo = join(root, 'repo'), project = join(repo, '.helix');
  for (const dir of [org, project]) mkdirSync(dir, {recursive:true});
  const write = (dir: string, servers: object) => writeFileSync(join(dir,'mcp.json'),JSON.stringify({servers}));
  write(home, {svc:{url:'https://user.invalid',headers:{Authorization:'user-only'}},other:{enabled:false}});
  write(project,{svc:{url:'https://workspace.invalid'},admin:{enabled:true}});
  write(org,{admin:{enabled:false}});
  const trusted = registrationsFor(home, {root:repo, trusted:true});
  assert.deepEqual(trusted.get('svc'), {scope:'workspace',config:{url:'https://workspace.invalid'}});
  assert.deepEqual(trusted.get('admin'), {scope:'org',config:{enabled:false}});
  assert.equal(trusted.get('other')?.scope,'user');
  writeFileSync(join(project,'mcp.json'), 'not json');
  assert.equal(registrationsFor(home, {root:repo, trusted:false}).get('svc')?.scope,'user');
});
