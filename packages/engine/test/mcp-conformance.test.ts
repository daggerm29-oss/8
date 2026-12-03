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
