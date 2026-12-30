import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";

test("sidebar renders global pins once, outside project folding with complete histories", async () => {
  const previousDocument = globalThis.document;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const old = "2020-01-01T00:00:00Z";
    const session = (id, projectPath, updatedAt = old) => ({
      id,
      title: id,
      projectPath,
      createdAt: old,
      updatedAt,
    });
    const pins = [
      session("open-pin", "/open"),
      session("collapsed-pin", "/collapsed"),
      session("closed-pin", "/closed"),
      session("temporary-pin", null),
      session("blank-path-pin", "   "),
      session("archived-pin", "/open"),
      session("archived-project-pin", "/archived"),
    ];
    const now = Date.now();
    const normal = Array.from({ length: 11 }, (_, index) =>
      session(`normal-${String(index).padStart(2, "0")}`, "/open", new Date(now - index * 86_400_000).toISOString()),
    );
    const temporary = Array.from({ length: 12 }, (_, index) =>
      session(`temporary-extra-${String(index).padStart(2, "0")}`, null));
    const meta = Object.fromEntries(pins.map(({ id }) => [id, { pinned: true }]));
    meta["archived-pin"].archived = true;
    const seed = {
      sessions: [...pins, ...normal, session("temporary-normal", null), ...temporary],
      sessionMeta: meta,
      projectMeta: {
        "/open": { collapsed: false },
        "/closed": { name: "Closed project" },
        "/collapsed": { collapsed: true },
        "/archived": { archived: true },
      },
      openProjectPaths: ["/open", "/collapsed"],
      openProjects: [],
      workspace: null,
      activeProjectPath: null,
      activeSessionId: null,
      selectingSessionId: null,
      page: "chat",
      projectCollapsed: {},
      sessionView: { sort: "recent", archived: false },
    };
    const render = (overrides = {}) => {
      Object.assign(useAppStore.getInitialState(), seed, overrides);
      globalThis.document = { documentElement: { dataset: { theme: "light" } } };
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(Sidebar, {
            collapsed: false,
            onToggle() {},
            sidebarWidth: 275,
            onWidthChange() {},
            onWidthCommit() {},
          }),
        ),
      );
    };
    const rows = (html) =>
      [...html.matchAll(/data-sidebar-session-row="([^"]+)"/g)].map((match) => match[1]);
    const pinnedSection = (html) =>
      html.match(/<section[^>]*data-sidebar-session-section="pinned"[\s\S]*?<\/section>/)?.[0] ??
      "";
    // Pending interaction must remain visible while another conversation is selected.
    const waitingIds = ["open-pin", "temporary-normal", "normal-00"];
    const pendingAsks = Object.fromEntries(waitingIds.map(id => [id, [{sessionId:id,requestId:`ask-${id}`,questions:[]}]]));
    const runningSessions = Object.fromEntries(waitingIds.map(id => [id, true]));
    const waiting = render({activeSessionId:"normal-01",pendingAsks,runningSessions});
    for (const id of waitingIds) {
      const start = waiting.indexOf(`data-sidebar-session-row="${id}"`);
      const end = waiting.indexOf('data-sidebar-session-row=', start + 1);
      const row = waiting.slice(start, end < 0 ? undefined : end);
      assert.match(row, /thread-item-confirmation/);
      assert.doesNotMatch(row, /thread-item-status running/);
    }
    const resolved = render({activeSessionId:"normal-01",pendingAsks:{},runningSessions});
    assert.doesNotMatch(resolved, /thread-item-confirmation/);
    assert.match(resolved, /thread-item-status running/);
    const approval = render({pendingAsks:{},pendingPermissions:{"open-pin":[{requestId:"permission"}]}});
    assert.match(approval, /thread-item-confirmation/);
    const html = render({pendingAsks:{},pendingPermissions:{},runningSessions:{}});
    const expectedPins = [
      "blank-path-pin",
      "closed-pin",
      "collapsed-pin",
      "open-pin",
      "temporary-pin",
    ];
    assert.deepEqual(rows(pinnedSection(html)), expectedPins);
    assert.match(pinnedSection(html), /closed-pin/);
    const pinnedHtml = pinnedSection(html);
    const blankPathStart = pinnedHtml.indexOf('data-sidebar-session-row="blank-path-pin"');
    const nextRow = pinnedHtml.indexOf("data-sidebar-session-row=", blankPathStart + 1);
    const blankPathRow = pinnedHtml.slice(blankPathStart, nextRow === -1 ? undefined : nextRow);
    assert.match(blankPathRow, /blank-path-pin/);
    assert.doesNotMatch(pinnedSection(html), /sidebar-time-group/);
    assert.ok(
      html.indexOf('data-sidebar-session-section="pinned"') <
        html.indexOf('data-sidebar-session-section="temporary"'),
    );
    assert.equal(rows(html).length, new Set(rows(html)).size, "pins have no duplicate rows");
    // Time buckets form one complete list without headers or pagination.
    assert.doesNotMatch(html, /sidebar-time-group-header/);
    assert.deepEqual(rows(html).filter((id) => id.startsWith("normal-")),
      Array.from({ length: 11 }, (_, index) => `normal-${String(index).padStart(2, "0")}`));
    assert.doesNotMatch(html, /sidebar-family-more/);
    assert.deepEqual(rows(html).filter(id => id.startsWith("temporary-extra-")), temporary.map(item => item.id));
    assert.ok(rows(html).includes("temporary-normal"));
    assert.ok(!rows(html).includes("archived-pin"));
    assert.ok(!rows(html).includes("archived-project-pin"));

    const unpinned = render({ sessionMeta: {} });
    assert.equal(pinnedSection(unpinned), "");
    assert.ok(rows(unpinned).includes("temporary-pin"));
    assert.ok(!rows(unpinned).includes("closed-pin"), "unpin respects closed project tabs");
    const collapsedGroup =
      unpinned.match(/data-sidebar-project-group="\/collapsed"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      collapsedGroup,
      /class="sidebar-session-group-body project collapsed"[^>]*aria-hidden="true"/,
    );
    // Keep the inert shell but unmount the hidden rows.
    assert.match(collapsedGroup, /inert=""/);
    assert.match(
      collapsedGroup,
      /<div class="sidebar-session-group-clip"><div class="sidebar-session-group-list">/,
    );
    assert.deepEqual(rows(collapsedGroup), []);
    const reopened = render({
      sessionMeta: {},
      projectMeta: { ...seed.projectMeta, "/collapsed": { collapsed: false } },
    });
    assert.deepEqual(rows(reopened).filter(id => id === "collapsed-pin"), ["collapsed-pin"]);
    assert.equal(pinnedSection(reopened), "");

    // The same three layers carry an expanded group, which is neither hidden
    // from AT nor inert.
    const openGroup =
      html.match(/data-sidebar-project-group="\/open"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      openGroup,
      /class="sidebar-session-group-body project "[^>]*aria-hidden="false"/,
    );
    assert.doesNotMatch(openGroup, /inert/);
    assert.match(
      openGroup,
      /<div class="sidebar-session-group-clip"><div class="sidebar-session-group-list">/,
    );
    assert.ok(rows(openGroup).length > 0, "an expanded group renders its rows");

    const defaultMarkup = render({ projectMeta: { ...seed.projectMeta, "/open": {} } });
    const defaultGroup = defaultMarkup.match(/data-sidebar-project-group="\/open"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(defaultGroup, /data-action="toggle-project-collapse"/);
    assert.match(defaultGroup, /aria-expanded="false"/);
    assert.match(defaultGroup, /class="sidebar-session-group-body project collapsed"[^>]*aria-hidden="true" inert=""/);
    assert.deepEqual(rows(defaultGroup), [], "folded history mounts no rows");
    assert.deepEqual(rows(pinnedSection(defaultMarkup)), expectedPins, "global pins remain available");

    // A retained project with no sessions is the empty state, and it has to sit
    // in the same list layer so the fold animates it away too.
    const withEmptyProject = render({
      openProjectPaths: [...seed.openProjectPaths, "/empty"],
    });
    const emptyGroup =
      withEmptyProject.match(/data-sidebar-project-group="\/empty"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(
      emptyGroup,
      /<div class="sidebar-session-group-clip"><div class="sidebar-session-group-list"><div class="sidebar-session-empty">/,
    );
    assert.deepEqual(rows(emptyGroup), [], "an empty project renders no session rows");
    const restored = render({ sessionView: { sort: "recent", archived: true } });
    assert.equal(rows(pinnedSection(restored)).length, pins.length);
    assert.equal(rows(restored).length, new Set(rows(restored)).size);

    const selectedRows = (markup) => [...markup.matchAll(
      /class="thread-item active[^"]*" data-sidebar-session-row="([^"]+)"/g,
    )].map((match) => match[1]);
    for (const id of ["normal-00", "open-pin", "temporary-normal", "temporary-pin"]) {
      const selected = render({ activeProjectPath: "/open", activeSessionId: id });
      assert.deepEqual(selectedRows(selected), [id]);
      assert.match(selected, /data-sidebar-project-group="\/open" data-current-workspace="true"/);
      assert.doesNotMatch(selected, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    }
    const selecting = render({
      activeProjectPath: "/open", activeSessionId: "normal-00", selectingSessionId: "open-pin",
    });
    assert.deepEqual(selectedRows(selecting), ["open-pin"]);
    const foldedSelection = render({
      activeProjectPath: "/open", activeSessionId: "normal-00",
      projectMeta: { ...seed.projectMeta, "/open": { collapsed: true } },
    });
    assert.deepEqual(selectedRows(foldedSelection), [], "before client navigation the group is inert");
    assert.match(foldedSelection, /data-current-workspace="true"[\s\S]*?aria-hidden="true" inert=""/);
    assert.doesNotMatch(foldedSelection, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    for (const overrides of [
      { activeSessionId: null },
      { activeSessionId: "normal-00", page: "settings" },
    ]) {
      const withoutSelection = render({ activeProjectPath: "/open", ...overrides });
      assert.deepEqual(selectedRows(withoutSelection), []);
      assert.match(withoutSelection, /data-current-workspace="true"/);
      assert.doesNotMatch(withoutSelection, /class="sidebar-session-group project-group [^"]*\bactive\b/);
    }
  } finally {
    globalThis.document = previousDocument;
    await server.close();
  }
});
