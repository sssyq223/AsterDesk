import { readAppSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isRemoteProjectPath } from "../src/lib/sidebar-session-groups.ts";
import { loadStyles } from "./helpers/styles.mjs";

const sidebarSource = await readFile(
  new URL("../src/components/Sidebar.tsx", import.meta.url),
  "utf8",
);
const hoverSource = await readFile(
  new URL("../src/features/sessions/SessionHoverCard.tsx", import.meta.url),
  "utf8",
);
const hoverHookSource = await readFile(
  new URL("../src/features/sessions/useSessionHoverCard.ts", import.meta.url),
  "utf8",
);
const globalStyles = await loadStyles();
const appSource = await readAppSource();
const panelSource = await readFile(
  new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url),
  "utf8",
);
const shortcutSource = await readFile(
  new URL("../../../packages/shared/src/keyboard-shortcuts.ts", import.meta.url),
  "utf8",
);
test("home sidebar exposes only the supported destination entries", () => {
  assert.match(sidebarSource, /data-nav="home"/);
  assert.doesNotMatch(sidebarSource, /data-nav="plugins"/);
  assert.match(sidebarSource, /data-nav="settings"/);
  assert.doesNotMatch(sidebarSource, /data-nav="projects"/);
  assert.doesNotMatch(sidebarSource, /data-nav="pulls"/);
  assert.doesNotMatch(sidebarSource, /data-nav="scheduled"/);
  assert.doesNotMatch(sidebarSource, /t\("nav\.(?:pullRequests|scheduled)"\)/);
});

test("settings lives in the footer while search and notifications remain in the header", () => {
  const footer = sidebarSource.slice(sidebarSource.indexOf('className="sidebar-footer no-drag"'));
  assert.match(footer, /data-nav="settings"/);
  assert.doesNotMatch(footer, /data-nav="search"|<NotificationCenter/);
  assert.doesNotMatch(sidebarSource, /data-nav="plugins"|sidebar-search-action/);
  const header = sidebarSource.slice(
    sidebarSource.indexOf('className="sidebar-header"'),
    sidebarSource.indexOf('className="sidebar-primary-actions'),
  );
  assert.match(header, /data-nav="search"/);
  assert.match(header, /<NotificationCenter onBeforeOpen=\{\(\) => closeMenus\(false\)\} \/>/);
  assert.equal(sidebarSource.split('data-nav="settings"').length - 1, 1);
  assert.match(sidebarSource, /aria-pressed=\{page === "settings"\}/);
});

test("sidebar footer stays fixed below the scrollable body with bottom breathing room", () => {
  assert.match(sidebarSource, /<\/SidebarSection>\s*<\/div>\s*<div className="sidebar-footer no-drag">/);
  assert.match(globalStyles, /\.sidebar-footer\s*\{[^}]*flex:\s*0 0 auto;[^}]*margin:\s*auto 8px 8px;/s);
});

test("sidebar brand returns to the chat home", () => {
  const brandButton = sidebarSource.match(
    /<TooltipButton\s+type="button"\s+className="brand no-drag"[\s\S]*?<\/TooltipButton>/,
  )?.[0] ?? "";

  assert.match(brandButton, /data-nav="home"/);
  assert.match(brandButton, /ariaLabel=\{t\("nav\.home"\)\}/);
  assert.match(brandButton, /onClick=\{\(\) => setPage\("chat"\)\}/);
  assert.doesNotMatch(brandButton, /<BrandLogo/);
  assert.match(brandButton, /t\("app\.shellName"\)/);
});

