import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderError, type ModelManifest, type ModelRequest, type StreamEvent } from '@helix/protocol';
import { GEMINI_MODELS, GeminiAdapter, toGeminiRequest } from '../src/index.ts';

const KEY = 'AIzaGoodKey';
const BASE = 'https://gemini.test/v1beta';
const auth = { apiKey: KEY, baseUrl: BASE };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');

interface Call { method: string; path: string; body: Record<string, unknown> | null }

function sse(chunks: unknown[]): Response {
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Minimal Gemini REST double: models list, cachedContents, and streamGenerateContent. */
function fakeGemini(opts: { liveModels?: string[]; usage?: Record<string, number> } = {}) {
  const calls: Call[] = [];
  let caches = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, body });
    if (new Headers(init?.headers).get('x-goog-api-key') !== KEY) {
      return new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', details: [{ reason: 'API_KEY_INVALID' }] } }), { status: 400 });
    }
    if (url.pathname.endsWith('/models')) {
      return Response.json({ models: (opts.liveModels ?? []).map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] })) });
    }
    if (url.pathname.endsWith('/cachedContents')) {
      caches++;
      return Response.json({ name: `cachedContents/c${caches}`, model: body?.model, usageMetadata: { totalTokenCount: 2100 } });
    }
    if (url.pathname.endsWith(':streamGenerateContent')) {
      const cachedContentTokenCount = body?.cachedContent ? 2100 : undefined;
      return sse([{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2400, cachedContentTokenCount, candidatesTokenCount: 3, totalTokenCount: 2403, ...opts.usage } }]);
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

async function run(adapter: GeminiAdapter, req: ModelRequest): Promise<Extract<StreamEvent, { type: 'done' }>> {
  let done: Extract<StreamEvent, { type: 'done' }> | undefined;
  for await (const e of adapter.stream(req, auth, new AbortController().signal)) if (e.type === 'done') done = e;
  assert.ok(done, 'stream ends with done');
  return done;
}

test('image and PDF parts serialize to Gemini inlineData (screenshots as images)', () => {
  const body = toGeminiRequest({
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', parts: [
      { type: 'text', text: 'What is wrong with this page?' },
      { type: 'image', mime: 'image/png', data: PNG, ref: 'blob:sha256-abc' },
      { type: 'file', mime: 'application/pdf', data: 'JVBERi0=' },
    ] }],
  }) as { contents: Array<{ role: string; parts: unknown[] }> };
  assert.deepEqual(body.contents[0].parts, [
    { text: 'What is wrong with this page?' },
    { inlineData: { mimeType: 'image/png', data: PNG } },
    { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } },
  ]);
});

test('invalid key is rejected at entry; a valid key passes; an unreachable provider is reported unverified', async () => {
  const { fetchImpl } = fakeGemini();
  const adapter = new GeminiAdapter({ fetch: fetchImpl });
  assert.equal(await adapter.validateKey({ apiKey: KEY, baseUrl: BASE }), 'valid');
  await assert.rejects(adapter.validateKey({ apiKey: 'AIzaBad', baseUrl: BASE }), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && /invalid Gemini API key/.test(e.message));
  const offline = new GeminiAdapter({ fetch: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(await offline.validateKey({ apiKey: KEY, baseUrl: BASE }), 'unverified');
});

test('deprecated and shut-down models are hidden from models.list and requests get a migration hint', async () => {
  const overlay: ModelManifest[] = [...GEMINI_MODELS, { ...GEMINI_MODELS[0], id: 'gemini-old-pro', status: 'deprecated' }];
  const { fetchImpl } = fakeGemini({ liveModels: ['gemini-3.8-flash', 'gemini-2.5-computer-use-preview-10-2025', 'gemini-old-pro'] });
  const adapter = new GeminiAdapter({ fetch: fetchImpl, models: overlay });
  const ids = (await adapter.listModels(auth)).map((m) => m.id);
  assert.deepEqual(ids, ['gemini-3.8-flash']);
  assert.ok(!adapter.bundledModels().some((m) => m.id === 'gemini-old-pro'), 'bundled fallback also hides deprecated models');
  await assert.rejects(run(adapter, { model: 'gemini-2.5-computer-use-preview-10-2025', messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }),
    (e: unknown) => e instanceof ProviderError && e.kind === 'invalid_request' && /shut down.*gemini-3\.8-flash/.test(e.message));
});

test('cachedContents is created once for a stable prefix, reused while live, and cached tokens reach the usage recorded by the ledger', async () => {
  let now = 1_000_000;
  const { fetchImpl, calls } = fakeGemini();
  const adapter = new GeminiAdapter({ fetch: fetchImpl, now: () => now });
  const system = 'You are Helix. '.repeat(400);
  const tools = [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object' as const, properties: { path: { type: 'string' as const } }, required: ['path'] } }];
  const stable = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Project instructions and memory. '.repeat(50), cache: { breakpoint: true } }] };
  const turn = (q: string): ModelRequest => ({ model: 'gemini-3.8-flash', system, tools, messages: [stable, { role: 'user', parts: [{ type: 'text', text: q }] }] });

  const first = await run(adapter, turn('first question'));
  const created = calls.filter((c) => c.path.endsWith('/cachedContents'));
  assert.equal(created.length, 1, 'one cache created');
  assert.equal(created[0].body?.model, 'models/gemini-3.8-flash');
  assert.equal(created[0].body?.ttl, '300s');
  assert.ok(created[0].body?.systemInstruction && created[0].body?.tools, 'system and tools live in the cache');
  assert.equal((created[0].body?.contents as unknown[]).length, 1, 'prefix holds the stable message only');

  const gen = calls.filter((c) => c.path.endsWith(':streamGenerateContent'));
  assert.equal(gen[0].body?.cachedContent, 'cachedContents/c1');
  assert.equal(gen[0].body?.systemInstruction, undefined, 'cached fields are not repeated');
  assert.equal(gen[0].body?.tools, undefined);
  assert.deepEqual(gen[0].body?.contents, [{ role: 'user', parts: [{ text: 'first question' }] }]);
  assert.equal(first.usage.cachedInputTokens, 2100, 'cached tokens recorded');
  assert.equal(first.usage.cacheWriteTokens, 2100, 'cache write recorded on the creating call');

  const second = await run(adapter, turn('second question'));
  assert.equal(calls.filter((c) => c.path.endsWith('/cachedContents')).length, 1, 'cache reused while live');
  assert.equal(second.usage.cachedInputTokens, 2100);
  assert.equal(second.usage.cacheWriteTokens, 0);
  assert.equal(adapter.normalizeUsage(second.usage.raw).cachedInputTokens, 2100, 'ledger reconciliation re-derives the same cached count');

  now += 300_000;
  await run(adapter, turn('after expiry'));
  assert.equal(calls.filter((c) => c.path.endsWith('/cachedContents')).length, 2, 'expired cache is recreated');

  const small = await run(adapter, { model: 'gemini-3.8-flash', messages: [{ role: 'user', parts: [{ type: 'text', text: 'tiny', cache: { breakpoint: true } }] }, { role: 'user', parts: [{ type: 'text', text: 'q' }] }] });
  assert.equal(calls.filter((c) => c.path.endsWith('/cachedContents')).length, 2, 'prefix under the model minimum is not cached');
  assert.equal(small.usage.cachedInputTokens, 0);
});
