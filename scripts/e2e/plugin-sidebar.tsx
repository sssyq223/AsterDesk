import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { IPC, type PluginViewMeta, type Result } from "@asterdesk/shared";
import { PluginPage } from "../../apps/desktop/src/features/plugin-pages/PluginPage";
import { SidebarPluginEntries } from "../../apps/desktop/src/features/plugin-pages/SidebarPluginEntries";
import { usePluginPageGuard } from "../../apps/desktop/src/features/plugin-pages/use-plugin-page-guard";
import { useBlockingOverlay } from "../../apps/desktop/src/lib/blocking-overlay";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { api } from "../../apps/desktop/src/lib/api";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";

declare global { var pluginSidebarProbe: () => Promise<unknown>; }

const pluginId = "acme.tools";
const sessionId = "local-session";
function view(viewId: string, title: string, placement: PluginViewMeta["placement"], scope: PluginViewMeta["scope"] = "global"): PluginViewMeta {
  return { pluginId, viewId, title, ref: `${pluginId}/${viewId}`, pluginName: "Acme Tools", order: 0, placement, scope };
}
// The host normalizes omitted placement to workPanel before returning the list.
const dock = view("default", "Dock", "workPanel");
const a = view("board", "Board", "sidebar");
const b = view("notes", "Notes", "sidebar", "session");

function BlockingDialog() {
  useBlockingOverlay();
  return <div role="dialog" />;
}

