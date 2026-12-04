import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandbox, availableBackends, type SandboxBackend } from '../src/sandbox/sandbox.ts';
import { Db } from '../src/storage/db.ts';
import { TerminalHistory, TerminalWriteDenied, openTerminal, type Terminal, type TerminalCommand } from '../src/terminal/history.ts';

const backend = (['local-unshare', 'local-container', 'local-os'] as SandboxBackend[]).find((b) => availableBackends().includes(b));

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('agent and user terminals are separate PTYs; every command is stored with exit code and searchable (F-TRM-1)', { skip: !backend && 'no sandbox backend on this host' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helix-term-'));
  const root = join(dir, 'ws'); mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.txt'), 'x\n');
  const dbPath = join(dir, 'engine.sqlite');
  const db = new Db(dbPath);
  const history = new TerminalHistory(db);
  const sbx = new LocalSandbox('term_hist', root, { backend, lightMode: backend === 'local-os' });
  const seen: TerminalCommand[] = [];
  const open = (kind: 'agent' | 'user', label: string, agentMayRead = false) =>
    openTerminal(sbx, history, { ws: 'ws_1', kind, label, agentMayRead, cols: 100, rows: 30, onCommand: (c) => seen.push(c) });
  const run = async (t: Terminal, cmd: string, by: 'agent' | 'user') => {
    const before = seen.filter((c) => c.terminal === t.id).length;
    t.write(`${cmd}\r`, by);
    await until(`"${cmd}" to finish`, () => seen.filter((c) => c.terminal === t.id).length > before);
  };
  let agent: Terminal | undefined, user: Terminal | undefined;
  try {
    agent = open('agent', 'agent: build');
    user = open('user', 'user 1');
    assert.notEqual(agent.id, user.id);
    const agentOut: string[] = [];
    agent.watch((d) => agentOut.push(d)); // users can watch agent terminals

    await run(agent, 'export HX_SIDE=agent; echo hello-agent', 'agent');
    await run(agent, 'false', 'agent');
    await run(agent, '(exit 7)', 'agent');
    await run(user, 'echo "side=${HX_SIDE:-none}"', 'user');
    await run(user, 'ls /definitely-missing-xyz', 'user');
    await run(user, 'cd src && cat a.txt', 'user');
    user.write('\r', 'user'); // empty Enter must not duplicate the previous command
    await new Promise((r) => setTimeout(r, 400));

    // Separate PTYs: state set in the agent shell is invisible to the user shell.
    assert.match(user.transcript(), /side=none/);
    assert.match(agentOut.join(''), /hello-agent/);
    assert.doesNotMatch(agentOut.join(''), /\x1b\]633/, 'shell-integration markers are stripped from visible output');

    const a = agent.commands(), u = user.commands();
    assert.deepEqual(a.map((c) => [c.kind, c.command, c.exitCode]), [
      ['agent', 'export HX_SIDE=agent; echo hello-agent', 0], ['agent', 'false', 1], ['agent', '(exit 7)', 7],
    ]);
    assert.deepEqual(u.map((c) => [c.kind, c.command, c.exitCode]), [
      ['user', 'echo "side=${HX_SIDE:-none}"', 0], ['user', 'ls /definitely-missing-xyz', 2], ['user', 'cd src && cat a.txt', 0],
    ]);
    assert.match(a[0].output, /hello-agent/);
    assert.ok(u[2].cwd?.endsWith('/src'), `cwd recorded after cd: ${u[2].cwd}`);
    assert.ok(a.every((c) => c.startedAt <= c.endedAt));

    // Input never interleaves: the agent cannot type into a user terminal; a user only interrupts an agent one.
    assert.throws(() => user!.write('rm -rf .\r', 'agent'), TerminalWriteDenied);
    assert.throws(() => agent!.write('ls\r', 'user'), TerminalWriteDenied);
    const beforeInterrupt = agentOut.length;
    agent.write('\x03', 'user');
    assert.throws(() => user!.transcript('agent'), /policy/, 'agent reads user terminals only when policy allows');
    agent.takeOver();
    assert.equal(agent.kind, 'user');
    assert.throws(() => agent!.write('echo again\r', 'agent'), TerminalWriteDenied);
    // Bash can flush pending input while handling Ctrl-C. Wait for its replacement prompt before typing.
    await until('the prompt after Ctrl-C', () => /helix:[^\r\n]*[$#] /.test(agentOut.slice(beforeInterrupt).join('')));
    await run(agent, 'echo taken-over', 'user');
    const takenOver = agent.commands().at(-1);
    assert.equal(takenOver?.kind, 'user');
    assert.equal(takenOver.command, 'echo taken-over');
    assert.equal(takenOver.exitCode, 0);
    assert.match(takenOver.output, /(?:^|\n)taken-over\n/);

    const permitted = open('user', 'user 2 (shared)', true);
    await run(permitted, 'echo shared-with-agent', 'user');
    assert.match(permitted.transcript('agent'), /shared-with-agent/);
    permitted.kill();

    // Searchable through the index, and it survives an Engine restart (new DB handle).
    db.close();
    const reopened = new TerminalHistory(new Db(dbPath));
    assert.deepEqual(reopened.search('ws_1', 'hello').map((c) => c.command), ['export HX_SIDE=agent; echo hello-agent']);
    assert.deepEqual(reopened.search('ws_1', 'definitely missing').map((c) => c.exitCode), [2]);
    assert.deepEqual(reopened.search('ws_1', '', { failed: true }).map((c) => c.command), ['ls /definitely-missing-xyz', '(exit 7)', 'false']);
    assert.deepEqual(reopened.search('ws_1', '', { kind: 'agent' }).map((c) => c.command).reverse(), ['export HX_SIDE=agent; echo hello-agent', 'false', '(exit 7)']);
    assert.deepEqual(reopened.search('ws_1', 'a.txt').map((c) => c.command), ['cd src && cat a.txt'], 'matches command text');
    assert.equal(reopened.search('ws_other', 'hello').length, 0, 'scoped per workspace');
  } finally {
    agent?.kill(); user?.kill();
    sbx.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