test("top-level sidebar sections expose persistent collapse controls", () => {
  assert.match(sidebarSource, /SIDEBAR_SECTION_STATE_KEY/);
  assert.match(sidebarSource, /toggleSidebarSection\("pinned"\)/);
  assert.match(sidebarSource, /toggleSidebarSection\("projects"\)/);
  assert.match(sidebarSource, /toggleSidebarSection\("sessions"\)/);
  assert.match(sidebarSource, /aria-controls="sidebar-pinned-content"/);
  assert.match(sidebarSource, /aria-controls="sidebar-projects-content"/);
  assert.match(sidebarSource, /aria-controls="sidebar-sessions-content"/);
  // The bodies are clipped rather than switched off, so the shut rows have to
  // leave the tab order on their own; `inert` replaces what `hidden` provided.
  assert.match(sidebarSource, /data-collapsed=\{collapsedSections\.pinned \? "true" : undefined\}/);
  assert.match(sidebarSource, /data-collapsed=\{collapsedSections\.projects \? "true" : undefined\}/);
  assert.match(sidebarSource, /data-collapsed=\{collapsedSections\.sessions \? "true" : undefined\}/);
  assert.match(sidebarSource, /inert=\{collapsedSections\.pinned\}/);
  assert.match(sidebarSource, /inert=\{collapsedSections\.projects\}/);
  assert.match(sidebarSource, /inert=\{collapsedSections\.sessions\}/);
  assert.doesNotMatch(sidebarSource, /<div[^>]*hidden=\{collapsedSections\./);
});

test("a collapsed section animates its height instead of snapping shut", () => {
  assert.match(
    globalStyles,
    /\.sidebar-session-groups,\s*\.sidebar-session-group-body\s*\{[^}]*interpolate-size:\s*allow-keywords/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-groups,\s*\.sidebar-session-group-body\s*\{[^}]*transition:\s*height/s,
  );
  // A flex item's automatic minimum size is its content, so the box would
  // refuse to shrink and the transition would finish in a single frame.
  assert.match(
    globalStyles,
    /\.sidebar-session-groups,\s*\.sidebar-session-group-body\s*\{[^}]*min-height:\s*0/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-group-body\[data-collapsed="true"\][^}]*\{[^}]*height:\s*0/s,
  );
});

test("top-level disclosure arrows stay after the label and branding keeps a small left inset", () => {
  assert.match(
    globalStyles,
    /\.sidebar-section-collapse-toggle\s*\{[^}]*direction:\s*ltr;/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-section-collapse-toggle\s*>\s*svg\s*\{[^}]*order:\s*2;/s,
  );
  assert.match(globalStyles, /\.brand\s*\{[^}]*padding:\s*0 6px 0 20px;/s);
});

test("top-level sidebar section labels share the same typography and inset", () => {
  assert.match(globalStyles, /\.sidebar-list-label\s*\{[^}]*display:\s*inline-flex;[^}]*min-height:\s*18px;[^}]*font-size:\s*var\(--text-base\);[^}]*line-height:\s*var\(--leading-row\);/s);
  assert.match(globalStyles, /\.sidebar-list-toolbar-secondary\s*\{[^}]*padding-right:\s*4px;[^}]*padding-left:\s*var\(--ds-sidebar-row-inset\);/s);
  // Sections share one gap, and it is read from the token so the two rhythms
  // (rows inside a list, blocks against each other) stay distinguishable.
  assert.match(globalStyles, /\.sidebar-pinned-sessions,[\s\S]*?\.sidebar-standalone-sessions\s*\{[^}]*gap:\s*var\(--ds-sidebar-section-gap\);/s);
});

test("sidebar header retains branding and exposes search notifications and collapse", () => {
  const header = sidebarSource.match(
    /<div className="sidebar-header">[\s\S]*?<\/div>\s*<\/div>/,
  )?.[0] ?? "";

  assert.match(header, /className="brand no-drag"/);
  assert.match(header, /className="sidebar-header-actions no-drag"/);
  assert.match(header, /IconSearch/);
  assert.doesNotMatch(header, /IconSettings/);
  assert.match(header, /NotificationCenter/);
  assert.match(header, /<IconSidebar/);
  assert.match(header, /data-nav="toggle-sidebar"/);
  assert.doesNotMatch(appSource, /IconChevronLeft|IconChevronRight/);
});

test("work panel collapse control is the viewport-fixed shell toggle", () => {
  assert.match(appSource, /"app-work-panel-toggle no-drag"/);
  assert.match(appSource, /collapseWorkPanel\(\)/);
  assert.doesNotMatch(panelSource, /onCollapse/);
  assert.doesNotMatch(panelSource, /work-panel-toolbar-collapse/);
  assert.doesNotMatch(panelSource, /work-panel-collapse/);
  assert.doesNotMatch(panelSource, /collapsePanel/);
  assert.match(
    globalStyles,
    /\.main-titlebar\.work-panel-open\s*\{[^}]*padding-right:\s*0;/s,
  );
  assert.match(
    globalStyles,
    /:root\[data-platform="win32"\] \.main-titlebar\.work-panel-open,[\s\S]*:root\[data-platform="linux"\] \.main-titlebar\.work-panel-open\s*\{[^}]*right:\s*0;/,
  );
  // The reservation is platform-scoped; the base header rule stays neutral.
  assert.doesNotMatch(
    globalStyles,
    /^\.work-panel-header\s*\{[^}]*margin-right:/ms,
  );
});

