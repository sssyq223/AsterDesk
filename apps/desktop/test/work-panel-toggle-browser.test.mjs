/**
 * Persistent work-panel visibility toggle — real-browser regression.
 *
 * The shell owns ONE visibility toggle. It renders inside `.main-pane` while
 * chat is visible and moves into the dock's `headerActions` (before restore)
 * while the dock is full width, so `[aria-pressed]`, the tooltip copy and the
 * geometry against the pane's right edge are the observable contract. The dock
 * itself has no whole-dock close control any more: the tab `X` closes one tab,
 * the maximize control trades the split/full-width layout, and hide is always
 * the shared toggle.
 *
 * Fixture boundary (what is real and what is stubbed):
 *
 *  - REAL production modules: `AppShell`, `useAppShellRuntime` (the actual
 *    presentation state machine: presentedWorkPanelOpen / workPanelExiting /
 *    workPanelMaximized / togglePresentedWorkPanel / finishWorkPanelExit),
 *    `WorkPanel`, `TooltipButton`/`useTooltip`/`PortalTooltip`, `icons`,
 *    `WindowControls`, `ConversationTopbar`, `SideAskPanel`, `chrome`, the real
 *    Zustand store and slices, and the production stylesheet produced by
 *    `loadStyles()`.
 *  - STUBBED (host/runtime plumbing and peripheral content only): the preload
 *    IPC surface (`src/lib/api.ts`, the real external edge of the renderer),
 *    `capture/renderer-api`, the delegate/tab bodies inside the dock
 *    (`ReviewTab`/`FilesTab`/`PluginViewTab`/`SubagentPanel`), `Markdown`, the
 *    route pages, and unrelated shell children (sidebar, chat transcript,
 *    wallpaper, dialogs, toasts, banner, splash). The store is the real store;
 *    only `bootstrap` is replaced so the fixture starts from a ready shell.
 *
 * Because the host is stubbed, this fixture proves renderer presentation,
 * semantics and geometry. It does NOT prove a real end-to-end task, agent
 * cancellation, native window behaviour, or the actual Electron menu/IPC path;
 * API spies below cover wiring only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';
import { loadStyles } from './helpers/styles.mjs';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const i18nRoot = fileURLToPath(new URL('../../../packages/i18n/', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = (path) => JSON.stringify(path.replaceAll('\\', '/'));

/**
 * Replacements for the fixture boundary above, keyed by the workspace-relative
 * path of the module they stand in for.
 */
const STUBS = new Map([
  ['src/lib/api.ts', `
// The renderer's only external edge: preload IPC. Everything below returns
// resolved values so the real runtime hook and store can run unmodified.
const spies = { windowControl: [], setWorkPanelReservation: [], pluginViewClose: [], unstubbed: [] };
const off = () => {};
const ok = async () => undefined;
// A callable thenable: the same member can be awaited or used as an unsubscribe.
const settle = (name) => {
  spies.unstubbed.push(name);
  const result = () => {};
  result.then = (onFulfilled, onRejected) => Promise.resolve(undefined).then(onFulfilled, onRejected);
  result.catch = (onRejected) => Promise.resolve(undefined).catch(onRejected);
  result.finally = (onFinally) => Promise.resolve(undefined).finally(onFinally);
  return result;
};
const known = {
  onMenuCommand: () => off, onWindowFullScreen: () => off, onPluginChanged: () => off,
  onSettingsChanged: () => off, onAgentEvent: () => off, onAgentQueueChanged: () => off,
  onPlansChanged: () => off, onToast: () => off, onBrowserPreview: () => off,
  onHostStatus: () => off, onNotificationChanged: () => off,
  onAssistantReminderDelivered: () => off, onSessionsChanged: () => off,
  onNotificationActivated: () => off, onTraySessionActivated: () => off,
  onBrowserState: () => off, onWindowMaximized: () => off,
  setWorkPanelReservation: async (value) => { spies.setWorkPanelReservation.push(value); return { ok: true }; },
  setNotificationViewingSession: ok, setWindowBackgroundColor: ok,
  setTraySessionPreferences: ok, menuRendererReady: ok, executeCommand: ok,
  nativeMenuAction: ok, openLogs: ok, pluginViewOpen: ok, pluginViewSetVisible: ok,
  browserOpenExternal: ok, browserGetState: async () => null,
  // Catalog reads: the shell refreshes plugin catalogs on mount, so the empty
  // catalogs must carry the real host payload shapes, not undefined.
  listPlugins: async () => ({ plugins: [] }),
  listPluginViews: async () => [],
  listPluginThemes: async () => [],
  updatesCheck: async () => ({ status: 'up-to-date' }),
  getSettings: async () => null,
  getSession: async () => ({ session: { messages: [] } }),
  listQueuedPrompts: async () => ({ entries: [] }),
  pluginViewClose: async (...args) => { spies.pluginViewClose.push(args); },
  windowControl: async (action) => {
    spies.windowControl.push(action);
    return { maximized: false, alwaysOnTop: false };
  },
};
export const api = new Proxy(known, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key !== 'string') return undefined;
    return (...args) => settle(key);
  },
});
export const fixtureSpies = spies;
`],
  ['src/capture/renderer-api.ts', `
export function installRendererApi() { return () => {}; }
`],
  ['src/components/Markdown.tsx', `
export function Markdown() { return null; }
`],
  // Virtual stub modules carry a .ts/.tsx id, so keep them plain JavaScript:
  // JSX in a virtual module is not reached by the ESBuild transform pass.
  ['src/components/Sidebar.tsx', `
import { createElement } from "react";
export function Sidebar({ className, onAnimationEnd }) {
  return createElement("aside", { className: "sidebar sidebar-surface" + (className ? " " + className : ""), onAnimationEnd });
}
`],
  ['src/components/ChatSurface.tsx', `
import { createElement } from "react";
export function ChatSurface() {
  return createElement("section", { className: "chat-surface", "data-testid": "fixture-chat-surface" });
}
`],
  ['src/components/WallpaperBackground.tsx', `
export function WallpaperBackground() { return null; }
`],
  ['src/components/SearchDialog.tsx', `
export function SearchDialog() { return null; }
`],
  ['src/components/Toast.tsx', `
export function ToastHost() { return null; }
`],
  ['src/components/ExtensionPromptDialog.tsx', `
export function ExtensionPromptHost() { return null; }
`],
  ['src/components/UpdateBanner.tsx', `
export function UpdateBanner() { return null; }
`],
  ['src/components/ProjectCreateDialog.tsx', `
export function ProjectCreateDialog() { return null; }
`],
  ['src/components/StartupSplash.tsx', `
export function StartupSplash() { return null; }
`],
  ['src/pages/SettingsPage.tsx', `
export function SettingsPage() { return null; }
`],
  ['src/pages/PullRequestsPage.tsx', `
export function PullRequestsPage() { return null; }
`],
  ['src/pages/ScheduledPage.tsx', `
export function ScheduledPage() { return null; }
`],
  ['src/components/workpanel/ReviewTab.tsx', `
export function ReviewTab() { return null; }
`],
  ['src/components/workpanel/FilesTab.tsx', `
export function FilesTab() { return null; }
`],
  ['src/components/workpanel/PluginViewTab.tsx', `
export function PluginViewTab() { return null; }
`],
  ['src/components/workpanel/SubagentPanel.tsx', `
export function SubagentPanel() { return null; }
`],
]);
/**
 * A computed background is serialized in whatever color space produced it:
 * `rgba(0, 0, 0, 0)` for a plain rgb declaration, `oklab(0 0 0 / 0)` once the
 * tone passes through a color-mix. Both mean "no wash", so decide on the alpha
 * channel instead of on the spelling.
 */
