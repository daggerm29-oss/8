'use strict';
/**
 * Electron hardening policy (SEC-13, architecture.md §5.1). Shared by the main process and the hardening
 * tests so the enforced policy and the verified policy are the same object.
 */

/** Enforced on every workbench response from the Engine origin. Scripts only from 'self'; never framed. */
const RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "worker-src 'self'",
  "font-src 'self' data:",
  "img-src 'self' data:",
  'frame-src http://127.0.0.1:* http://localhost:*',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'none'",
].join('; ');

/** Renderer: no Node, isolated world, Chromium sandbox, no webviews or subframe Node. */
function windowWebPreferences({ preload, offscreen = false }) {
  return Object.freeze({
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    enableBlinkFeatures: '',
    spellcheck: false,
    offscreen,
    preload,
  });
}

const MAX_URL = 2048;
const noPayload = (payload) => (payload === undefined || (isPlainObject(payload) && Object.keys(payload).length === 0) ? null : 'payload not accepted');

/** The complete IPC allowlist. Anything else is rejected by the main process. */
const IPC_CHANNELS = Object.freeze({
  'app.info': noPayload,
  'engine.connection': noPayload,
  'engine.status': noPayload,
  'shell.openExternal': (payload) => {
    if (!isPlainObject(payload) || Object.keys(payload).join() !== 'url' || typeof payload.url !== 'string') return 'payload must be { url: string }';
    if (payload.url.length > MAX_URL) return 'url too long';
    let parsed;
    try { parsed = new URL(payload.url); } catch { return 'invalid url'; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'invalid url scheme';
    if (parsed.username || parsed.password) return 'invalid url credentials';
    return null;
  },
  'preview.open': (p) => shape(p, { url: previewUrl, contextId: optional(contextId) }),
  'preview.navigate': (p) => shape(p, { tabId, url: previewUrl }),
  'preview.emulate': (p) => shape(p, { tabId, viewport: optional(oneOf(VIEWPORT_PRESETS)), device: optional(oneOf(DEVICE_PROFILES)), colorScheme: optional(oneOf(COLOR_SCHEMES)) }),
  'preview.focus': (p) => shape(p, { tabId }),
  'preview.close': (p) => shape(p, { tabId }),
  'preview.bounds': (p) => shape(p, { x: dip, y: dip, width: dip, height: dip, visible: bool }),
  'preview.list': noPayload,
});

/** Preview tabs (F-PRV-2, §17.4): viewport presets, device profiles and media emulation the main process applies. */
const VIEWPORT_PRESETS = Object.freeze({ responsive: null, mobile: { width: 375, height: 812 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 800 } });
const DEVICE_PROFILES = Object.freeze({
  none: null,
  'iphone-15': { width: 393, height: 852, deviceScaleFactor: 3, mobile: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  'pixel-8': { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36' },
  'ipad-air': { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
});
const COLOR_SCHEMES = Object.freeze({ system: null, light: 'light', dark: 'dark' });

/** Preview tabs only load loopback development servers (http on 127.0.0.1, localhost or *.localhost). */
function previewUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_URL) return 'url must be a string';
  let parsed;
  try { parsed = new URL(value); } catch { return 'invalid url'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'invalid url scheme';
  if (parsed.username || parsed.password) return 'invalid url credentials';
  if (!(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost'))) return 'preview urls must be loopback';
  return null;
}
const tabId = (v) => (typeof v === 'string' && /^tab-\d{1,9}$/.test(v) ? null : 'invalid tabId');
const contextId = (v) => (typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v) ? null : 'invalid contextId');
const dip = (v) => (Number.isFinite(v) && v >= 0 && v <= 100_000 ? null : 'invalid bounds');
const bool = (v) => (typeof v === 'boolean' ? null : 'expected boolean');
const oneOf = (table) => (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(table, v) ? null : 'unknown option');
const optional = (check) => Object.assign((v) => (v === undefined ? null : check(v)), { optional: true });
function shape(payload, fields) {
  if (!isPlainObject(payload)) return 'payload must be an object';
  const extra = Object.keys(payload).filter((k) => !Object.prototype.hasOwnProperty.call(fields, k));
  if (extra.length) return `unexpected fields: ${extra.join(', ')}`;
  for (const [k, check] of Object.entries(fields)) {
    if (!(k in payload) && !check.optional) return `${k} is required`;
    const problem = check(payload[k]);
    if (problem) return `${k}: ${problem}`;
  }
  return null;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * Validates one bridge message `{ id, channel, payload? }`.
 * Returns `{ ok: true, id, channel, payload }` or `{ ok: false, id, error }` (id is null when unusable).
 */
function validateIpcRequest(message) {
  const id = isPlainObject(message) && Number.isSafeInteger(message.id) && message.id > 0 ? message.id : null;
  if (id === null) return { ok: false, id: null, error: 'IPC request must have a positive integer id' };
  const extra = Object.keys(message).filter((k) => k !== 'id' && k !== 'channel' && k !== 'payload');
  if (extra.length) return { ok: false, id, error: `IPC request has unexpected fields: ${extra.join(', ')}` };
  if (typeof message.channel !== 'string' || message.channel.length > 64) return { ok: false, id, error: 'IPC channel must be a string' };
  if (!Object.prototype.hasOwnProperty.call(IPC_CHANNELS, message.channel)) return { ok: false, id, error: `IPC channel not allowed: ${message.channel}` };
  const problem = IPC_CHANNELS[message.channel](message.payload);
  if (problem) return { ok: false, id, error: `invalid ${message.channel} payload: ${problem}` };
  return { ok: true, id, channel: message.channel, payload: message.payload };
}

/** Parses a CSP header into `{ directive: [sources] }`. */
function parseCsp(header) {
  const out = {};
  for (const part of String(header).split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) out[name.toLowerCase()] = sources;
  }
  return out;
}

/** Returns the SEC-13 violations of a CSP header (empty when compliant). */
function cspViolations(header) {
  const csp = parseCsp(header);
  const problems = [];
  const scripts = csp['script-src'] ?? csp['default-src'];
  if (!scripts) problems.push('no script-src or default-src');
  else {
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", '*', 'data:', 'http:', 'https:']) if (scripts.includes(bad)) problems.push(`script-src allows ${bad}`);
  }
  const ancestors = csp['frame-ancestors'];
  if (!ancestors) problems.push('no frame-ancestors');
  else if (ancestors.some((s) => s === '*' || s === 'http:' || s === 'https:')) problems.push(`frame-ancestors allows ${ancestors.join(' ')}`);
  if (!csp['object-src'] || !csp['object-src'].includes("'none'")) problems.push("object-src is not 'none'");
  if (!csp['base-uri']) problems.push('no base-uri');
  return problems;
}

module.exports = { RENDERER_CSP, IPC_CHANNELS, VIEWPORT_PRESETS, DEVICE_PROFILES, COLOR_SCHEMES, windowWebPreferences, validateIpcRequest, parseCsp, cspViolations };
