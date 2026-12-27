import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const roots = Array.from({ length: 23 }, (_, i) => "root-" + (i + 1));
const ids = [roots[0], "worker", "approval", ...roots.slice(1), "branch", "target"];

const fixture = `
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "@asterdesk/i18n/locales/en";
import { SidebarFamilies } from "/src/features/sessions/SidebarFamilies";
import { useSidebarLinks, useSidebarDestination } from "/src/features/sessions/useSidebarFamilies";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const ids = ${JSON.stringify(ids)};
const parents = { worker: "root-1", approval: "worker", branch: "root-22", target: "branch" };
// Only the preload boundary is synthetic. Provider activation, link reads,
// grouping, pagination and disclosure all run through the renderer.
window.piDesktop = {
  async invoke(channel, { sessionIds }) {
    if (channel !== "asterdesk/session/collaboration/links") throw new Error(channel);
    const links = sessionIds.filter(id => parents[id]).map(sessionId => ({
      sessionId, creatorSessionId: parents[sessionId],
    }));
    return { ok: true, data: { links } };
  },
};

function Sidebar({ target, enabled = true, updated = false }) {
  const items = ids.map(id => ({ id, title: id, source: "desktop" }));
  const plugins = [{ enabled, sessionCollaborationSidebar: true }];
  const links = useSidebarLinks(items, plugins, new Set(), () => false);
  const attention = { "root-1": "failed", worker: "failed", approval: "permission",
    target: updated ? "permission" : undefined };
  return <SidebarFamilies items={items} links={links} target={target} hidden={false}
    attention={id => attention[id]}
    renderRow={({ id }) => <button key={id} data-sidebar-session-row={id}>{id}</button>} />;
}

function PinFixture({ selected }) {
  const [pinned, setPinned] = useState(true);
  const [opened, setOpened] = useState(null);
  const all = ids.map(id => ({ id, title: id }));
  const pins = new Set(pinned ? ["target"] : []);
  const links = useSidebarLinks(all, [{ enabled: true, sessionCollaborationSidebar: true }], pins, () => false);
  const { target, restorePinFocus } = useSidebarDestination(selected,
    id => pins.has(id) ? { section: "pinned" } : { section: "projects", project: "/work" }, setOpened);
  const row = ({ id }) => <div key={id} data-sidebar-session-row={id}>
    <button data-action="session-menu" onClick={() => {
      setPinned(!pinned);
      restorePinFocus(id);
    }}>{id}</button>
  </div>;
  return <>
    {pinned && row({ id: "target" })}
    <SidebarFamilies items={all.filter(item => !pins.has(item.id))} links={links} target={target}
      hidden={opened?.section !== "projects" || opened?.project !== "/work"}
      attention={() => undefined} renderRow={row} />
  </>;
}

async function exercise() {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
  const host = document.getElementById("root");
  const app = createRoot(host);
  const render = props => act(async () => { app.render(<Sidebar {...props} />); });
  const rows = () => Array.from(host.querySelectorAll("[data-sidebar-session-row]"),
    row => row.dataset.sidebarSessionRow);
  const toggle = id => host.querySelector('[data-sidebar-session-row="' + id + '"]')
    ?.closest(".sidebar-family-row")?.querySelector("button[aria-expanded]");
  const more = () => host.querySelector(".sidebar-family-more");
  const click = button => act(async () => {
    if (!button) throw new Error("Missing control among rows: " + rows().join(", "));
    button.click();
  });
  const result = {};
  await render({});
  const first = toggle("root-1");
  result.initial = rows();
  result.more = more()?.innerText;
  result.expanded = first?.ariaExpanded;
  result.summary = first?.ariaLabel;
  result.badges = first?.innerText;
  await click(first);
  await click(toggle("worker"));
  result.opened = rows();
  await click(more());
  result.loaded = rows();
  result.remaining = more()?.innerText;

  await render({ target: "target" });
  result.revealed = rows();
  result.ancestors = [toggle("root-22")?.ariaExpanded, toggle("branch")?.ariaExpanded];
  result.hasMore = !!more();
  await click(toggle("root-22"));
  result.collapsed = rows();
  await render({ target: "target", updated: true });
  result.refreshed = rows();
  result.stillCollapsed = toggle("root-22")?.ariaExpanded;
  result.updatedSummary = toggle("root-22")?.ariaLabel;

  await render({ target: "root-1" });
  await render({ target: "target" });
  result.reselected = rows();
  await render({ target: "target", enabled: false });
  result.disabled = rows();
  result.grouped = !!host.querySelector(".sidebar-family-row, button[aria-expanded]");
  // Control the frame boundary rather than sleeping in a background browser.
  const frames = new Map();
  let frame = 0;
  window.requestAnimationFrame = callback => { frames.set(++frame, callback); return frame; };
  window.cancelAnimationFrame = key => frames.delete(key);
  const flush = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(callback => callback(performance.now()));
  };
  const menu = () => host.querySelector('[data-sidebar-session-row="target"] [data-action="session-menu"]');
  await act(async () => { app.render(<PinFixture selected={null} />); });
  result.pinnedOnly = rows();
  await click(menu());
  flush();
  result.unpinnedFocus = !!menu() && document.activeElement === menu();
  result.unpinnedAncestors = [toggle("root-22")?.ariaExpanded, toggle("branch")?.ariaExpanded];
  await click(menu());
  flush();
  result.repinnedFocus = !!menu() && document.activeElement === menu();
  await act(async () => { app.render(<PinFixture selected="approval" />); });
  flush();
  result.switched = rows().includes("approval");
  // Moving another row must not navigate back to the selected chat on the next frame.
  const scrolled = [];
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.dataset.sidebarSessionRow); };
  await click(menu());
  await act(async () => { flush(); });
  await click(menu());
  await act(async () => { flush(); });
  await act(async () => { app.render(<PinFixture selected="approval" />); });
  flush();
  result.focusWithSelection = !!menu() && document.activeElement === menu();
  result.relocations = scrolled.slice();
  // A subsequent selection cancels the pending focus and scroll of the old row.
  scrolled.length = 0;
  await click(menu());
  await act(async () => { app.render(<PinFixture selected="root-2" />); });
  flush();
  result.lastNavigation = scrolled;
  result.staleFocus = !!menu() && document.activeElement === menu();
  HTMLElement.prototype.scrollIntoView = scroll;
  await act(async () => { app.unmount(); });
  return result;
}

exercise().then(result => {
  document.getElementById("results").textContent = JSON.stringify(result);
}).catch(error => {
  document.getElementById("results").textContent = JSON.stringify({ error: String(error) });
});
`;