function Shell({ searchOpen, dialog }: { searchOpen: boolean; dialog: boolean }) {
  usePluginPageGuard();
  const page = useAppStore((state) => state.page);
  const ref = useAppStore((state) => state.pluginViewRef);
  return <>
    <SidebarPluginEntries />
    {page === "pluginView" && <PluginPage viewRef={ref} searchOpen={searchOpen} />}
    {dialog && <BlockingDialog />}
  </>;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function until(ready: () => unknown, message: string) {
  const deadline = performance.now() + 4000;
  while (!ready()) {
    check(performance.now() < deadline, `${message}: ${document.body.innerText}`);
    await new Promise(requestAnimationFrame);
  }
}

globalThis.pluginSidebarProbe = async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } }, interpolation: { escapeValue: false } });
  const catalog = [dock, a, b];
  let available = catalog;
  const opens: { ref: string; sessionId?: string; tabId?: string }[] = [];
  const owners = new Map<string, string | undefined>();
  let bounds: { width: number; height: number; y: number } | undefined;
  const visible = new Set<string>();
  const unexpected = new Set<string>();
  // Control only the preload boundary. Keep the real API, catalog refresh, history and guest effects.
  let revealListener: ((payload: unknown) => void) | undefined;
  const reveals: { location?: string; openRequestId?: string }[] = [];
  let rejectNext = false;
  window.piDesktop = {
    platform: "win32", channels: IPC,
    on: (channel, listener) => {
      if (channel === IPC.event.pluginViewReveal) revealListener = listener;
      return () => { if (listener === revealListener) revealListener = undefined; };
    },
    async invoke<T>(channel: string, payload?: unknown): Promise<Result<T>> {
      if (channel === IPC.invoke.pluginViews) return { ok: true, data: structuredClone(available) as T };
      if (channel === IPC.invoke.browserGetState) return { ok: true, data: null as T };
      if (channel === IPC.invoke.pluginViewOpen || channel === IPC.invoke.pluginViewSetVisible) {
        const request = payload as { pluginId: string; viewId: string; sessionId?: string; tabId?: string; visible?: boolean };
        const ref = `${request.pluginId}/${request.viewId}`;
        if (channel === IPC.invoke.pluginViewOpen) {
          if (ref === dock.ref) {
            reveals.push(payload as typeof reveals[number]);
            if (rejectNext) {
              rejectNext = false;
              return { ok: false, error: { code: "PLUGIN_UNAVAILABLE", message: "Retry" } };
            }
          }
          opens.push({ ref, sessionId: request.sessionId, tabId: request.tabId });
          if (opens.length === 1) return { ok: false, error: { code: "PLUGIN_UNAVAILABLE", message: "Offline" } };
        } else if (request.visible === true) {
          visible.add(ref);
          owners.set(ref, request.tabId);
        } else if (request.visible === false) visible.delete(ref);
        else unexpected.add(channel);
      } else if (channel === IPC.invoke.pluginViewSetBounds) {
        bounds = payload as typeof bounds;
      } else unexpected.add(channel);
      return { ok: true, data: null as T };
    },
  };

  const state = useAppStore.getState;
  useAppStore.setState({ activeSessionId: sessionId, navStack: [{ page: "chat", sessionId }] });
  await state().refreshPluginViews();
  const host = document.createElement("div");
  Object.assign(host.style, { display: "flex", flexDirection: "column", height: "90vh" });
  document.body.append(host);
  const root = createRoot(host);
  const render = (searchOpen = false, dialog = false) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}><Shell searchOpen={searchOpen} dialog={dialog} /></I18nextProvider>,
  ));
  const entries = () => [...host.querySelectorAll<HTMLButtonElement>('button[data-nav="plugin-view"]')];
  const entry = (view: PluginViewMeta) => entries().find((item) => item.dataset.ref === view.ref);
  const click = (view: PluginViewMeta) => {
    const button = entry(view);
    check(button, `Missing entry ${view.ref}`);
    flushSync(() => button.click());
  };
  const page = () => host.querySelector<HTMLElement>("[data-plugin-page]");
  const attached = (view: PluginViewMeta) => visible.size === 1 && visible.has(view.ref);
  const expectPage = async (view: PluginViewMeta) => {
    await until(() => page()?.dataset.pluginPage === view.ref && page()?.querySelector(".work-plugin-view-surface") && attached(view),
      `Expected only ${view.ref} attached`);
    check(state().page === "pluginView" && state().pluginViewRef === view.ref, "Route does not match page");
    check(entry(view)?.getAttribute("aria-current") === "page", `Inactive entry ${view.ref}`);
    check(page()?.textContent?.includes(view.title), "Missing page title");
    const last = opens.at(-1);
    const surface = page()?.querySelector<HTMLElement>(".work-plugin-view-surface");
    const owner = surface?.dataset.guestTab;
    check(owner && owner === last?.tabId && owner === owners.get(view.ref) && !surface?.dataset.guestBlocked,
      "Sidebar DOM, open and visibility owners must match");
    check(last?.ref === view.ref && last.sessionId === (view.scope === "session" ? sessionId : undefined),
      `Incorrect open context: ${JSON.stringify(last)}`);
  };
  try {
    render();
    check(entries().length === 2 && entry(a) && entry(b) && !entry(dock), "Expected sidebar views only");
    check(!page() && !opens.length, "Listing entries opened a plugin");
    click(a);
    await until(() => page()?.querySelector("button") && !visible.size, "Failed page did not detach and offer retry");
    const retry = page()?.querySelector("button");
    check(retry && opens[0]?.ref === a.ref && opens[0].sessionId === undefined, "Expected failed global open");
    bounds = undefined;
    flushSync(() => retry.click());
    await expectPage(a);
    check(opens.length === 2, "Retry should open the failed page once");

    await until(() => {
      const header = page()?.querySelector("header")?.getBoundingClientRect();
      return bounds && header && bounds.width > 0 && bounds.height > 0 && bounds.y >= Math.floor(header.bottom);
    }, "Successful retry did not report a visible viewport below the header");
    render(true);
    await until(() => !visible.size && page()?.querySelector('[data-guest-blocked="true"]'),
      "Search did not hide both native and WebView pages");
    render(true, true);
    render(false, true);
    check(!visible.size && page()?.querySelector('[data-guest-blocked="true"]'),
      "Closing search exposed the page under a blocking dialog");
    render();
    await expectPage(a);
    check(opens.length === 2, "Closing overlays reloaded the page");

    click(b);
    await until(() => page()?.dataset.pluginPage === b.ref && !visible.size, "Missing session did not detach the previous guest");
    check(!page()?.querySelector(".work-plugin-view-surface") && !opens.some(item => item.ref === b.ref),
      "A dangling session id opened a native guest");
    const session = { id: sessionId, title: "Local", projectPath: "D:/demo", source: "desktop" as const };
    flushSync(() => useAppStore.setState({ sessions: [session as ReturnType<typeof state>["sessions"][number]] }));
    await expectPage(b);
    click(b); // Activating the current row uses the real back action.
    await expectPage(a);
    flushSync(() => state().navForward());
    await expectPage(b);
    flushSync(() => state().navBack());
    await expectPage(a);

    // Remove the grant while A is current and B is in forward history.
    available = [dock];
    await state().refreshPluginViews();
    await until(() => state().page === "chat" && !page() && !visible.size && !entries().length,
      "Revocation did not return to chat and detach the guest");
    check(state().pluginViewRef === null && state().activeSessionId === sessionId, "Lost the original conversation");
    // Restoring the catalog must not resurrect a stale destination in either direction.
    available = catalog;
    await state().refreshPluginViews();
    await until(() => entries().length === 2, "Restored views missing");
    check(!state().canNavBack() && !state().canNavForward(), "Revoked pages survived in history");

    const project = view("project", "<strong>Project</strong>".repeat(10), "sidebar", "project");
    available = [...catalog, project];
    await state().refreshPluginViews();
    await until(() => entry(project), "Missing project entry");
    flushSync(() => useAppStore.setState({ workspace: null, activeSessionId: undefined }));
    click(project);
    const unavailable = () => page()?.dataset.pluginPage === project.ref && !visible.size && !page()?.querySelector(".work-plugin-view-surface");
    await until(unavailable, "Project page opened without a workspace");
    const workspace = { name: "Demo", path: "D:/demo" };
    flushSync(() => useAppStore.setState({ workspace: { ...workspace, path: "remote-project:demo" } }));
    check(unavailable(), "Remote workspace was treated as local");
    flushSync(() => useAppStore.setState({ workspace, activeSessionId: "remote:temporary" }));
    check(unavailable() && !opens.some(open => open.ref === project.ref), "Remote session fell back to the local workspace");
    flushSync(() => useAppStore.setState({ activeSessionId: undefined }));
    await expectPage(project);
    check(!page()?.querySelector("strong"), "Plugin title was rendered as markup");
    const previous = owners.get(project.ref);
    flushSync(() => useAppStore.setState({ workspace: { ...workspace, path: "D:/other" } }));
    await until(() => attached(project) && owners.get(project.ref) !== previous, "Project change retained the old owner");
    await expectPage(project);
    available = [dock];
    await state().refreshPluginViews();
    await until(() => state().page === "chat" && !visible.size && !entries().length, "Project revocation retained the guest");
    // Enter through the desktop event, then render the same panel as the shell.
    flushSync(() => root.render(null));
    const off = api.onPluginViewReveal((event) => state().revealPluginView(event));
    const other = { ...session, id: "second-local" };
    const sessions = [session, other] as ReturnType<typeof state>["sessions"];
    const reveal = (location?: string, id = sessionId, viewId = dock.viewId) => {
      check(revealListener, "Missing reveal subscription");
      flushSync(() => revealListener?.({ pluginId, viewId, sessionId: id, location }));
    };
    const panel = (mounted: boolean) => flushSync(() => root.render(mounted ? (
      <I18nextProvider i18n={i18n}><WorkPanel containerWidth={1200} onClose={() => {}} /></I18nextProvider>
    ) : null));
    available = [{ ...dock, scope: "project" }, a];
    await state().refreshPluginViews();
    useAppStore.setState({ workspace, activeSessionId: sessionId, sessions: [], workPanelOpen: false,
      workPanelTabs: [], activeWorkPanelTabId: undefined, workPanelContexts: {} });
    const initial = state().workPanelContexts;
    reveal("missing");
    useAppStore.setState({ sessions });
    reveal("background", other.id);
    reveal("sidebar", sessionId, a.viewId);
    reveal("revoked", sessionId, b.viewId);
    useAppStore.setState({ workspace: { ...workspace, path: "remote-project:host/demo" } });
    reveal("remote");
    check(!state().workPanelOpen && state().workPanelContexts === initial, "Rejected reveal mutated a panel");
    useAppStore.setState({ workspace });
    reveal("item:7");
    const tab = state().activeWorkPanelTabId;
    check(state().workPanelOpen && state().workPanelTabs.length === 1 && state().workPanelTabs[0].id === tab,
      "Reveal did not select and open one tab");
    panel(true);
    await until(() => visible.has(dock.ref), "Panel never attached");
    check(reveals[0].location === "item:7" && reveals[0].openRequestId, "Initial location missing");
    reveal("item:7");
    await until(() => reveals.length >= 2 && visible.has(dock.ref), "Repeated location was swallowed");
    check(reveals[1].location === "item:7" && reveals[1].openRequestId && reveals[1].openRequestId !== reveals[0].openRequestId &&
      state().activeWorkPanelTabId === tab && state().workPanelTabs.length === 1, "Repeated reveal created another tab or reused a receipt");
    const retained = state().workPanelContexts[sessionId];
    panel(false);
    useAppStore.setState({ activeSessionId: other.id, workPanelTabs: [], activeWorkPanelTabId: undefined });
    reveal("item:9", other.id);
    panel(true);
    await until(() => visible.has(dock.ref), "Second session did not attach");
    check(reveals.at(-1)?.location === "item:9", "Second session lost its location");
    panel(false);
    useAppStore.setState({ activeSessionId: sessionId, workPanelTabs: retained.tabs, activeWorkPanelTabId: retained.activeTabId });
    panel(true);
    await until(() => visible.has(dock.ref), "Retained tab did not attach");
    check(reveals.length === 4 && !reveals[3].location && !reveals[3].openRequestId, "Returning to A replayed an old location");
    rejectNext = true;
    reveal("retry");
    await until(() => !rejectNext, "Failure probe did not run");
    panel(false);
    panel(true);
    await until(() => visible.has(dock.ref), "Failed open did not retry");
    check(reveals.at(-1)?.location === "retry" && reveals.at(-1)?.openRequestId === reveals.at(-2)?.openRequestId,
      "Failure consumed the request");
    off();
    check(!revealListener, "Reveal subscription leaked");
    check(!unexpected.size, `Unexpected IPC: ${[...unexpected].join(", ")}`);
    return { ok: true, opens: opens.map(({ ref }) => ref), finalPage: state().page };
  } finally {
    root.unmount();
    host.remove();
  }
};
