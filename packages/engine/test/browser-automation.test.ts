import { sandboxProcAvailable } from '../src/sandbox/sandbox.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findChrome, PreviewBrowser } from '../src/preview/browser.ts';
import { compileToPlaywright } from '../src/preview/session.ts';
import { evaluate } from '../src/policy/policy.ts';
import { AUTOMATION_PAGE, automationScenario } from './support/automation-scenario.ts';

test('browser automation tools act by ref on a fixture app; stale refs return STALE_REF; recorded flows replay (F-PRV-5, FR-23)', { skip: findChrome() && sandboxProcAvailable() ? false : 'no Chrome/Chromium, or the sandbox cannot give a contained browser a private /proc on this host' }, async () => {
  const server = createServer((_q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8'); s.end(AUTOMATION_PAGE); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const browser = new PreviewBrowser({ outDir: mkdtempSync(join(tmpdir(), 'helix-auto-')) });
  try {
    const log = await automationScenario({ act: (a) => browser.act(a), snapshot: () => browser.snapshot() }, url);
    for (const tool of ['navigate', 'click', 'fill', 'select', 'press', 'scroll', 'hover', 'wait_for', 'assert', 'screenshot', 'eval', 'record_start', 'record_stop', 'replay']) assert.ok(log.includes(`${tool} ok`), `${tool} exercised`);
    assert.ok(log.includes('stale_ref ok') && log.includes('record/replay ok'));
  } finally {
    await browser.close();
    server.close();
  }
});

test('eval is policy-gated (browser.eval defaults to ask); other automation tools are not', () => {
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'interactive' }).verdict, 'ask');
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'interactive' }).approvalClass, 'browser.eval');
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'headless' }).verdict, 'deny');
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'headless', preapprove: ['browser.eval'] }).verdict, 'allow');
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'interactive', rules: { user: { 'browser.eval': 'allow' } } }).verdict, 'allow');
  assert.equal(evaluate({ tool: 'preview_eval', args: {}, profile: 'plan' }).verdict, 'deny');
  assert.equal(evaluate({ tool: 'preview_action', args: { action: 'click' }, profile: 'interactive' }).verdict, 'allow');
});

test('recorded steps compile to a Playwright test with role-based locators', () => {
  const spec = compileToPlaywright([{ action: 'navigate', url: 'http://127.0.0.1:5173/' }, { action: 'fill', role: 'textbox', name: 'Item', value: 'Kiwi "x"' }, { action: 'press', key: 'Enter', role: 'textbox', name: 'Item' }, { action: 'select', role: 'combobox', name: 'Size', value: 'Large' }, { action: 'click', role: 'button', name: 'Add' }, { action: 'press', key: 'Escape' }]);
  assert.match(spec, /^import \{ test \} from '@playwright\/test';/);
  assert.match(spec, /await page\.goto\("http:\/\/127\.0\.0\.1:5173\/"\);/);
  assert.match(spec, /getByRole\("textbox", \{ name: "Item", exact: true \}\)\.fill\("Kiwi \\"x\\""\);/);
  assert.match(spec, /getByRole\("textbox", \{ name: "Item", exact: true \}\)\.press\("Enter"\);/);
  assert.match(spec, /getByRole\("combobox", \{ name: "Size", exact: true \}\)\.selectOption\(\{ label: "Large" \}\);/);
  assert.match(spec, /getByRole\("button", \{ name: "Add", exact: true \}\)\.click\(\);/);
  assert.match(spec, /await page\.keyboard\.press\("Escape"\);/);
});
