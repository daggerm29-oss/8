import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectKeychain } from '../src/vault/keychain.ts';

/**
 * R1.37 / FR-6 / F-AUTH-1: the real macOS Keychain through `/usr/bin/security`, no shim store. A throwaway keychain is made
 * the default and first in the search list for the test, then the user's originals are restored.
 */
const onMac = process.platform === 'darwin';
const SECURITY = '/usr/bin/security';
const sec = (...args: string[]) => spawnSync(SECURITY, args, { encoding: 'utf8' });

test('macOS Keychain stores, updates, reads and deletes secrets via security, never on argv', { skip: !onMac && 'macOS only' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'helix-kc-'));
  const kc = join(dir, 'helix-test.keychain-db');
  const pw = `helix-${process.pid}`;
  const origDefault = sec('default-keychain', '-d', 'user').stdout.trim().replace(/^"|"$/g, '');
  const origList = sec('list-keychains', '-d', 'user').stdout.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
  assert.equal(sec('create-keychain', '-p', pw, kc).status, 0);
  try {
    assert.equal(sec('unlock-keychain', '-p', pw, kc).status, 0);
    assert.equal(sec('set-keychain-settings', kc).status, 0);
    assert.equal(sec('list-keychains', '-d', 'user', '-s', kc, ...origList).status, 0);
    assert.equal(sec('default-keychain', '-d', 'user', '-s', kc).status, 0);

    const log = join(dir, 'argv.log');
    writeFileSync(join(dir, 'security'), `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${SECURITY} "$@"\n`);
    chmodSync(join(dir, 'security'), 0o755);
    const keychain = detectKeychain({ ...process.env, PATH: `${dir}:/usr/bin:/bin` }, 'darwin');
    assert.equal(keychain.kind, 'macos-keychain');

    const account = `r137-${process.pid}`;
    const secret = 'AIzaMac "quoted" \\back\\slash and spaces-7f3a';
    assert.equal(keychain.get(account), undefined);
    keychain.set(account, secret);
    assert.equal(keychain.get(account), secret);
    const stored = sec('find-generic-password', '-s', 'helix', '-a', account, '-w', kc);
    assert.equal(stored.status, 0, 'secret lives in the real keychain file');
    assert.equal(stored.stdout.replace(/\n$/, ''), secret);

    keychain.set(account, 'AIzaRotated-2');
    assert.equal(keychain.get(account), 'AIzaRotated-2', '-U updates in place');
    keychain.delete(account);
    assert.equal(keychain.get(account), undefined);

    const argv = readFileSync(log, 'utf8');
    assert.ok(argv.includes('add-generic-password') === false, 'writes go through `security -i` stdin');
    assert.ok(!argv.includes('AIzaMac') && !argv.includes('AIzaRotated'), 'secret never appears on argv');
    assert.ok(!readFileSync(kc).includes(Buffer.from('AIzaRotated')), 'keychain file is encrypted, not plaintext');
  } finally {
    if (origDefault) sec('default-keychain', '-d', 'user', '-s', origDefault);
    sec('list-keychains', '-d', 'user', '-s', ...origList);
    sec('delete-keychain', kc);
  }
});
