'use strict';
/**
 * User preview tabs (F-PRV-2, FR-21, architecture §17.1, §17.4): each tab is a WebContentsView bound to a loopback
 * dev-server URL and a browser context. Tabs with the same `contextId` share an in-memory partition (cookies and
 * storage); a new context isolates them ("logged-in" and "logged-out" side by side). Viewport presets, device
 * profiles and `prefers-color-scheme` are applied through CDP `Emulation.*` on `webContents.debugger`.
 */
const { WebContentsView, session } = require('electron');
const { VIEWPORT_PRESETS, DEVICE_PROFILES, COLOR_SCHEMES } = require('./security.cjs');

/**
 * HMR websocket messages (§17.5) observed over CDP `Network.webSocketFrameReceived`: the dev server's report that a
 * rebuild is ready (Vite `update`/`full-reload`, webpack-dev-server `ok`, Next.js `built`).
 */
function hmrFrame(payload) {
  let m;
  try { m = JSON.parse(payload); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  if (m.type === 'update' && Array.isArray(m.updates)) return { kind: 'update', paths: m.updates.map((u) => String((u && (u.path || u.acceptedPath)) || '')) };
  if (m.type === 'full-reload') return { kind: 'full-reload', paths: m.path ? [String(m.path)] : [] };
  if (m.action === 'built' || m.type === 'ok') return { kind: 'update', paths: [] };
  return null;
}

/** Console markers frameworks print once an update has been applied in the page. */
const HMR_APPLIED = [/^\[vite\] hot updated: /, /^\[Fast Refresh\] done/, /^\[HMR\] (Updated modules|App is up to date)/];

function createPreviewTabs({ getWindow, headless, emit }) {
  const tabs = new Map();
  let seq = 0;
  let contextSeq = 0;
  let active = null;
  let bounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
  const partitions = new Set();

  const describe = (t) => ({ tabId: t.tabId, origin: t.origin, route: t.route, url: t.url, viewport: t.viewport, deviceProfile: t.deviceProfile, colorScheme: t.colorScheme, browserKind: 'user', contextId: t.contextId, active: t.tabId === active });
  const list = () => ({ tabs: [...tabs.values()].map(describe), active });

  function partitionFor(contextId) {
    const name = `preview-${contextId}`;
    if (!partitions.has(name)) {
      partitions.add(name);
      const s = session.fromPartition(name);
      s.setPermissionRequestHandler((_wc, permission, callback) => { emit('permission.denied', { permission, partition: name }); callback(false); });
      s.setPermissionCheckHandler(() => false);
    }
    return name;
  }

  function layout() {
    const w = getWindow();
    for (const t of tabs.values()) {
      const show = bounds.visible && t.tabId === active;
      if (!headless && w && !w.isDestroyed()) {
        t.view.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
      }
      t.view.setVisible(show);
    }
  }

  async function cdp(t, method, params) {
    const dbg = t.view.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    return dbg.sendCommand(method, params);
  }

  async function applyEmulation(t) {
    const device = DEVICE_PROFILES[t.deviceProfile];
    const preset = VIEWPORT_PRESETS[t.viewport];
    const metrics = device || preset;
    if (metrics) {
      await cdp(t, 'Emulation.setDeviceMetricsOverride', { width: metrics.width, height: metrics.height, deviceScaleFactor: metrics.deviceScaleFactor || 1, mobile: !!metrics.mobile });
    } else if (headless) {
      await cdp(t, 'Emulation.setDeviceMetricsOverride', { width: Math.max(1, Math.round(bounds.width)) || 1024, height: Math.max(1, Math.round(bounds.height)) || 768, deviceScaleFactor: 1, mobile: false });
    } else {
      await cdp(t, 'Emulation.clearDeviceMetricsOverride', {});
    }
    await cdp(t, 'Emulation.setTouchEmulationEnabled', { enabled: !!(device && device.mobile) });
    await cdp(t, 'Emulation.setUserAgentOverride', { userAgent: device ? device.userAgent : t.view.webContents.session.getUserAgent() });
    const scheme = COLOR_SCHEMES[t.colorScheme];
    await cdp(t, 'Emulation.setEmulatedMedia', { media: '', features: [{ name: 'prefers-color-scheme', value: scheme || '' }] });
  }

  /** Browser Controller HMR observation (§17.5): enabled before the app loads so the HMR socket is seen from its start. */
  async function observeHmr(t) {
    const dbg = t.view.webContents.debugger;
    const pending = [];
    dbg.on('message', (_event, method, params) => {
      if (method === 'Network.webSocketFrameReceived') {
        const frame = hmrFrame(params && params.response && params.response.payloadData);
        if (!frame) return;
        if (frame.kind === 'full-reload') { emit('preview.hmr', { tabId: t.tabId, kind: 'full-reload', receivedAt: Date.now(), paths: frame.paths }); return; }
        pending.push({ receivedAt: Date.now(), paths: frame.paths });
        if (pending.length > 50) pending.shift();
      } else if (method === 'Runtime.consoleAPICalled') {
        const text = ((params && params.args) || []).map((a) => (typeof a.value === 'string' ? a.value : '')).join(' ');
        if (!HMR_APPLIED.some((re) => re.test(text))) return;
        const appliedAt = Date.now();
        const update = pending.shift();
        emit('preview.hmr', { tabId: t.tabId, kind: 'update', receivedAt: update ? update.receivedAt : null, appliedAt, latencyMs: update ? appliedAt - update.receivedAt : null, paths: update ? update.paths : [] });
      }
    });
    await cdp(t, 'Network.enable', {});
    await cdp(t, 'Runtime.enable', {});
  }

  function track(t) {
    const wc = t.view.webContents;
    wc.on('did-navigate', (_event, url) => emit('preview.navigated', { tabId: t.tabId, url }));
    const sync = () => {
      try { const u = new URL(wc.getURL()); t.url = u.href; t.origin = u.origin; t.route = u.pathname + u.search; } catch { /* about:blank */ }
    };
    wc.on('did-navigate', sync);
    wc.on('did-navigate-in-page', sync);
    wc.on('will-navigate', (event, target) => {
      try {
        const u = new URL(target);
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname.endsWith('.localhost')) return;
      } catch { /* invalid */ }
      event.preventDefault();
      emit('preview.navigation_blocked', { tabId: t.tabId });
    });
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('did-finish-load', () => { void applyEmulation(t).catch((e) => emit('preview.emulation_error', { tabId: t.tabId, message: e.message })); });
  }

  async function open({ url, contextId }) {
    const ctx = contextId || (active && tabs.get(active) ? tabs.get(active).contextId : `ctx-${++contextSeq}`);
    const tabId = `tab-${++seq}`;
    const view = new WebContentsView({
      webPreferences: { partition: partitionFor(ctx), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, webSecurity: true, offscreen: headless, spellcheck: false },
    });
    const t = { tabId, view, url, origin: '', route: '', viewport: 'responsive', deviceProfile: 'none', colorScheme: 'system', contextId: ctx };
    tabs.set(tabId, t);
    track(t);
    const w = getWindow();
    if (!headless && w && !w.isDestroyed()) w.contentView.addChildView(view);
    active = tabId;
    layout();
    // CDP commands never resolve on a webContents with no committed document, so commit about:blank first.
    await view.webContents.loadURL('about:blank');
    await observeHmr(t);
    await view.webContents.loadURL(url);
    await applyEmulation(t);
    emit('preview.tab_opened', { tabId, contextId: ctx });
    return describe(t);
  }

  async function navigate({ tabId, url }) {
    const t = must(tabId);
    await t.view.webContents.loadURL(url);
    return describe(t);
  }

  async function emulate({ tabId, viewport, device, colorScheme }) {
    const t = must(tabId);
    if (viewport !== undefined) { t.viewport = viewport; if (viewport !== 'responsive') t.deviceProfile = 'none'; }
    if (device !== undefined) t.deviceProfile = device;
    if (colorScheme !== undefined) t.colorScheme = colorScheme;
    await applyEmulation(t);
    return describe(t);
  }

  function focus({ tabId }) {
    must(tabId);
    active = tabId;
    layout();
    return list();
  }

  function close({ tabId }) {
    const t = must(tabId);
    tabs.delete(tabId);
    const w = getWindow();
    if (!headless && w && !w.isDestroyed()) { try { w.contentView.removeChildView(t.view); } catch { /* window gone */ } }
    try { if (t.view.webContents.debugger.isAttached()) t.view.webContents.debugger.detach(); } catch { /* destroyed */ }
    t.view.webContents.close();
    if (active === tabId) active = tabs.size ? [...tabs.keys()].pop() : null;
    layout();
    return list();
  }

  function setBounds(next) {
    bounds = next;
    layout();
    return { ok: true };
  }

  function must(tabId) {
    const t = tabs.get(tabId);
    if (!t) throw new Error(`unknown preview tab ${tabId}`);
    return t;
  }

  /** The window was replaced (renderer crash): re-parent live views onto it. */
  function reattach() {
    const w = getWindow();
    if (headless || !w || w.isDestroyed()) return;
    for (const t of tabs.values()) w.contentView.addChildView(t.view);
    layout();
  }

  return { open, navigate, emulate, focus, close, setBounds, list, reattach };
}

module.exports = { createPreviewTabs, hmrFrame };