test("macOS hides sidebar branding and keeps header actions beside traffic lights", () => {
  assert.doesNotMatch(sidebarSource, /sidebar-macos-drag-row/);
  assert.match(
    globalStyles,
    /:root\[data-platform="darwin"\] \.sidebar-header\s*\{[^}]*padding-left:\s*var\(--ds-window-lead-inset\);/s,
  );
  assert.match(
    globalStyles,
    /:root\[data-platform="darwin"\] \.sidebar-header > \.brand\s*\{[^}]*display:\s*none;/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-header-actions\s*\{[^}]*margin-left:\s*auto;/s,
  );
});

test("destination history is available through shortcuts without titlebar buttons", () => {
  assert.match(shortcutSource, /id: "navigateBack"[\s\S]*?"Mod\+BracketLeft"/);
  assert.match(appSource, /case "navigateBack"/);
  assert.match(appSource, /useAppStore\.getState\(\)\.navBack\(\)/);
  assert.match(shortcutSource, /id: "navigateForward"[\s\S]*?"Mod\+BracketRight"/);
  assert.match(appSource, /case "navigateForward"/);
  assert.match(appSource, /useAppStore\.getState\(\)\.navForward\(\)/);
  assert.doesNotMatch(appSource, /title=\{t\("nav\.(?:back|forward)"\)\}/);
});