function isTransparentColor(color) {
  if (!color) return true;
  const value = String(color).trim().toLowerCase();
  if (value === 'transparent' || value === 'none') return true;
  const slashed = value.split('/')[1];
  if (slashed !== undefined) return Number.parseFloat(slashed) === 0;
  const numbers = value.match(/-?\d*\.?\d+/g) ?? [];
  if (/^rgba?\(/.test(value) || /^hsla?\(/.test(value)) {
    return numbers.length < 4 || Number.parseFloat(numbers[3]) === 0;
  }
  return false;
}

const normalizedKey = (file) => resolve(file).replaceAll('\\', '/').toLowerCase();
const STUB_KEYS = new Map([...STUBS.keys()].map((key) => [normalizedKey(join(root, key)), key]));

/** Resolver/loader that swaps the fixture boundary in without touching sources. */
function stubPlugin() {
  const VIRTUAL = '\0fixture-stub:';
  return {
    name: 'work-panel-toggle-stubs',
    enforce: 'pre',
    resolveId(source, importer) {
      // Relative specifiers from the production graph and absolute specifiers
      // from the fixture entry can both name a stub.
      const relative = source.startsWith('.');
      if (!relative && !/^[A-Za-z]:[\\/]/.test(source) && !source.startsWith('/')) return null;
      const base = importer ? dirname(importer) : process.cwd();
      const candidates = [
        source,
        `${source}.ts`,
        `${source}.tsx`,
        `${source}/index.ts`,
        `${source}/index.tsx`,
      ];
      for (const candidate of candidates) {
        const key = STUB_KEYS.get(normalizedKey(relative ? resolve(base, candidate) : resolve(candidate)));
        if (key) return VIRTUAL + key;
      }
      return null;
    },
    load(id) {
      if (!id.startsWith(VIRTUAL)) return null;
      return STUBS.get(id.slice(VIRTUAL.length));
    },
  };
}

const ENTRY_IMPORTS = `
import { createRoot } from ${modulePath(require.resolve('react-dom/client'))};
import { flushSync } from ${modulePath(require.resolve('react-dom'))};
import { createInstance } from ${modulePath(require.resolve('i18next'))};
import { I18nextProvider } from ${modulePath(require.resolve('react-i18next'))};
import { AppShell } from ${modulePath(join(root, 'src/features/app/AppShell.tsx'))};
import { useAppStore } from ${modulePath(join(root, 'src/stores/app-store.ts'))};
import { newWorkPanelTab } from ${modulePath(join(root, 'src/lib/work-panel-tabs.ts'))};
import { api, fixtureSpies } from ${modulePath(join(root, 'src/lib/api.ts'))};
import { en } from ${modulePath(join(i18nRoot, 'src/locales/en/index.ts'))};
`;

const ENTRY_BODY = String.raw`
const checks = [];
const samples = [];
const state = { root: null, mounts: 0, dragBefore: 0 };
const check = (ok, message) => {
  if (!ok) throw new Error(message);
  checks.push(message);
};
const frame = () => new Promise(requestAnimationFrame);
const near = (actual, expected, tolerance) => Math.abs(actual - expected) <= tolerance;
const rect = (element) => element.getBoundingClientRect();
const paneNow = () => document.querySelector('.main-pane');
const dockNow = () => document.querySelector('.work-panel');
const toggleNow = () => document.querySelector('.app-work-panel-toggle');
const longTitle = 'Workspace layout review and conversation title wrapping across narrow chat panes';
const checkTitle = () => {
  const title = document.querySelector('.ct-title');
  const action = document.querySelector('.live-voice-control button') ?? document.querySelector('.sideask-panel-toggle') ?? toggleNow();
  const gap = rect(action).left - rect(title).right;
  check(near(gap, 12, 1), 'the title ends just before the first visible action, gap: ' + gap);
  const lead = document.querySelector('.ct-lead[aria-hidden="false"]');
  const start = lead ? rect(lead).right + 8 : rect(paneNow()).left + 12;
  check(near(rect(title).left, start, 1), 'the title clears the sidebar and its toggle');
  const style = getComputedStyle(title);
  check(title.clientWidth > 0 && style.textOverflow === 'ellipsis' && style.overflowX === 'hidden',
    'a long conversation title ellipsizes within its available width');
  check(title.textContent === longTitle, 'the complete session title is retained');
  return title;
};
// A custom property keeps its calc() token stream in computed style, so the
// end inset is measured the way the browser uses it: one zero-sized probe
// anchored with the same declaration resolves the used length through layout.
const insetOf = (pane) => {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;right:var(--main-pane-chrome-end-inset, 12px);width:0;height:0;pointer-events:none;';
  pane.appendChild(probe);
  const value = rect(pane).right - rect(probe).right;
  probe.remove();
  return value;
};
const waitFor = async (predicate, message, timeout) => {
  const limit = timeout || 4000;
  const started = performance.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() - started > limit) throw new Error('timeout after ' + Math.round(limit) + 'ms: ' + message);
    await frame();
  }
};

const i18n = createInstance();
const i18nReady = i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

const mount = async ({ platform, theme }) => {
  await i18nReady;
  window.piDesktop = { platform, workPanelGuestBackend: 'native' };
  document.documentElement.dataset.platform = platform;
  const store = useAppStore.getState();
  const tab = newWorkPanelTab();
  useAppStore.setState({
    ready: true,
    page: 'chat',
    settings: Object.assign({}, store.settings, { theme }),
    bootstrap: async () => {},
    activeSessionId: 'fixture-session',
    // Geometry checks require both actions, so give this conversation an ask.
    sessions: [
      { id: 'fixture-session', title: longTitle },
      {
        id: 'fixture-sideask', title: 'Fixture side question',
        sideAskParent: { sessionId: 'fixture-session', messageId: 'fixture-message', question: 'Fixture side question' },
      },
    ],
    workPanelOpen: false,
    workPanelTabs: [tab],
    activeWorkPanelTabId: tab.id,
    workPanelWidth: 360,
    pluginViews: [],
    subagentPanel: null,
  });
  state.mounts += 1;
  if (!state.root) state.root = createRoot(document.getElementById('root'));
  flushSync(() => state.root.render(
    <I18nextProvider i18n={i18n}><AppShell key={'shell-' + state.mounts} /></I18nextProvider>,
  ));
  await waitFor(() => paneNow(), 'the shell mounts its main pane');
  await waitFor(() => !document.querySelector('.app-shell.is-booting'), 'the boot splash releases the chrome');
  await waitFor(() => rect(paneNow()).height > 0, 'the main pane is laid out');
  await frame();
  await frame();
  check(document.documentElement.dataset.theme === theme, 'the runtime applies the ' + theme + ' theme');
  check(document.querySelectorAll('.app-work-panel-toggle').length === 1, 'exactly one work-panel toggle is rendered');
  return { platform, theme };
};

const closedChecks = async ({ platform }) => {
  const pane = paneNow();
  const toggle = toggleNow();
  const hiddenInset = platform === 'darwin' ? 12 : 132;
  check(!dockNow(), 'no dock is mounted while the toggle is unpressed');
  check(!document.querySelector('.work-panel-close'), 'the retired whole-dock close control is absent');
  check(pane.contains(toggle), 'the hidden-state toggle is a child of .main-pane');
  check(toggle.getAttribute('aria-pressed') === 'false', 'the hidden-state toggle reports aria-pressed=false');
  check(/^Show right workspace/.test(toggle.getAttribute('aria-label')), 'the hidden-state label invites showing the dock');
  check(!toggle.disabled, 'the toggle is enabled while a session is active');
  check(toggle.checkVisibility(), 'the hidden-state toggle is visible');
  const paneRect = rect(pane);
  const toggleRect = rect(toggle);
  const inset = insetOf(pane);
  check(near(inset, hiddenInset, 0.5), 'the closed-dock end inset is ' + hiddenInset + 'px on ' + platform + ', got ' + inset);
  check(near(toggleRect.right, paneRect.right - inset, 1.5), 'the closed toggle sits at the pane right edge minus ' + inset + 'px, delta ' + Math.round(paneRect.right - toggleRect.right));
  check(toggleRect.left >= paneRect.left - 0.5 && toggleRect.right <= paneRect.right + 0.5, 'the closed toggle stays inside the pane box');
  check(toggleRect.left >= 0 && toggleRect.right <= window.innerWidth + 0.5, 'the closed toggle stays inside the window');
  const band = document.querySelector('.window-controls');
  if (platform === 'darwin') {
    check(!band, 'macOS keeps native traffic lights instead of a renderer control band');
  } else {
    check(band, 'the renderer window control band is mounted on ' + platform);
    check(toggleRect.right <= rect(band).left + 0.5, 'the closed toggle clears the window control band on ' + platform);
  }
  const sideAsk = document.querySelector('.sideask-panel-toggle');
  check(sideAsk, 'the SideAsk action is part of the chat chrome');
  checkTitle();
  check(rect(sideAsk).right <= toggleRect.left + 0.5, 'the SideAsk action does not overlap the work-panel toggle');
  const sample = {
    state: 'closed', platform, theme: document.documentElement.dataset.theme,
    inset, paneRight: paneRect.right, toggleRight: toggleRect.right,
  };
  samples.push(sample);
  return sample;
};

const tooltipGone = async () => {
  await waitFor(() => !document.querySelector('.ui-tooltip'), 'the tooltip clears when the pointer leaves');
  return true;
};


const tooltipChecks = async ({ state: dockState }) => {
  const toggle = toggleNow();
  const tip = await waitFor(() => {
    const node = document.querySelector('.ui-tooltip');
    return node && node.textContent ? node : null;
  }, 'the themed tooltip paints for the work-panel toggle', 2000);
  check(tip.textContent === toggle.getAttribute('aria-label'), 'the tooltip repeats the accessible name: ' + tip.textContent);
  const pattern = dockState === 'closed' ? /^Show right workspace/ : /^Hide right workspace/;
  check(pattern.test(tip.textContent), 'the tooltip states the ' + dockState + ' action: ' + tip.textContent);
  samples.push({ state: 'tooltip', dockState, text: tip.textContent });
  return tip.textContent;
};

const togglePoint = async () => {
  // Opening and closing animate the pane boundary. Use settled geometry for
  // actual CDP mouse input rather than a stale intermediate position.
  await waitFor(() => !document.querySelector('.app-shell')?.getAnimations({ subtree: true })
    .some(animation => animation.playState === 'running'), 'shell animations settle before clicking');
  await frame();
  const toggle = toggleNow();
  const box = rect(toggle);
  check(box.width >= 43 && box.height >= 45, 'the toggle keeps its 44x46 chrome seat');
  const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const hit = document.elementFromPoint(point.x, point.y);
  check(hit === toggle || toggle.contains(hit), 'actual pointer coordinates hit the visibility toggle');
  return point;
};

const awayPoint = async () => ({ x: 40, y: 620 });

const openViaToggle = async () => {
  toggleNow().click();
  await waitFor(() => dockNow(), 'the dock mounts after the toggle');
  await waitFor(() => toggleNow().getAttribute('aria-pressed') === 'true', 'the toggle reports pressed after opening');
  await waitFor(() => rect(dockNow()).width > 359, 'the dock reaches its committed width');
  await frame();
  await frame();
  check(document.querySelectorAll('.app-work-panel-toggle').length === 1, 'exactly one toggle while the dock is open');
  return true;
};

const openChecks = async ({ platform }) => {
  await waitFor(() => !document.querySelector('.app-shell')?.getAnimations({ subtree: true })
    .some(animation => animation.playState === 'running'), 'open shell geometry settles');
  await frame();
  const pane = paneNow();
  const dock = dockNow();
  const toggle = toggleNow();
  check(document.querySelectorAll('.app-work-panel-toggle').length === 1, 'only one work-panel toggle exists beside chat');
  check(pane.contains(toggle), 'the open-state toggle is still a child of .main-pane');
  check(!document.querySelector('.work-panel-actions .app-work-panel-toggle'), 'split mode keeps the only toggle in chat chrome');
  check(toggle.getAttribute('aria-pressed') === 'true', 'the open-state toggle reports aria-pressed=true');
  check(/^Hide right workspace/.test(toggle.getAttribute('aria-label')), 'the open-state label invites hiding the dock');
  check(toggle.querySelectorAll('svg').length === 1, 'the toggle uses one arrow-free panel icon');
  check(!document.querySelector('.work-panel-close'), 'the dock still has no whole-dock close control');
  check(document.querySelector('.work-panel-tab-close'), 'the per-tab close control is retained');
  const paneRect = rect(pane);
  const dockRect = rect(dock);
  const toggleRect = rect(toggle);
  const inset = insetOf(pane);
  check(near(inset, 12, 0.5), 'the open dock resets the end inset to 12px on ' + platform + ', got ' + inset);
  check(near(paneRect.right, dockRect.left, 1.5), 'the main pane ends at the dock edge');
  check(near(toggleRect.right, paneRect.right - 12, 1.5), 'the open toggle tracks the pane/dock boundary, delta ' + Math.round(paneRect.right - toggleRect.right));
  check(toggleRect.right <= dockRect.left + 0.5, 'the open toggle never paints over the dock');
  const sideAsk = document.querySelector('.sideask-panel-toggle');
  check(sideAsk, 'the SideAsk action is rendered beside the toggle');
  checkTitle();
  const sideAskRect = rect(sideAsk);
  check(sideAskRect.right <= toggleRect.left + 1, 'SideAsk sits left of the toggle without overlap');
  check(near(sideAskRect.right, toggleRect.left, 1.5), 'SideAsk is flush against the toggle seat, delta ' + Math.round(toggleRect.left - sideAskRect.right));
  const band = document.querySelector('.window-controls');
  if (platform !== 'darwin') {
    check(band, 'the window control band is still mounted over the dock');
    check(toggleRect.right <= rect(band).left + 0.5, 'the open toggle stays clear of the window control band');
  }
  const sample = {
    state: 'open', platform, theme: document.documentElement.dataset.theme,
    inset, paneRight: paneRect.right, dockLeft: dockRect.left, toggleRight: toggleRect.right,
    sideAskRight: sideAskRect.right, bandLeft: band ? rect(band).left : null,
  };
  samples.push(sample);
  return sample;
};

const waitForClosed = async () => {
  try {
    await waitFor(() => !dockNow(), 'the dock unmounts after the exit animation');
  } catch (error) {
    const dock = dockNow();
    throw new Error(error.message + '\n' + JSON.stringify({
      dockClass: dock?.className,
      animation: dock && getComputedStyle(dock).animationName,
      animations: dock?.getAnimations().map(a => ({ playState: a.playState, currentTime: a.currentTime })),
      buttonPressed: toggleNow()?.getAttribute('aria-pressed'),
      workPanelOpen: useAppStore.getState().workPanelOpen,
    }));
  }
  await waitFor(() => toggleNow().getAttribute('aria-pressed') === 'false', 'the toggle clears pressed after closing');
  await frame();
  await frame();
  check(!dockNow(), 'no dock remains after hiding');
  check(paneNow().contains(toggleNow()), 'the toggle returns to the chat chrome');
  return true;
};

const makeTab = async () => {
  const add = document.querySelector('.work-panel-new-tab');
  check(add, 'the dock offers a new-tab control');
  add.click();
  await waitFor(() => document.querySelector('.work-panel-launcher-row'), 'the launcher opens for a new tab');
  document.querySelector('.work-panel-launcher-row').click();
  await waitFor(() => document.querySelector('.work-panel-tab-close'), 'a closable tab exists');
  return true;
};

const tabCloseChecks = async () => {
  const before = document.querySelectorAll('[data-work-panel-tab-id]').length;
  check(before >= 1, 'a tab is open before closing one');
  const close = document.querySelector('.work-panel-tab-close');
  check(close, 'the tab exposes its own close control');
  close.click();
  await waitFor(() => document.querySelectorAll('[data-work-panel-tab-id]').length === before - 1, 'the tab close control removes exactly one tab');
  check(useAppStore.getState().workPanelOpen, 'closing a tab leaves the dock open');
  check(dockNow(), 'closing a tab leaves the dock mounted');
  check(toggleNow().getAttribute('aria-pressed') === 'true', 'closing a tab does not clear the toggle');
  check(!document.querySelector('.work-panel-close'), 'no whole-dock close control appeared after closing a tab');
  samples.push({ state: 'tab-close', tabsBefore: before, tabsAfter: document.querySelectorAll('[data-work-panel-tab-id]').length });
  return true;
};

const maximizeViaClick = async () => {
  const button = document.querySelector('.work-panel-maximize');
  check(button, 'the dock exposes its maximize control');
  check(button.getAttribute('aria-pressed') === 'false', 'split mode reports maximize=false');
  button.click();
  await waitFor(() => document.querySelector('.work-panel.is-maximized'), 'the dock goes full width');
  await waitFor(() => !paneNow(), 'chat leaves the full-width layout');
  await frame();
  await frame();
  return true;
};

const maximizedChecks = async ({ platform }) => {
  const dock = dockNow();
  const actions = dock.querySelector('.work-panel-actions');
  const header = dock.querySelector('.work-panel-header');
  const toggles = [...document.querySelectorAll('.app-work-panel-toggle')];
  check(dock.classList.contains('is-maximized'), 'the dock is full width');
  check(!paneNow(), 'chat is absent from the full-width layout');
  check(toggles.length === 1, 'exactly one toggle exists in full-width mode');
  const toggle = toggles[0];
  check(actions.contains(toggle), 'the toggle moves into the dock header actions');
  const restore = actions.querySelector('.work-panel-maximize');
  check(restore, 'restore stays reachable in full-width mode');
  check(toggle.nextElementSibling === restore, 'the toggle sits immediately before restore');
  check(toggle.getAttribute('aria-pressed') === 'true', 'the full-width toggle reports pressed');
  check(/^Hide right workspace/.test(toggle.getAttribute('aria-label')), 'the full-width toggle invites hiding');
  check(toggle.checkVisibility(), 'the full-width toggle is visible');
  const toggleRect = rect(toggle);
  check(toggleRect.width >= 43, 'the full-width toggle keeps its 44px seat');
  check(header && toggleRect.top >= rect(header).top - 0.5 && toggleRect.bottom <= rect(header).bottom + 0.5, 'the full-width toggle stays inside the header band');
  const band = document.querySelector('.window-controls');
  if (platform !== 'darwin') {
    check(band, 'the window control band is mounted in full-width mode');
    check(toggleRect.right <= rect(band).left + 0.5, 'the full-width toggle clears the window control band');
  }
  samples.push({
    state: 'maximized', platform, toggleRight: toggleRect.right,
    bandLeft: band ? rect(band).left : null, actionsRight: rect(actions).right,
  });
  return true;
};

const restoreViaClick = async () => {
  const button = document.querySelector('.work-panel-maximize');
  check(button && button.getAttribute('aria-pressed') === 'true', 'full-width mode exposes a pressed restore control');
  button.click();
  await waitFor(() => paneNow(), 'chat returns after restore');
  await waitFor(() => !document.querySelector('.work-panel.is-maximized'), 'the dock returns to the split layout');
  await waitFor(() => paneNow().contains(toggleNow()), 'the toggle returns to the chat chrome');
  await frame();
  await frame();
  check(toggleNow().getAttribute('aria-pressed') === 'true', 'restore keeps the dock shown');
  check(near(rect(toggleNow()).right, rect(paneNow()).right - 12, 1.5), 'restore re-seats the toggle against the dock boundary');
  check(document.querySelectorAll('.app-work-panel-toggle').length === 1, 'restore keeps a single toggle');
  return true;
};

const dragStart = async () => {
  const handle = document.querySelector('.work-panel-resize');
  check(handle, 'the dock exposes its resize handle');
  const box = rect(handle);
  state.dragBefore = useAppStore.getState().workPanelWidth;
  return { x: box.left + box.width / 2, y: box.top + box.height / 2, width: state.dragBefore };
};

const afterResize = async () => {
  await waitFor(() => useAppStore.getState().workPanelWidth > state.dragBefore + 40, 'the pointer drag commits a wider dock: ' + useAppStore.getState().workPanelWidth);
  await frame();
  await frame();
  const dockBox = rect(dockNow());
  const paneBox = rect(paneNow());
  const toggleBox = rect(toggleNow());
  check(near(dockBox.width, useAppStore.getState().workPanelWidth, 1.5), 'the dock renders the committed width');
  check(near(paneBox.right, dockBox.left, 1.5), 'the pane boundary follows the resized dock');
  check(near(toggleBox.right, paneBox.right - 12, 1.5), 'the toggle follows the resized pane boundary, delta ' + Math.round(paneBox.right - toggleBox.right));
  check(!document.documentElement.hasAttribute('data-work-panel-resizing'), 'the resize gesture ends cleanly');
  check(toggleNow().getAttribute('aria-pressed') === 'true', 'resizing does not change the toggle state');
  const sample = { state: 'resized', dockWidth: dockBox.width, paneRight: paneBox.right, toggleRight: toggleBox.right };
  samples.push(sample);
  return sample;
};

const hideWhileMaximized = async () => {
  check(document.querySelector('.work-panel.is-maximized'), 'the dock is full width before hiding');
  const toggle = toggleNow();
  check(document.querySelector('.work-panel-actions').contains(toggle), 'the full-width toggle is the header action');
  toggle.click();
  await waitFor(() => !dockNow(), 'hiding from full width unmounts the dock');
  await waitFor(() => paneNow(), 'hiding from full width restores chat');
  await frame();
  await frame();
  const shell = document.querySelector('.app-shell');
  check(!shell.classList.contains('work-panel-maximized'), 'the shell leaves the full-width class');
  check(!shell.hasAttribute('data-work-panel-maximized'), 'the full-width attribute is cleared');
  check(toggleNow().getAttribute('aria-pressed') === 'false', 'the restored toggle is unpressed');
  check(paneNow().contains(toggleNow()), 'the only toggle is back in the chat chrome');
  return true;
};

const reopenSplitChecks = async () => {
  toggleNow().click();
  await waitFor(() => dockNow(), 'the toggle reopens the dock');
  await waitFor(() => rect(dockNow()).width > 359, 'the dock reaches its width again');
  await frame();
  await frame();
  check(!document.querySelector('.work-panel.is-maximized'), 'reopening returns to the split layout, not full width');
  check(paneNow(), 'chat is present beside the reopened dock');
  check(toggleNow().getAttribute('aria-pressed') === 'true', 'the reopened dock reads as shown');
  return true;
};

const windowCloseWiring = async () => {
  const before = fixtureSpies.windowControl.length;
  const close = document.querySelector('.window-control-close');
  check(close, 'the renderer window controls expose close');
  close.click();
  await waitFor(() => fixtureSpies.windowControl.length > before, 'the window close control reaches the host');
  check(fixtureSpies.windowControl[fixtureSpies.windowControl.length - 1] === 'close', 'the close control sends the window close action');
  check(useAppStore.getState().workPanelOpen, 'the window close action does not toggle the dock');
  check(toggleNow().getAttribute('aria-pressed') === 'true', 'the dock stays shown after the window close action');
  return true;
};

// The toggle slides out from under a pointer that never moved. Chromium holds
// :hover on the old hit target until the next mouse event, so the hover wash
// has to leave with the dock rather than when the pointer catches up.
const hoverWashSample = () => {
  const t = toggleNow();
  if (!t) return null;
  return { bg: getComputedStyle(t).backgroundColor, hover: t.matches(":hover"), dock: !!dockNow() };
};

const closeWithTrace = async ({ platform }) => {
  const trace = [];
  toggleNow().click();
  const exit = await waitFor(() => dockNow()?.getAnimations()
    .find(animation => animation.animationName === 'work-panel-out'), 'the dock starts its CSS exit animation');
  exit.pause();
  const duration = exit.effect.getComputedTiming().duration;
  const dock = dockNow();
  const controls = document.querySelector('.window-controls');
  if (platform !== 'darwin') check(controls, 'window controls are mounted while the dock exits');
  // Seek the real CSS animation in one turn. Each geometry read flushes the
  // current layout without letting ResizeObserver catch up first.
  for (const fraction of [0, 0.1, 0.2, 0.35, 0.5, 0.75, 1]) {
    exit.currentTime = duration * fraction;
    checkTitle();
    const toggle = rect(toggleNow());
    const paneRight = rect(paneNow()).right;
    const boundary = controls ? rect(controls).left : rect(document.querySelector('.app-shell')).right - 12;
    trace.push({ right: toggle.right, dockWidth: rect(dock).width, boundary });
    check(toggle.right <= boundary + 1, 'closing toggle stays outside window controls: ' + JSON.stringify(trace));
    check(near(toggle.right, Math.min(paneRight - 12, boundary), 1),
      'closing toggle follows the pane edge up to the control band: ' + JSON.stringify(trace));
    check(near(rect(document.querySelector('.sideask-panel-toggle')).right, toggle.left, 1),
      'SideAsk shares the same closing inset');
    if (trace.length > 1) {
      check(toggle.right >= trace[trace.length - 2].right - 1,
        'closing toggle never rebounds left: ' + JSON.stringify(trace));
    }
  }
  check(trace.some(sample => sample.dockWidth > 0 && sample.dockWidth < 350),
    'the trace measures intermediate closing frames');
  exit.finish();
  await waitFor(() => !dockNow(), 'the closing animation unmounts the dock');
  check(near(rect(toggleNow()).right, trace[trace.length - 1].right, 1),
    'unmounting the dock does not move the toggle');
  samples.push({ state: 'closing', platform, trace });
  return trace;
};

const focusInfo = async () => {
  const toggle = toggleNow();
  toggle.focus();
  check(document.activeElement === toggle, 'the work-panel toggle accepts keyboard focus');
  const style = getComputedStyle(toggle);
  return { focusVisible: toggle.matches(':focus-visible'), outline: style.outlineStyle + ' ' + style.outlineWidth };
};

const focusRingChecks = async () => {
  const toggle = toggleNow();
  check(document.activeElement === toggle, 'keyboard Tab reaches the work-panel toggle');
  check(toggle.matches(':focus-visible'), 'the keyboard-focused toggle matches :focus-visible');
  const style = getComputedStyle(toggle);
  check(style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0, 'the keyboard-focused toggle paints a focus ring');
  samples.push({ state: 'focus', outline: style.outlineStyle + ' ' + style.outlineWidth });
  return true;
};

const keyboardOpenChecks = async () => {
  await waitFor(() => dockNow(), 'the keyboard activates the toggle and opens the dock');
  await waitFor(() => toggleNow().getAttribute('aria-pressed') === 'true', 'the keyboard-opened toggle reads pressed');
  check(document.querySelectorAll('.app-work-panel-toggle').length === 1, 'keyboard activation keeps a single toggle');
  await waitFor(() => rect(dockNow()).width > 359, 'the keyboard-opened dock reaches its width');
  return true;
};

const voiceChecks = async () => {
  const original = useAppStore.getState();
  const plugin = { id: 'pi.live-voice', enabled: true, source: 'builtin', bundled: true, status: 'ready' };
  const launcher = () => document.querySelector('.conversation-topbar .live-voice-control button');
  const panel = () => document.querySelector('[role="dialog"][aria-label="Voice chat"]');
  const status = { enabled: true, bindings: [{ bindingId: 'other', selectable: true }], selectedBindingId: 'chosen' };
  const events = [];
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: async () => { throw new DOMException('Fixture permission denied', 'NotAllowedError'); },
  } });
  window.piDesktop.on = () => () => {};
  window.piDesktop.invoke = async (channel) => {
    events.push(channel);
    if (channel.endsWith('/status')) return { ok: true, data: structuredClone(status) };
    return { ok: false, error: { code: 'LIVE_MICROPHONE_DENIED' } };
  };
  const update = (patch) => flushSync(() => useAppStore.setState(patch));
  update({ plugins: [plugin] });
  check(!launcher(), 'voice chat stays hidden until opted in');
  update({ settings: { ...original.settings, liveVoice: { enabled: true } } });
  const button = await waitFor(launcher, 'the waveform appears in the top bar');
  checkTitle();
  const next = document.querySelector('.sideask-panel-toggle') ?? toggleNow();
  check(near(rect(button).right, rect(next).left, 1), 'voice chat clears the other toolbar controls');
  check(button.getAttribute('aria-label') === 'Voice chat' && button.querySelector('svg'), 'the voice entry has a visible icon and accessible name: ' + button.getAttribute('aria-label'));
  button.click();
  await waitFor(() => panel()?.textContent.includes('Choose a voice provider'), 'prompt for the unavailable selected provider');
  const start = () => [...panel().querySelectorAll('button')].find(b => b.textContent === 'Start voice chat');
  check(start().disabled, 'another available account cannot authorize the selected one');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await waitFor(() => !panel() && document.activeElement === button, 'Escape restores focus to the waveform');
  status.bindings.push({ bindingId: 'chosen', adapterId: 'codex-live', selectable: true, providerLabel: 'Test voice' });
  button.click();
  await waitFor(() => panel()?.textContent.includes('Test voice') && !start().disabled, 'reopening refreshes the selected account');
  check(events.every(name => name.endsWith('/status')), 'opening controls never prepares a call');
  check(rect(panel()).left >= 0 && rect(panel()).right <= innerWidth, 'the call panel stays on screen');
  start().click();
  await waitFor(() => events.some(name => name.endsWith('/prepare')), 'the explicit start reaches the host');
  await waitFor(() => panel()?.querySelector('[role="alert"]') && start() && !start().disabled, 'a rejected call reports a recoverable error and allows retry');
  check(events.filter(name => name.endsWith('/prepare')).length === 1, 'an explicit start prepares one call');
  update({ plugins: [{ ...plugin, enabled: false }] });
  check(!launcher() && !panel(), 'disabling the plugin removes both launcher and panel');
  update({ plugins: original.plugins, settings: original.settings });
};

const widthSweepChecks = async ({ expectPane }) => {
  await waitFor(() => dockNow() && rect(paneNow()).width > 0, 'the dock is open for the width sweep');
  await waitFor(() => !document.querySelector('.app-shell')?.getAnimations({ subtree: true })
    .some(animation => animation.playState === 'running'), 'width sweep animations settle');
  let previousWidth = -1;
  let stableSince = performance.now();
  await waitFor(() => {
    const width = rect(paneNow()).width;
    if (Math.abs(width - previousWidth) > 0.1) {
      previousWidth = width;
      stableSince = performance.now();
    }
    return performance.now() - stableSince >= 100;
  }, 'width sweep pane geometry is stable');
  const paneBox = rect(paneNow());
  const dockBox = rect(dockNow());
  const toggleBox = rect(toggleNow());
  const inset = insetOf(paneNow());
  check(near(paneBox.width, expectPane, 2), 'the main pane measures about ' + expectPane + 'px here, got ' + paneBox.width);
  check(near(inset, 12, 0.5), 'the open dock keeps the 12px end inset at a ' + expectPane + 'px pane');
  check(near(toggleBox.right, paneBox.right - 12, 1.5), 'the toggle tracks the pane right edge at a ' + expectPane + 'px pane, delta ' + Math.round(paneBox.right - toggleBox.right));
  check(near(paneBox.right, dockBox.left, 1.5), 'the pane boundary is the dock edge at a ' + expectPane + 'px pane');
  check(toggleBox.left >= paneBox.left - 0.5 && toggleBox.right <= paneBox.right + 0.5, 'the toggle stays inside the pane at a ' + expectPane + 'px pane');
  check(toggleNow().checkVisibility(), 'the toggle stays visible at a ' + expectPane + 'px pane');
  const band = document.querySelector('.window-controls');
  if (band) check(toggleBox.right <= rect(band).left + 0.5, 'the toggle clears the window control band at a ' + expectPane + 'px pane');
  const sideAsk = document.querySelector('.sideask-panel-toggle');
  check(rect(sideAsk).right <= toggleBox.left + 1, 'SideAsk never overlaps the toggle at a ' + expectPane + 'px pane');
  await voiceChecks();
  const title = checkTitle();
  if (expectPane === 450) check(title.scrollWidth > title.clientWidth, 'the narrow pane exercises real title overflow');
  flushSync(() => useAppStore.setState({ sessions: [{ id: 'fixture-session', title: longTitle }] }));
  check(!document.querySelector('.sideask-panel-toggle'), 'a conversation without side questions only shows the work-panel toggle');
  await voiceChecks();
  checkTitle();
  const sample = {
    state: 'width', paneWidth: paneBox.width, dockWidth: dockBox.width,
    paneRight: paneBox.right, toggleRight: toggleBox.right, viewport: window.innerWidth,
  };
  samples.push(sample);
  return sample;
};

const narrowChecks = async () => {
  await waitFor(() => !dockNow(), 'the narrow window closes the dock instead of squeezing chat', 6000);
  await frame();
  await frame();
  const paneBox = rect(paneNow());
  const toggle = toggleNow();
  check(paneBox.width >= 449, 'chat keeps its 450px floor at a narrow window, got ' + paneBox.width);
  check(toggle.getAttribute('aria-pressed') === 'false', 'the narrow window leaves the toggle unpressed');
  check(toggle.checkVisibility() && rect(toggle).width >= 43, 'the toggle stays reachable at a narrow window');
  check(rect(toggle).right <= window.innerWidth + 0.5, 'the narrow toggle stays inside the window');
  const sample = {
    state: 'narrow', paneWidth: paneBox.width, toggleRight: rect(toggle).right, viewport: window.innerWidth,
  };
  samples.push(sample);
  return sample;
};

const result = () => ({
  checks: checks.slice(),
  samples: samples.slice(),
  unstubbed: fixtureSpies.unstubbed.slice(),
  windowControl: fixtureSpies.windowControl.slice(),
});

window.fixture = {
  mount, closedChecks, tooltipChecks, tooltipGone, togglePoint, awayPoint,
  openViaToggle, openChecks, waitForClosed, makeTab, tabCloseChecks, maximizeViaClick, maximizedChecks,
  restoreViaClick, dragStart, afterResize, hideWhileMaximized, reopenSplitChecks, windowCloseWiring,
  focusInfo, focusRingChecks, keyboardOpenChecks, widthSweepChecks, narrowChecks, closeWithTrace, hoverWashSample, result,
};
`;

test('the work-panel visibility toggle stays in chat chrome, follows the dock edge and survives full width', {
  skip: !existsSync(browser), timeout: 300000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'work-panel-toggle-'));
  let child, socket, browserClosed;
  // Bounded page-console capture: a renderer failure stays diagnosable from the
  // test output instead of only from a phase timeout.
  const consoleEntries = [];
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, ENTRY_IMPORTS + ENTRY_BODY);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      plugins: [stubPlugin()],
      resolve: {
        alias: [
          { find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') },
          { find: 'react-i18next', replacement: require.resolve('react-i18next') },
        ],
      },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'WorkPanelToggle', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const chunk = output.find((item) => item.type === 'chunk');
    assert.ok(chunk?.code, 'the fixture bundle produced no chunk');
    const css = await loadStyles();
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><html data-platform="win32" data-theme="light"><meta charset="utf-8">
      <style>${css}</style>
      <style>html,body{margin:0;height:100%;overflow:hidden}body{font:14px/1.6 system-ui,sans-serif}#root{height:100%}</style>
      <div id="root"></div><script>${chunk.code.replaceAll('</script', '<\\/script')}</script></html>`);

    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    browserClosed = new Promise((done) => child.once('close', done));
    // Edge can hand off to a new process on Windows. The isolated profile
    // identifies the browser even when the original launcher exits cleanly.
    let launchError;
    child.once('error', error => { launchError = error; });
    child.stderr.resume();
    const deadline = Date.now() + 15000;
    let endpoint;
    while (!endpoint && Date.now() < deadline) {
      if (launchError) throw launchError;
      if (child.exitCode) throw new Error('Browser exited ' + child.exitCode);
      try {
        const address = await readFile(join(dir, 'profile', 'DevToolsActivePort'), 'utf8');
        const [port, path] = address.trim().split(/\r?\n/);
        if (port && path) endpoint = 'ws://127.0.0.1:' + port + path;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (!endpoint) await delay(50);
    }
    assert.ok(endpoint, 'the isolated browser published its debugging port');
    socket = new WebSocket(endpoint);
    await new Promise((done, fail) => { socket.once('open', done); socket.once('error', fail); });
    let id = 0;
    const pending = new Map();
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (!message.id) return;
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
    const send = (method, params = {}, session) => new Promise((done, fail) => {
      pending.set(++id, { resolve: done, reject: fail });
      socket.send(JSON.stringify({ id, method, params, sessionId: session }));
    });
    // Bounded page-console capture for renderer failures.
    const recordConsole = (entry) => {
      if (consoleEntries.length < 25) consoleEntries.push(entry);
    };

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.sessionId !== sessionId) return;
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails;
        recordConsole('uncaught: ' + (details.exception?.description ?? details.text));
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        recordConsole('console.error: ' + message.params.args.map((argument) => argument.value ?? argument.description ?? argument.type).join(' '));
      }
    });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    // Exercise real dock motion so intermediate-frame regressions are visible.
    // StartupSplash is stubbed independently of the motion preference.
    await send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'prefers-color-scheme', value: 'dark' }],
    }, sessionId);
    const metrics = (width) => send('Emulation.setDeviceMetricsOverride', {
      width, height: 900, deviceScaleFactor: 1, mobile: false,
    }, sessionId);
    await metrics(1435);
    const loaded = new Promise((done) => {
      const listener = (raw) => {
        const message = JSON.parse(raw);
        if (message.method === 'Page.loadEventFired' && message.sessionId === sessionId) {
          socket.off('message', listener);
          done();
        }
      };
      socket.on('message', listener);
    });
    await send('Page.navigate', { url: pathToFileURL(page).href }, sessionId);
    await loaded;

    const evaluate = async (expression) => {
      const evaluated = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      assert.equal(evaluated.exceptionDetails, undefined,
        `fixture phase failed: ${expression}\n${JSON.stringify(evaluated.exceptionDetails, null, 2)}`);
      return evaluated.result.value;
    };
    const phase = (name, arg) => evaluate(`window.fixture.${name}(${arg === undefined ? '' : JSON.stringify(arg)})`);

    const mouseTo = (point) => send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0,
    }, sessionId);
    const mousePress = (point) => send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
    }, sessionId);
    const mouseRelease = (point) => send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
    }, sessionId);
    const clickAt = async (point) => {
      await mouseTo(point);
      await mousePress(point);
      await mouseRelease(point);
    };
    const keyTap = async ({ key, code, virtualKeyCode, text }) => {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown', key, code,
        windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
        ...(text ? { text, unmodifiedText: text } : {}),
      }, sessionId);
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp', key, code,
        windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
      }, sessionId);
    };

    // --- hidden/shown matrix: platform x theme -----------------------------
    // Hover uses real pointer input so the tooltip check exercises the same
    // path a user takes, not a synthetic event React may ignore.
    for (const platform of ['win32', 'linux', 'darwin']) {
      for (const theme of ['light', 'dark']) {
        await metrics(1435);
        await phase('mount', { platform, theme });
        await phase('closedChecks', { platform });
        await mouseTo(await phase('togglePoint'));
        await phase('tooltipChecks', { state: 'closed' });
        await mouseTo(await phase('awayPoint'));
        await phase('tooltipGone');
        await phase('openViaToggle');
        await phase('openChecks', { platform });
        await mouseTo(await phase('togglePoint'));
        await phase('tooltipChecks', { state: 'open' });
        await mouseTo(await phase('awayPoint'));
        await phase('tooltipGone');
        const restingState = await evaluate(`new Promise(resolve => {
          const isTransparentColor = ${isTransparentColor.toString()};
          const started = performance.now();
          const sample = () => {
            const toggle = document.querySelector('.app-work-panel-toggle');
            const state = {
              background: getComputedStyle(toggle).backgroundColor,
              hovered: toggle.matches(':hover'),
              pressed: toggle.getAttribute('aria-pressed'),
              animating: toggle.getAnimations().some(animation => animation.playState === 'running'),
            };
            if ((!state.animating && isTransparentColor(state.background))
                || performance.now() - started > 2000) return resolve(state);
            requestAnimationFrame(sample);
          };
          sample();
        })`);
        assert.ok(!restingState.hovered && restingState.pressed === 'true'
          && isTransparentColor(restingState.background),
          'open toggle returns to a transparent resting background: ' + platform + '/' + theme
            + ' ' + JSON.stringify(restingState));
        await phase('closeWithTrace', { platform });
        await phase('waitForClosed');
        await phase('closedChecks', { platform });
      }
    }

    // --- real pointer and keyboard interaction on one platform ------------
    await metrics(1435);
    await phase('mount', { platform: 'win32', theme: 'light' });
    const closedPoint = await phase('togglePoint');
    await mouseTo(closedPoint);
    await phase('tooltipChecks', { state: 'closed' });
    await mouseTo(await phase('awayPoint'));
    await evaluate("new Promise((done) => { const started = performance.now(); const tick = () => { if (!document.querySelector('.ui-tooltip')) return done(true); if (performance.now() - started > 3000) throw new Error('the pointer-leave tooltip did not clear'); requestAnimationFrame(tick); }; tick(); })");
    const focusInfo = await phase('focusInfo');
    const tabOrder = [];
    for (let index = 0; index < 6; index += 1) {
      await keyTap({ key: 'Tab', code: 'Tab', virtualKeyCode: 9 });
      const focused = await evaluate('document.activeElement ? (document.activeElement.className || document.activeElement.tagName) : null');
      tabOrder.push(focused);
      if (typeof focused === 'string' && focused.includes('app-work-panel-toggle')) break;
    }
    await phase('focusRingChecks');
    await keyTap({ key: 'Enter', code: 'Enter', virtualKeyCode: 13, text: '\r' });
    await phase('keyboardOpenChecks');
    await phase('makeTab');
    await phase('tabCloseChecks');
    const openPoint = await phase('togglePoint');
    // Point at the toggle and click, then hold still. The toggle rides the
    // dock edge out from under the cursor, so any hover wash left on it is
    // washed-out state the user watches for the whole exit animation.
    await mouseTo(openPoint);
    await mousePress(openPoint);
    await mouseRelease(openPoint);
    {
      const washed = [];
      const startedAt = Date.now();
      while (Date.now() - startedAt < 1800) {
        const state = await phase('hoverWashSample');
        if (!state) break;
        if (state.hover && !isTransparentColor(state.bg)) washed.push(state);
        if (!state.dock) break;
      }
      assert.deepEqual(washed, [],
        'the hover wash leaves with the dock while the pointer stays still: '
          + JSON.stringify(washed.slice(0, 3)));
    }
    await phase('waitForClosed');
    await clickAt(await phase('togglePoint'));
    await phase('openChecks', { platform: 'win32' });
    await phase('maximizeViaClick');
    await phase('maximizedChecks', { platform: 'win32' });
    await phase('restoreViaClick');
    await phase('dragStart').then(async (handle) => {
      await mouseTo(handle);
      await mousePress(handle);
      for (const offset of [30, 70, 110, 140]) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: handle.x - offset, y: handle.y, button: 'left', buttons: 1,
        }, sessionId);
      }
      await mouseRelease({ x: handle.x - 140, y: handle.y });
    });
    await phase('afterResize');
    await phase('maximizeViaClick');
    await phase('hideWhileMaximized');
    await phase('reopenSplitChecks');
    await phase('windowCloseWiring');

    if (process.env.ASTERDESK_WORK_PANEL_SCREENSHOT) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
      writeFileSync(process.env.ASTERDESK_WORK_PANEL_SCREENSHOT, Buffer.from(data, 'base64'));
    }

    // Start wide with the sidebar present, then exercise its automatic collapse.
    // The dock remains 360px and the conversation keeps its 450px minimum.
    for (const [width, expectPane] of [[1435, 800], [920, 560], [810, 450]]) {
      await metrics(1435);
      await phase('mount', { platform: 'win32', theme: 'dark' });
      await phase('openViaToggle');
      await metrics(width);
      await phase('widthSweepChecks', { expectPane });
    }

    // --- narrow window: the main floor protection, not a squeezed dock ----
    await metrics(800);
    await phase('narrowChecks');

    const summary = await phase('result');
    assert.ok(summary, 'the fixture produced no result');
    assert.ok(summary.checks.length >= 100, `expected the full check set, got ${summary.checks.length}`);
    console.log(`Work-panel toggle assertions: ${summary.checks.length}`);
    console.log(`Work-panel toggle samples: ${JSON.stringify(summary.samples)}`);
    if (summary.unstubbed.length) console.log(`Unstubbed host members touched: ${JSON.stringify([...new Set(summary.unstubbed)])}`);
    if (tabOrder.length) console.log(`Tab order reached the toggle through: ${JSON.stringify(tabOrder)}`);
    console.log(`Focus before keyboard activation: ${JSON.stringify(focusInfo)}`);
    console.log(`Window control actions: ${JSON.stringify(summary.windowControl)}`);
  } finally {
    if (consoleEntries.length) console.log(`Page console (bounded): ${JSON.stringify(consoleEntries, null, 2)}`);
    if (child?.exitCode === 0 && socket?.readyState === WebSocket.OPEN) {
      const closed = new Promise(resolve => socket.once('close', resolve));
      socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
      await Promise.race([closed, delay(5000, undefined, { ref: false })]);
    }
    await closeFixtureBrowser(child, socket, browserClosed);
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