test("sidebar pages roots, reveals a selected descendant once, and ungroups on disable", {
  skip: !process.env.ASTERDESK_TEST_BROWSER && !existsSync(browser) &&
    "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "sidebar-families-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, fixture);
    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: { dedupe: ["react", "react-dom", "react-i18next", "i18next", "@asterdesk/i18n"] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "SidebarFamiliesTest", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><div id="root"></div><pre id="results"></pre>' +
      '<script>window.onerror = message => { document.getElementById("results").textContent = JSON.stringify({ error: message }); };</script>' +
      "<script>" + script.replaceAll("</script", "<\\/script") + "</script>");
    const dom = execFileSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=6000", "--dump-dom",
      pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "No sidebar results: " + dom.slice(-1000));
    const result = JSON.parse(raw);
    assert.equal(result.error, undefined, result.error);

    assert.deepEqual(result.initial, roots.slice(0, 10));
    assert.match(result.more, /Load 10 more/);
    assert.equal(result.expanded, "false");
    assert.match(result.summary, /Child chats: 1/);
    assert.match(result.summary, /Waiting for permission: 1/);
    assert.match(result.summary, /Failed: 1/, "do not count the root's own failure");
    assert.deepEqual(result.pinnedOnly, ["target"]);
    assert.equal(result.unpinnedFocus, true);
    assert.deepEqual(result.unpinnedAncestors, ["true", "true"]);
    assert.equal(result.repinnedFocus, true);
    assert.equal(result.switched, true);
    assert.equal(result.focusWithSelection, true);
    assert.deepEqual(result.relocations, ["target", "target"]);
    assert.deepEqual(result.lastNavigation, ["root-2"]);
    assert.equal(result.staleFocus, false);
    assert.match(result.badges, /!1/);
    assert.match(result.badges, /×1/);
    assert.deepEqual(result.opened, ids.slice(0, 12), "descendants do not consume root slots");
    assert.deepEqual(result.loaded, ids.slice(0, 22), "load exactly ten more roots");
    assert.match(result.remaining, /Load 3 more/);

    const revealed = [...ids.slice(0, 24), "branch", "target", "root-23"];
    assert.deepEqual(result.revealed, revealed);
    assert.deepEqual(result.ancestors, ["true", "true"]);
    assert.equal(result.hasMore, false);
    assert.deepEqual(result.collapsed, ids.slice(0, -2));
    assert.deepEqual(result.refreshed, result.collapsed, "status updates must respect manual collapse");
    assert.equal(result.stillCollapsed, "false");
    assert.match(result.updatedSummary, /Waiting for permission: 1/);
    assert.deepEqual(result.reselected, revealed, "new navigation reveals the target again");
    assert.deepEqual(result.disabled, ids, "disabled provider restores ordinary session order");
    assert.equal(result.grouped, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
