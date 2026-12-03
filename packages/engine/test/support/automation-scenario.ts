import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { A11yNode, EnvironmentSnapshot } from '../../src/preview/browser.ts';
import type { ActionResult, BrowserAction, RecordedStep } from '../../src/preview/session.ts';

/** Fixture app for the R1.23 Accept (F-PRV-5): a form, a select, hover/async/self-removing buttons, a tall page. */
export const AUTOMATION_PAGE = `<!doctype html><title>Automation Fixture</title><main><h1>Shop</h1>
<form id="f"><label>Item <input name="item" id="item"></label><button type="submit">Add</button></form>
<label>Size <select id="size"><option>Small</option><option>Large</option></select></label>
<button id="hov">Hover me</button>
<button id="load">Load</button>
<button id="rm">Remove me</button>
<button style="display:block;width:200px;height:100px;margin:0;border:0;padding:0">Swatch</button>
<p id="out">items: none | size: Small | tip: hidden</p>
<div id="slot"></div>
<div style="height:3000px"></div>
<a href="#end" id="end">Footer link</a></main>
<script>
const items = [], st = { size: 'Small', tip: 'hidden' };
const render = () => { document.getElementById('out').textContent = 'items: ' + (items.join(', ') || 'none') + ' | size: ' + st.size + ' | tip: ' + st.tip; };
document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); const i = document.getElementById('item'); if (i.value && !items.includes(i.value)) items.push(i.value); i.value = ''; render(); });
document.getElementById('size').addEventListener('change', (e) => { st.size = e.target.value; render(); });
document.getElementById('hov').addEventListener('mouseenter', () => { st.tip = 'shown'; render(); });
document.getElementById('load').addEventListener('click', () => setTimeout(() => { const h = document.createElement('h2'); h.textContent = 'Loaded'; document.getElementById('slot').append(h); }, 300));
document.getElementById('rm').addEventListener('click', (e) => e.currentTarget.remove());
</script>`;

const flat = (nodes: A11yNode[]): A11yNode[] => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
const strip = (nodes: A11yNode[]): unknown => nodes.map(({ ref, role, name, value, state, children }) => ({ ref, role, name, value, state: (state ?? []).filter((s) => s !== 'focused'), children: children ? strip(children) : undefined }));

export interface AutomationApi { act(a: BrowserAction): Promise<ActionResult>; snapshot(): Promise<EnvironmentSnapshot> }