test("sidebar shows retained projects before the bounded standalone session list", () => {
  const newProjectAction = sidebarSource.match(
    /<SidebarSectionHeader[\s\S]*?className="sidebar-list-toolbar"[\s\S]*?data-action="new-project"[\s\S]*?<\/SidebarSectionHeader>/,
  )?.[0] ?? "";
  const standaloneSessions = sidebarSource.match(
    /data-sidebar-session-section="temporary"[\s\S]*?<\/SidebarSection>/,
  )?.[0] ?? "";

  assert.match(newProjectAction, /t\("nav\.projects"\)/);
  assert.match(newProjectAction, /<IconPlus size=\{14\}/);
  assert.match(newProjectAction, /openProjectPicker\(\)/);
  assert.match(standaloneSessions, /t\("nav\.sessions"/);
  assert.doesNotMatch(standaloneSessions, /data-action="new-standalone-session"/);
  assert.doesNotMatch(standaloneSessions, /createSession\(\{ projectPath: null \}\)/);
  assert.match(standaloneSessions, /<SidebarFamilies items=\{temporarySessionHistory\}/);
  assert.ok(
    sidebarSource.indexOf('data-action="new-project"') <
      sidebarSource.indexOf('data-sidebar-session-section="temporary"'),
  );
  assert.match(sidebarSource, /pinnedProjectEntries\.map\(renderProjectGroup\)/);
  assert.match(sidebarSource, /unpinnedProjectEntries\.length > 0 \? unpinnedProjectEntries\.map\(renderProjectGroup\)/);
  // The session list runs at its natural content height and owns no scroller:
  // the sidebar column scrolls as one surface, so no section can starve or
  // squash its neighbours. "No nested viewport" is now `clip`: the section
  // collapses by animating its height, which `visible` would leak past.
  assert.match(
    globalStyles,
    /\.sidebar-session-group-body\.standalone\s*\{[^}]*flex:\s*0 0 auto;[^}]*overflow:\s*clip;/,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-groups\.sidebar-project-groups\s*\{[^}]*flex:\s*0 0 auto;[^}]*max-height:\s*none;[^}]*overflow:\s*clip;/,
  );
  assert.doesNotMatch(
    sidebarSource,
    /sidebar-session-groups sidebar-project-groups[^`]*overflow-auto/,
  );
  assert.doesNotMatch(sidebarSource, /data-sidebar-project-group="temporary"/);
});

test("sidebar project and session lists stay coordinated with the global type scale", () => {
  assert.match(
    globalStyles,
    /\.thread-item-title\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-size:\s*var\(--text-base\);[^}]*font-weight:\s*var\(--font-weight-normal\);[^}]*color:\s*var\(--ds-text-primary\);/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-group-title\s*\{[^}]*font-size:\s*var\(--text-base\);/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-empty\s*\{[^}]*font-size:\s*var\(--text-base\);/s,
  );
});

test("pinned project rows replace the folder glyph with a filled star", () => {
  assert.match(
    sidebarSource,
    /entry\.meta\.pinned \? \([\s\S]*?<IconStar\s+size=\{15\}\s+fill="currentColor"[\s\S]*?className="sidebar-project-pin"[\s\S]*?\) : \([\s\S]*?<IconFolder size=\{15\} strokeWidth=\{2\}\s+aria-hidden/,
  );
  assert.match(
    globalStyles,
    /\.sidebar-project-pin\s*\{[^}]*flex:\s*0 0 auto;[^}]*color:\s*var\(--ds-accent\);/s,
  );
});

test("project sessions reserve the chat column while standalone sessions show the chat glyph", () => {
  assert.match(sidebarSource, /options\?\.projectPath \? \([\s\S]*?thread-item-icon-placeholder/);
  assert.match(sidebarSource, /<IconChat size=\{14\} className="thread-item-icon"/);
  assert.match(globalStyles, /\.thread-item-icon-placeholder\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;[^}]*flex:\s*0 0 14px;/s);
});

test("project section keeps its create action while sessions have no duplicate create entry", () => {
  assert.match(sidebarSource, /data-sidebar-section=\"sessions\"/);
  assert.match(sidebarSource, /data-sidebar-section=\"projects\"/);
  assert.match(sidebarSource, /openSectionMenu\(\"sessions\"/);
  assert.match(sidebarSource, /openSectionMenu\(\"projects\"/);
  assert.match(sidebarSource, /data-sidebar-section-menu=\{sectionMenu\}/);
  assert.match(sidebarSource, /if \(sectionMenu === "sessions"\) return null;/);
  assert.match(
    sidebarSource,
    /className=\"sidebar-row-menu sidebar-floating-menu sidebar-section-menu\"/,
  );
  assert.match(sidebarSource, /e\.button === 2/);
  assert.match(sidebarSource, /addEventListener\("pointerdown"/);
});

test("sidebar floating menus open to the anchor's right", () => {
  const triggerPlacement = sidebarSource.match(
    /const placeMenu = useCallback\([\s\S]*?\n  }, \[\]\);/,
  )?.[0] ?? "";
  const pointPlacement = sidebarSource.match(
    /const placeMenuAtPoint = useCallback\([\s\S]*?\n  }, \[\]\);/,
  )?.[0] ?? "";

  assert.match(triggerPlacement, /left:\s*Math\.max\(/);
  assert.match(triggerPlacement, /rect\.right \+ 4/);
  assert.doesNotMatch(triggerPlacement, /window\.innerWidth/);
  assert.doesNotMatch(triggerPlacement, /right:\s*Math\.max/);
  assert.match(pointPlacement, /left:\s*Math\.max\(/);
  assert.match(pointPlacement, /x \+ 4/);
  assert.doesNotMatch(pointPlacement, /window\.innerWidth/);
  assert.match(sidebarSource, /placeMenuAtPoint\(event\.clientX, event\.clientY\)/);
  assert.match(sidebarSource, /left: menuPosition\.left/);
  assert.doesNotMatch(sidebarSource, /right: menuPosition\.right/);
});

test("portaled sort menu does not stretch to the viewport edge", () => {
  const basePopoverRule = globalStyles.match(
    /\.sidebar-row-menu,\n\.sidebar-popover\s*\{[^}]*\}/s,
  )?.[0] ?? "";
  const floatingPopoverRule =
    globalStyles.match(/\.sidebar-popover\.sidebar-floating-menu\s*\{[^}]*\}/s)?.[0] ?? "";

  assert.match(basePopoverRule, /position:\s*fixed;/);
  assert.doesNotMatch(basePopoverRule, /position:\s*absolute;/);
  assert.match(floatingPopoverRule, /top:\s*auto;/);
  assert.match(floatingPopoverRule, /right:\s*auto;/);
  assert.match(globalStyles, /\.sidebar-floating-menu\s*\{[^}]*width:\s*max-content;/s);
  assert.match(globalStyles, /\.sidebar-floating-menu\s*\{[^}]*max-width:\s*calc\(100vw - 16px\);/s);
});

test("sessions toolbar exposes sorting only; new conversations use the primary action", () => {
  const sortIndex = sidebarSource.indexOf('data-action="session-sort"');
  const newSessionIndex = sidebarSource.indexOf('data-action="new-standalone-session"');

  assert.ok(sortIndex >= 0);
  assert.equal(newSessionIndex, -1);
});

test("sidebar action icons stay quiet until their toolbar or row is hovered", () => {
  const toolbarButton = globalStyles.match(
    /\.sidebar-toolbar-button\s*\{[^}]+\}/s,
  )?.[0] ?? "";
  assert.match(toolbarButton, /opacity:\s*0/);
  assert.match(
    globalStyles,
    /\.sidebar-list-toolbar:hover \.sidebar-toolbar-button,[\s\S]*?\.sidebar-list-toolbar:focus-within \.sidebar-toolbar-button,[\s\S]*?opacity:\s*1;/,
  );
  assert.match(globalStyles, /\.thread-item:hover \.thread-item-more,/);
  assert.match(
    globalStyles,
    /\.sidebar-session-group-header:hover \.thread-item-more,[\s\S]*?\.sidebar-session-group-header:focus-within \.thread-item-more,/,
  );
  assert.match(
    globalStyles,
    /\.sidebar-session-group-header:hover \.sidebar-session-group-add,[\s\S]*?\.sidebar-session-group-header:focus-within \.sidebar-session-group-add,[\s\S]*?opacity:\s*1;/,
  );
});

test("project rows expose folder actions and full-path hover", () => {
  assert.match(sidebarSource, /data-action="open-project-folder"/);
  assert.match(sidebarSource, /api\.openProjectFolder\(entry\.path\)/);
  assert.doesNotMatch(sidebarSource, /data-action="edit-project-instructions"/);
  assert.doesNotMatch(sidebarSource, /<ProjectInstructionsDialog/);
  assert.doesNotMatch(sidebarSource, /data-action="open-session-folder"/);
  assert.doesNotMatch(sidebarSource, /api\.openSessionFolder\(/);
  assert.match(
    sidebarSource,
    /className="sidebar-session-group-title project-toggle"[\s\S]*?tooltip=\{isRemoteProjectPath\(entry\.path\) \? t\("project\.remoteReadOnly"\) : entry\.path\}[\s\S]*?tooltipDelayMs=\{500\}[\s\S]*?aria-describedby=\{`\$\{projectId\}-path-description`\}/,
  );
  assert.match(sidebarSource, /<TooltipButton/);
  assert.match(globalStyles, /\.ui-tooltip-path\s*\{[^}]*width:\s*max-content/);
  assert.match(globalStyles, /\.ui-tooltip-path\s*\{[^}]*max-width:\s*min\(420px,\s*calc\(100vw - 16px\)\)/);
  const description = sidebarSource.match(/<span id=\{`\$\{projectId\}-path-description`\} className="sr-only">\s*\{([^{}]+)\}/);
  assert.ok(description, "the title's accessible description must exist");
  const tooltip = sidebarSource.match(/className="sidebar-session-group-title project-toggle"\s+tooltip=\{([^{}]+)\}/);
  assert.ok(tooltip);
  const t = key => {
    assert.equal(key, "project.remoteReadOnly");
    return "Localized remote read-only workspace";
  };
  for (const expression of [tooltip[1], description[1]]) {
    const label = new Function("entry", "t", "isRemoteProjectPath", `return (${expression});`);
    const localPath = "D:/Projects/full path/项目";
    assert.equal(label({ path: localPath }, t, isRemoteProjectPath), localPath);
    assert.equal(label({ path: "remote-project:opaque" }, t, isRemoteProjectPath), t("project.remoteReadOnly"));
  }
});

test("sidebar row menus omit project reassignment and switching actions", () => {
  assert.doesNotMatch(sidebarSource, /data-action="move-session-to-project"/);
  assert.doesNotMatch(sidebarSource, /t\("nav\.moveToProject"/);
  assert.doesNotMatch(sidebarSource, /t\("project\.switch"/);
  assert.match(
    sidebarSource,
    /if \(!entry\.active && !\(await selectProject\(entry\.path\)\)\) return;/,
  );
});

test("session rows use the hover card instead of a native title tooltip", () => {
  const sessionMain = sidebarSource.match(
    /className="thread-item-main"[\s\S]*?<\/button>/,
  )?.[0] ?? "";

  assert.match(sessionMain, /showSessionHoverCard\(/);
  assert.match(sessionMain, /<ScrollingThreadTitle title=\{taskTitle\(session\.title\)\} \/>/);
  assert.match(hoverSource, /className="sidebar-session-hover-card"/);
  assert.match(hoverSource, /className="sidebar-session-hover-card-title"/);
  assert.match(sessionMain, /onFocusCapture=/);
  assert.match(sessionMain, /aria-describedby=/);
  assert.match(hoverHookSource, /\}, 500\)/);
  assert.match(hoverHookSource, /event\.key === "Escape"/);
  assert.match(hoverHookSource, /addEventListener\("scroll", hide, true\)/);
  assert.match(hoverHookSource, /addEventListener\("visibilitychange", onVisibility\)/);
});

test("session hover cards expose readable models and keyboard-navigable session links", () => {
  assert.match(hoverSource, /role="dialog"/);
  assert.match(hoverSource, /summary\?\.modelName \|\| summary\?\.providerName/);
  assert.doesNotMatch(hoverSource, /modelKey\?\.includes\("\/"\)/);
  assert.match(hoverSource, /sidebar-session-hover-card-id-row/);
  assert.match(hoverSource, /data-session-id=\{session\.id\}/);
  assert.doesNotMatch(hoverSource, /sessionCollaboration\.checkedAt/);
  assert.doesNotMatch(hoverSource, /sessionCollaboration\.provider/);
  assert.doesNotMatch(hoverSource, /nav\.hoverCardLocalTask/);
  assert.match(hoverSource, /data-session-link=\{summary\.createdBySession\.sessionId\}/);
  assert.match(hoverSource, /const createdSessions = visibleCreatedSessions\(summary\?\.createdSessions, sessionMeta, sessions\)/);
  assert.match(hoverSource, /createdSessions\.slice\(0, 8\)/);
  assert.match(hoverSource, /type="button"/);
  assert.match(hoverSource, /onClick=\{\(\) => openSessionReference/);
  assert.match(hoverSource, /onFocusCapture=\{keepVisible\}/);
  assert.match(hoverHookSource, /setTimeout\(\(\) => \{[\s\S]*?hide\(\);[\s\S]*?\}, 160\)/);
  assert.match(globalStyles, /\.sidebar-session-hover-card\s*\{[\s\S]*?pointer-events:\s*auto;/);
  assert.match(globalStyles, /\.sidebar-session-hover-card-session-link:focus-visible\s*\{[\s\S]*?outline:/);
});

test("sidebar primary actions precede history and reuse shell commands", async () => {
  const actions = sidebarSource.match(/<div className="sidebar-primary-actions no-drag">[\s\S]*?<\/div>/)?.[0] ?? "";
  assert.doesNotMatch(actions, /onOpenSearch/);
  assert.match(actions, /onClick=\{onNewTask\}/);
  assert.doesNotMatch(actions, /<input|SearchDialog|newSession\(/);
  const header = sidebarSource.slice(sidebarSource.indexOf('className="sidebar-header-actions'), sidebarSource.indexOf('className="sidebar-primary-actions'));
  assert.match(header, /onOpenSearch\(\)/);
  assert.ok(header.indexOf('data-nav="settings"') < header.indexOf('data-nav="search"'));
  assert.ok(header.indexOf('data-nav="search"') < header.indexOf('<NotificationCenter'));
  assert.ok(header.indexOf('<NotificationCenter') < header.indexOf('data-nav="toggle-sidebar"'));
  assert.ok(sidebarSource.indexOf(actions) < sidebarSource.indexOf('className="sidebar-body no-drag"'));
  assert.match(appSource, /<Sidebar[\s\S]*?onNewTask=\{\(\) => void runMenuCommand\("newTask"\)\}[\s\S]*?onOpenSearch=\{\(\) => setSearchOpen\(true\)\}/);
  assert.match(appSource, /case "newTask":[\s\S]*?await store\.newSession\(\)/);
  assert.match(globalStyles, /\.sidebar-primary-action > span\s*\{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/s);
  assert.match(globalStyles, /\.sidebar-primary-action\s*\{[^}]*font-size:\s*var\(--text-base\);/s);
});

test("collapsed titlebars keep only the sidebar toggle while chat has no duplicate actions", async () => {
  const topbar = await readFile(new URL("../src/components/ConversationTopbar.tsx", import.meta.url), "utf8");
  const chrome = await readFile(new URL("../src/features/app/chrome.tsx", import.meta.url), "utf8");
  const shell = await readFile(new URL("../src/features/app/AppShell.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(topbar, /className="ct-right"|onClick=\{onNewTask\}|onClick=\{onOpenSearch\}/);
  assert.doesNotMatch(chrome, /onClick=\{onNewTask\}|onClick=\{onOpenSearch\}/);
  const fallbacks = shell.match(/<CollapsedTitlebarActions[\s\S]*?\/>/g) ?? [];
  assert.equal(fallbacks.length, 2);
  for (const fallback of fallbacks) assert.doesNotMatch(fallback, /onNewTask=|onOpenSearch=/);
  assert.match(shell, /if \(page === "settings" \|\| page === "plugins"\)[\s\S]*?<SearchDialog open=\{searchOpen\}/);
});

test("hidden row actions stay out of the row's click path", () => {
  // Resting state: the invisible control is not a pointer target at all.
  assert.match(
    globalStyles,
    /\.thread-item-more\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;[^}]*\}/s,
  );
  assert.match(
    globalStyles,
    /\.thread-item:focus-within \.thread-item-more,\s*\n\.thread-item-more:focus-visible\s*\{[^}]*pointer-events:\s*auto;/s,
  );
  // Without hover there is no reveal, so a no-hover pointer gets the controls
  // visible and tappable instead of an invisible gutter.
  assert.match(
    globalStyles,
    /@media \(hover: none\)\s*\{[\s\S]*?\.sidebar-row-actions \.thread-item-more,[\s\S]*?opacity:\s*1;\s*\n\s*pointer-events:\s*auto;/,
  );
  // The row itself stays clickable where the hidden control used to swallow
  // the click, and spelled-out controls never double-fire the row.
  assert.match(sidebarSource, /if \(target\?\.closest\("button, \[data-action\]"\)\) return;/);
  assert.match(sidebarSource, /className=\{`thread-item[\s\S]*?onClick=\{\(event\) => \{/);
});

test("a blurred window releases latched row hover and actions", () => {
  assert.match(sidebarSource, /const \[windowFocused, setWindowFocused\] = useState\(true\)/);
  assert.match(sidebarSource, /window\.addEventListener\("focus", onWindowFocus\)/);
  assert.match(sidebarSource, /window\.addEventListener\("blur", onWindowBlur\)/);
  assert.match(sidebarSource, /data-window-blur=\{windowFocused \? undefined : "true"\}/);
  assert.match(
    globalStyles,
    /\.sidebar\[data-window-blur="true"\] \.thread-item:hover:not\(\.active\),\s*\.sidebar\[data-window-blur="true"\] \.project-group:not\(\.is-drop-target\) > \.sidebar-session-group-header:hover\s*\{[^}]*background:\s*transparent;/s,
  );
  assert.match(
    globalStyles,
    /\.sidebar\[data-window-blur="true"\] \.thread-item:hover \.thread-item-more:not\(\[aria-expanded="true"\]\),[\s\S]*?opacity:\s*0;\s*\n\s*pointer-events:\s*none;/,
  );
});

test("sidebar rows share one hover surface and workspace context never paints selection", () => {
  assert.match(
    globalStyles,
    /\.thread-item,\s*\.sidebar-session-group-header\s*\{[^}]*border-radius:\s*var\(--radius-sm\);[^}]*transition:/,
  );
  assert.match(
    globalStyles,
    /\.thread-item:hover,\s*\.thread-item.active,\s*\.project-group > \.sidebar-session-group-header:hover\s*\{[^}]*background:\s*var\(--ds-bg-hover\);/,
  );
  assert.match(globalStyles, /\.thread-item.active\s*\{[^}]*background:\s*var\(--ds-bg-active\);/);
  assert.match(globalStyles, /\.sidebar-session-group-title\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--ds-text-primary\);/);
  assert.doesNotMatch(globalStyles, /\.project-group\.active/);
  assert.doesNotMatch(globalStyles, /\.sidebar-session-group-title\.project-toggle:hover/);
  assert.match(sidebarSource, /data-current-workspace=\{entry\.active \? "true" : undefined\}/);
  assert.match(globalStyles, /:focus-visible\s*\{[^}]*outline:\s*1\.5px solid/);
  assert.match(globalStyles, /\.project-group\.is-drop-target > \.sidebar-session-group-header\s*\{[^}]*outline:[^}]*background:/);
  assert.match(globalStyles, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.thread-item,\s*\.sidebar-session-group-header\s*\{\s*transition-duration:\s*0\.01ms !important;/);
});
