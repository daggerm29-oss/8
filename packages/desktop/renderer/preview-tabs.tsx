import { useEffect, useRef, useState, type FormEvent } from "react";
import { t } from "./i18n";
import { rpc, useRpc } from "./rpc";
import { useWorkbench } from "./state";

const ROOT_ROUTE = "/";
type PreviewTab = { tabId: string; origin: string; route: string; url: string; viewport: string; deviceProfile: string; colorScheme: string; contextId: string; active: boolean };
type TabList = { tabs: PreviewTab[]; active: string | null };
type Route = { path: string; method: string; framework: string };

const VIEWPORTS = ["responsive", "mobile", "tablet", "desktop"] as const;
const DEVICES = ["none", "iphone-15", "pixel-8", "ipad-air"] as const;
const SCHEMES = ["system", "light", "dark"] as const;

const invoke = <T,>(channel: string, payload?: unknown) => window.helixDesktop!.invoke(channel, payload) as Promise<T>;

/** Multi-tab preview (F-PRV-2, FR-21, §17.4): Electron WebContentsView tabs driven through the preload bridge. */
export function DesktopPreview() {
  const workspace = useWorkbench((state) => state.workspace);
  const [list, setList] = useState<TabList>({ tabs: [], active: null });
  const [address, setAddress] = useState("");
  const [base, setBase] = useState("");
  const [message, setMessage] = useState<string>(t("no_development_server_running_c05797"));
  const [busy, setBusy] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const routes = useRpc<{ routes: Route[] }>("preview.routes", { workspacePath: workspace }, !!workspace);
  const active = list.tabs.find((tab) => tab.tabId === list.active) ?? null;

  const refresh = async () => {
    const next = await invoke<TabList>("preview.list");
    setList(next);
    const current = next.tabs.find((tab) => tab.tabId === next.active);
    if (current) setAddress(current.url);
  };

  useEffect(() => {
    void refresh();
    const node = host.current;
    if (!node) return;
    const report = () => {
      const r = node.getBoundingClientRect();
      void invoke("preview.bounds", { x: r.left, y: r.top, width: r.width, height: r.height, visible: true });
    };
    const observer = new ResizeObserver(report);
    observer.observe(node);
    window.addEventListener("resize", report);
    report();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
      void invoke("preview.bounds", { x: 0, y: 0, width: 0, height: 0, visible: false });
    };
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resolveUrl = (input: string) => new URL(input.trim() || "/", active?.url || base || "http://127.0.0.1/").href;

  const start = () => run(async () => {
    setMessage(t("starting_sandboxed_development_server_ba8f59"));
    const result = await rpc.call<{ url: string }>("preview.start", { workspacePath: workspace });
    setBase(result.url);
    setMessage(result.url);
    if (!active) await invoke("preview.open", { url: result.url });
  });

  const go = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const url = resolveUrl(address);
      if (active) await invoke("preview.navigate", { tabId: active.tabId, url });
      else await invoke("preview.open", { url });
    });
  };

  const openTab = (isolated: boolean) => run(async () => {
    const url = resolveUrl(address);
    await invoke("preview.open", isolated ? { url, contextId: `ctx-${Date.now().toString(36)}` } : { url });
  });

  const emulate = (patch: { viewport?: string; device?: string; colorScheme?: string }) => {
    if (active) void run(() => invoke("preview.emulate", { tabId: active.tabId, ...patch }));
  };

  return (
    <section className="tool-panel preview-panel" aria-label={t("application_preview_05908c")}>
      <div className="toolbar">
        <h2>{t("preview_324b13")}</h2>
        <button disabled={!workspace || busy} onClick={() => void start()}>
          {t("start_preview_a27536")}</button>
        <button disabled={busy || (!active && !base)} onClick={() => void openTab(false)}>
          {t("new_preview_tab_3f1a2c")}</button>
        <button disabled={busy || (!active && !base)} onClick={() => void openTab(true)}>
          {t("new_isolated_session_tab_8d4e1b")}</button>
      </div>
      <div role="tablist" aria-label={t("preview_tabs_5c2e9a")} className="preview-tabs">
        {list.tabs.map((tab, i) => (
          <span key={tab.tabId} className="preview-tab">
            <button
              role="tab"
              aria-selected={tab.active}
              data-context={tab.contextId}
              onClick={() => void run(() => invoke("preview.focus", { tabId: tab.tabId }))}
            >
              {t("preview_tab_0_1_7b3d0f", [i + 1, tab.route || "/"])}
            </button>
            <button aria-label={t("close_preview_tab_0_2a6c4d", [i + 1])} onClick={() => void run(() => invoke("preview.close", { tabId: tab.tabId }))}>
              {"\u00d7"}
            </button>
          </span>
        ))}
      </div>
      <form className="toolbar preview-address" onSubmit={go}>
        <input
          aria-label={t("preview_url_6e0f3b")}
          list="preview-routes"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          placeholder={ROOT_ROUTE}
          spellCheck={false}
        />
        <datalist id="preview-routes">
          {(routes.data?.routes ?? []).map((route) => (
            <option key={route.path} value={route.path}>{`${route.method} ${route.path} (${route.framework})`}</option>
          ))}
        </datalist>
        <button type="submit" disabled={busy}>{t("go_preview_url_4b8e2d")}</button>
        <label>
          <span aria-hidden="true">{t("viewport_preset_1c7f5e")}</span>
          <select aria-label={t("viewport_preset_1c7f5e")} disabled={!active} value={active?.viewport ?? "responsive"} onChange={(event) => emulate({ viewport: event.target.value })}>
            {VIEWPORTS.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label>
          <span aria-hidden="true">{t("device_emulation_9a3b6c")}</span>
          <select aria-label={t("device_emulation_9a3b6c")} disabled={!active} value={active?.deviceProfile ?? "none"} onChange={(event) => emulate({ device: event.target.value })}>
            {DEVICES.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label>
          <span aria-hidden="true">{t("color_scheme_2d5a8f")}</span>
          <select aria-label={t("color_scheme_2d5a8f")} disabled={!active} value={active?.colorScheme ?? "system"} onChange={(event) => emulate({ colorScheme: event.target.value })}>
            {SCHEMES.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
      </form>
      <p className="hint" role="status">{message}</p>
      <div ref={host} className="preview-host" data-testid="preview-host">
        {!list.tabs.length && <div className="empty-state">{t("start_the_workspace_application_in_its_sandbo_80a8c4")}</div>}
      </div>
    </section>
  );
}