/** Exercises every automation tool by ref, the stale-ref error and record → replay (R1.23 Accept). */
export async function automationScenario(api: AutomationApi, url: string): Promise<string[]> {
  const log: string[] = [];
  const okr = async (a: BrowserAction): Promise<Extract<ActionResult, { status: 'ok' }>> => {
    const r = await api.act(a);
    assert.equal(r.status, 'ok', `${a.action}: ${JSON.stringify(r).slice(0, 600)}`);
    log.push(`${a.action} ok`);
    return r as Extract<ActionResult, { status: 'ok' }>;
  };
  const text = async () => String((await okr({ action: 'eval', expression: 'document.getElementById("out").textContent' })).value);

  const nav = await okr({ action: 'navigate', url });
  const nodes = flat(nav.snapshot!.ui.tree);
  const ref = (role: string, name: string) => { const n = nodes.find((x) => x.role === role && x.name === name); assert.ok(n, `${role} "${name}" in ${JSON.stringify(nodes.map((x) => `${x.role}:${x.name}`))}`); return n.ref; };
  const item = ref('textbox', 'Item'), add = ref('button', 'Add'), size = ref('combobox', 'Size'), hov = ref('button', 'Hover me');
  const load = ref('button', 'Load'), rm = ref('button', 'Remove me'), swatch = ref('button', 'Swatch'), footer = ref('link', 'Footer link');

  const filled = await okr({ action: 'fill', ref: item, value: 'Apple' });
  assert.equal(flat(filled.snapshot!.ui.tree).find((n) => n.ref === item)?.value, 'Apple');
  await okr({ action: 'press', ref: item, key: 'Enter' });
  assert.match(await text(), /items: Apple \|/);
  await okr({ action: 'fill', ref: item, value: 'Pear' });
  await okr({ action: 'click', ref: add });
  assert.match(await text(), /items: Apple, Pear \|/);
  await okr({ action: 'select', ref: size, value: 'Large' });
  assert.match(await text(), /size: Large/);
  const badSelect = await api.act({ action: 'select', ref: size, value: 'Huge' });
  assert.equal(badSelect.status === 'error' && badSelect.code, 'NO_OPTION');
  await okr({ action: 'hover', ref: hov });
  assert.match(await text(), /tip: shown/);

  const down = await okr({ action: 'scroll', ref: footer });
  assert.ok(down.snapshot!.page.scroll.y > 0, `scrolled to footer: ${down.snapshot!.page.scroll.y}`);
  const up = await okr({ action: 'scroll', dy: -10_000 });
  assert.equal(up.snapshot!.page.scroll.y, 0);

  await okr({ action: 'click', ref: load });
  const loaded = await okr({ action: 'wait_for', condition: { text: 'Loaded' }, timeoutMs: 3000 });
  assert.ok(flat(loaded.snapshot!.ui.tree).some((n) => n.role === 'heading' && n.name === 'Loaded'));
  await okr({ action: 'wait_for', condition: { ref: rm, state: 'enabled' } });
  await okr({ action: 'wait_for', condition: { url: '^http://127\\.0\\.0\\.1:\\d+/' } });
  await okr({ action: 'wait_for', condition: { networkIdleMs: 200 } });
  await okr({ action: 'eval', expression: 'setTimeout(() => console.debug("[vite] hot updated: /src/App.jsx"), 150), true' });
  await okr({ action: 'wait_for', condition: { hmr: true }, timeoutMs: 3000 });
  const never = await api.act({ action: 'wait_for', condition: { text: 'never appears' }, timeoutMs: 300 });
  assert.equal(never.status === 'error' && never.code, 'TIMEOUT');

  const asserted = async (kind: Extract<BrowserAction, { action: 'assert' }>['kind'], target: string | undefined, expected: unknown, pass: boolean) => {
    const r = await okr({ action: 'assert', kind, ...(target !== undefined ? { target } : {}), ...(expected !== undefined ? { expected } : {}) });
    assert.equal(r.assertion?.pass, pass, JSON.stringify(r.assertion));
    assert.equal(r.assertion?.kind, kind);
    assert.ok('actual' in r.assertion!);
  };
  await asserted('visible', rm, undefined, true);
  await asserted('text', undefined, 'items: Apple, Pear', true);
  await asserted('text', item, 'zzz', false);
  await asserted('count', 'button "Swatch"', 1, true);
  await asserted('status', undefined, 200, true);
  await asserted('no_console_errors', undefined, undefined, true);
  await asserted('a11y', undefined, undefined, true);

  const region = await okr({ action: 'screenshot', region: { ref: swatch } });
  assert.ok(region.screenshot && existsSync(region.screenshot.path));
  assert.deepEqual([region.screenshot.w, region.screenshot.h], [200, 100]);
  const full = await okr({ action: 'screenshot' });
  assert.equal(full.screenshot!.w, 1280);
  assert.equal((await okr({ action: 'eval', expression: 'document.title' })).value, 'Automation Fixture');
  const thrown = await api.act({ action: 'eval', expression: 'missingFn()' });
  assert.equal(thrown.status === 'error' && thrown.code, 'EVAL_ERROR');

  await okr({ action: 'click', ref: rm });
  const stale = await api.act({ action: 'click', ref: rm });
  assert.equal(stale.status, 'error');
  assert.ok(stale.status === 'error' && stale.code === 'STALE_REF' && stale.ref === rm, JSON.stringify(stale).slice(0, 300));
  assert.ok(stale.status === 'error' && stale.freshSnapshot && !flat(stale.freshSnapshot.ui.tree).some((n) => n.ref === rm), 'fresh snapshot attached without the stale ref');
  const staleAgain = await api.act({ action: 'fill', ref: rm, value: 'x' });
  assert.equal(staleAgain.status === 'error' && staleAgain.code, 'STALE_REF', 'deterministic');
  log.push('stale_ref ok');

  await okr({ action: 'navigate', url });
  await okr({ action: 'record_start' });
  await okr({ action: 'fill', ref: item, value: 'Kiwi' });
  await okr({ action: 'press', ref: item, key: 'Enter' });
  await okr({ action: 'select', ref: size, value: 'Large' });
  await okr({ action: 'click', ref: rm });
  const recorded = await api.snapshot();
  const stop = await okr({ action: 'record_stop' });
  const steps: RecordedStep[] = stop.recording!.steps;
  assert.deepEqual(steps.map((s) => s.action), ['navigate', 'fill', 'press', 'select', 'click'], JSON.stringify(steps));
  assert.deepEqual(steps.find((s) => s.action === 'select'), { action: 'select', role: 'combobox', name: 'Size', value: 'Large' });
  assert.match(stop.recording!.spec, /page\.getByRole\("textbox", \{ name: "Item", exact: true \}\)\.fill\("Kiwi"\)/);
  assert.match(stop.recording!.spec, /getByRole\("button", \{ name: "Remove me", exact: true \}\)\.click\(\)/);

  await okr({ action: 'navigate', url });
  const before = await api.snapshot();
  assert.notEqual(before.ui.textDigest, recorded.ui.textDigest, 'reset before replay');
  const replay = await okr({ action: 'replay', steps });
  assert.equal(replay.replayed, steps.length);
  const after = await api.snapshot();
  assert.equal(after.ui.textDigest, recorded.ui.textDigest, 'replay reaches the same visible text');
  assert.deepEqual(strip(after.ui.tree), strip(recorded.ui.tree), 'replay reaches the same UI tree');
  log.push('record/replay ok');
  return log;
}
