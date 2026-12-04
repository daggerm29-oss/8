// R1.38 PERF-10: Environment Snapshot generation on the R1.23 automation fixture page in a real Chrome, alternating full
// and diff snapshots with a page change between samples. Prints one JSON line { "PERF-10": { p95, n } | { error } }.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findChrome } from '../../packages/engine/src/preview/browser.ts';
import { PageSession } from '../../packages/engine/src/preview/session.ts';
import { AUTOMATION_PAGE } from '../../packages/engine/test/support/automation-scenario.ts';
import { launchChrome } from '../../packages/engine/test/support/raw-chrome.ts';
import { p95 } from '../lib.mjs';

const out: Record<string, unknown> = {};
const outDir = mkdtempSync(join(tmpdir(), 'helix-bench-snap-'));
const server = createServer((_q, s) => { s.setHeader('content-type', 'text/html; charset=utf-8'); s.end(AUTOMATION_PAGE); });
let close: (() => void) | undefined;
try {
  const chrome = findChrome() ?? (process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .filter((root): root is string => Boolean(root))
        .map((root) => join(root, 'Google/Chrome/Application/chrome.exe')).find(existsSync)
    : undefined);
  if (!chrome) throw new Error('Chrome/Chromium not found');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const launched = await launchChrome(chrome);
  close = launched.close;
  const session = new PageSession(launched.cdp, { outDir });
  await session.navigate(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  const samples: number[] = [];
  for (let i = 0; i < 34; i++) {
    await launched.cdp.send('Runtime.evaluate', { expression: `document.body.insertAdjacentHTML('beforeend', '<p data-bench="${i}">row ${i}</p>')` });
    const t0 = performance.now();
    await session.snapshot({ full: i % 2 === 0 });
    if (i >= 4) samples.push(performance.now() - t0);
  }
  out['PERF-10'] = { p95: p95(samples), n: samples.length, samples };
} catch (e) {
  out['PERF-10'] = { error: (e instanceof Error ? e.message : String(e)).split('\n')[0] };
} finally {
  close?.();
  server.close();
  rmSync(outDir, { recursive: true, force: true });
}
console.log(JSON.stringify(out));
process.exit(0);
