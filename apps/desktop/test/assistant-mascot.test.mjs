import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

function load(url, dependencies = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("require", "exports", code)((name) => dependencies[name] ?? {}, exports);
  return exports;
}

const mascotLib = load(
  new URL("../src/lib/assistant-mascot.ts", import.meta.url),
);

function renderMascot(store) {
  const fullStore = {
    activeSessionId: "assistant-1",
    retainedTranscripts: {},
    ...store,
  };
  const mod = load(
    new URL("../src/components/AssistantDotMascot.tsx", import.meta.url),
    {
      react: React,
      "react/jsx-runtime": jsx,
      "../stores/app-store": {
        useAppStore: (selector) => selector(fullStore),
      },
      "../lib/assistant-mascot": mascotLib,
      "./assistant-mascot.css": {},
    },
  );
  return renderToStaticMarkup(
    React.createElement(mod.AssistantDotMascot, { sessionId: "assistant-1" }),
  );
}

const assistantMessage = (content, status = "streaming") => ({
  role: "assistant",
  content,
  status,
});

test("assistant mascot maps run phase to waiting, thinking, and replying", () => {
  const resolve = mascotLib.resolveAssistantMascotState;
  assert.equal(
    resolve({ running: false, messages: [assistantMessage("你好")] }),
    "waiting",
  );
  assert.equal(resolve({ running: true, messages: [] }), "thinking");
  assert.equal(
    resolve({ running: true, messages: [assistantMessage("   ")] }),
    "thinking",
  );
  assert.equal(
    resolve({ running: true, messages: [assistantMessage("在。需要")] }),
    "replying",
  );
  assert.equal(
    resolve({
      running: true,
      messages: [assistantMessage("在。需要", "complete")],
    }),
    "thinking",
  );
  assert.equal(
    resolve({
      running: true,
      messages: [
        assistantMessage("正在说明"),
        { role: "tool", content: "", status: "streaming" },
      ],
    }),
    "thinking",
  );
});

test("assistant mascot renders decorative element with no caption text", () => {
  const waiting = renderMascot({
    runningSessions: { "assistant-1": false },
    messages: [],
  });
  assert.equal(
    waiting,
    '<span class="assistant-mascot-slot" aria-hidden="true"><dot-mascot state="waiting" size="96" decorative=""></dot-mascot></span>',
  );

  const replying = renderMascot({
    runningSessions: { "assistant-1": true },
    messages: [assistantMessage("在。需要")],
  });
  assert.equal(
    replying,
    '<span class="assistant-mascot-slot" aria-hidden="true"><dot-mascot state="replying" size="96" decorative=""></dot-mascot></span>',
  );
  assert.doesNotMatch(replying, /Dot|aria-label|<text/);

  const thinking = renderMascot({
    runningSessions: { "assistant-1": true },
    messages: [assistantMessage("正在说明", "complete")],
  });
  assert.match(thinking, /state="thinking"/);
});

test("assistant topbar hosts the mascot only for assistant sessions", () => {
  const topbar = readFileSync(
    new URL("../src/components/ConversationTopbar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    topbar,
    /\{isAssistant \? \(\s*<AssistantDotMascot sessionId=\{activeSessionId\} \/>\s*\) : null\}/,
  );
  assert.match(topbar, /import \{ AssistantDotMascot \} from "\.\/AssistantDotMascot";/);
});

test("assistant mascot centers over the conversation column and binds theme ink", () => {
  const css = readFileSync(
    new URL("../src/components/assistant-mascot.css", import.meta.url),
    "utf8",
  );
  const flat = css.replace(/\s+/g, " ");
  const slot = css.match(/\.assistant-mascot-slot\s*\{([^}]*)\}/)?.[1] ?? "";
  for (const declaration of [
    /position:\s*absolute/,
    /top:\s*calc\(var\(--ds-toolbar-height,\s*46px\)\s*\+\s*17px\)/,
    /left:\s*calc\(50%\s*\+\s*var\(--assistant-mascot-center-shift,\s*0px\)\)/,
    /z-index:\s*2/,
    /transform:\s*translate\(-50%,\s*-50%\)/,
    /pointer-events:\s*none/,
  ]) {
    assert.match(slot, declaration);
  }
  assert.match(css, /--dot-mascot-ink:\s*var\(--ds-text-primary\)/);

  // Windows/Linux shorten the top bar by the window-control lane. The slot adds
  // half of that lane back, but only while the bar is actually narrowed by it;
  // an open work panel restores the full-width bar (right: 0) and the plain
  // 50% center already matches the conversation column.
  for (const platform of ["win32", "linux"]) {
    assert.ok(
      flat.includes(
        `:root[data-platform="${platform}"] .conversation-topbar:not(.ct-work-panel-open) .assistant-mascot-slot`,
      ),
      `${platform} compensates for the window-control lane`,
    );
  }
  assert.match(
    flat,
    /--assistant-mascot-center-shift: calc\(var\(--ds-window-controls-width\) \/ 2\);/,
  );

  const chrome = readFileSync(
    new URL("../src/styles/chrome.css", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  assert.ok(
    chrome.includes(
      ':root[data-platform="win32"] .conversation-topbar, :root[data-platform="linux"] .conversation-topbar { right: var(--ds-window-controls-width); }',
    ),
    "top bar still narrows by the window-control lane on win32/linux",
  );
  assert.match(
    chrome,
    /:root\[data-platform="win32"\] \.conversation-topbar\.ct-work-panel-open, :root\[data-platform="linux"\] \.conversation-topbar\.ct-work-panel-open \{ [^}]*right: 0;/,
    "open work panel keeps the full-width top bar",
  );
});

test("sidebar assistant entry uses the static mascot glyph", () => {
  const sidebar = readFileSync(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  const assistantButton = sidebar.match(
    /<button[^>]*data-nav="assistant"[\s\S]*?<\/button>/,
  )?.[0];
  assert.ok(assistantButton);
  assert.match(assistantButton, /<IconAssistantMascot size=\{14\} aria-hidden \/>/);
  assert.doesNotMatch(assistantButton, /IconSparkles/);
  assert.match(sidebar, /import \{[^}]*\bIconAssistantMascot\b[^}]*\} from "\.\/icons";/s);
});

test("mascot glyph redraws the cloud silhouette and both eyes", () => {
  const lucideStub = new Proxy(
    {},
    { get: () => function StubIcon() { return null; } },
  );
  const icons = load(
    new URL("../src/components/icons.tsx", import.meta.url),
    {
      "lucide-react": lucideStub,
      "react/jsx-runtime": jsx,
    },
  );
  const html = renderToStaticMarkup(
    React.createElement(icons.IconAssistantMascot, { size: 14 }),
  );
  const mascotSource = readFileSync(
    new URL("../src/components/dot-mascot.js", import.meta.url),
    "utf8",
  );
  const outline = mascotSource.match(/<path class="m-stroke" d="([^"]+)"/)?.[1];
  assert.ok(outline);
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /viewBox="36 30 128 128"/);
  assert.match(html, /stroke="currentColor"/);
  assert.ok(html.includes(`d="${outline}"`), "outline matches dot-mascot path");
  const eyes = html.match(/<rect[^>]*fill="currentColor"[^>]*>/g) ?? [];
  assert.equal(eyes.length, 2);
  assert.doesNotMatch(html, /animation|keyframes|<text|aria-label|Dot/);
});

test("assistant mascot frosted halo blurs transcript text beneath the cloud", () => {
  const css = readFileSync(
    new URL("../src/components/assistant-mascot.css", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  const halo = css.slice(css.indexOf(".assistant-mascot-slot::before"));
  for (const declaration of [
    /\.assistant-mascot-slot::before \{ content: ""; position: absolute;/,
    /-webkit-backdrop-filter:\s*blur\(14px\)/,
    /backdrop-filter:\s*blur\(14px\)/,
    /-webkit-mask-image:\s*radial-gradient\(/,
    /mask-image:\s*radial-gradient\(/,
    /background:\s*none/,
    /z-index:\s*-1/,
    /pointer-events:\s*none/,
  ]) {
    assert.match(halo, declaration);
  }
  assert.doesNotMatch(
    halo,
    /background:\s*radial-gradient/,
    "halo must not paint a tint over the cloud interior",
  );
  assert.doesNotMatch(halo, /#[0-9a-f]{3,8}\b/i, "no raw colour literals");
  assert.ok(
    css.indexOf(".assistant-mascot-slot::before") < css.indexOf(".assistant-mascot-slot dot-mascot"),
    "halo is painted behind the mascot element",
  );

  const glyph = readFileSync(
    new URL("../src/components/dot-mascot.js", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  assert.match(
    glyph,
    /\.m-stroke \{ fill: none;/,
    "cloud interior stays transparent line art",
  );
});

test("tapping the cloud outline plays the happy hop", () => {
  const css = readFileSync(
    new URL("../src/components/assistant-mascot.css", import.meta.url),
    "utf8",
  );
  const flat = css.replace(/\s+/g, " ");
  const mascotRule =
    css.match(/\.assistant-mascot-slot dot-mascot\s*\{([^}]*)\}/)?.[1] ?? "";
  // The slot is click-through, so the element itself must leave the topbar's
  // drag region or the click would start a window drag instead.
  assert.match(mascotRule, /-webkit-app-region:\s*no-drag/);
  assert.match(mascotRule, /app-region:\s*no-drag/);
  assert.match(flat, /\.assistant-mascot-slot \{[^}]*pointer-events:\s*none/);

  const glyph = readFileSync(
    new URL("../src/components/dot-mascot.js", import.meta.url),
    "utf8",
  );
  const compact = glyph.replace(/\s+/g, " ");
  // Only the cloud silhouette catches the pointer, not the whole 96px box.
  assert.match(compact, /\.m-hit \{[^}]*pointer-events: all;[^}]*cursor: pointer;/);
  assert.match(compact, /class="m-hit" d="/);
  // A tap on the cloud runs the same celebrate() hop the preview page used.
  assert.match(
    compact,
    /_handleSelfInteraction\(\) \{ this\.celebrate\(\); \}/,
    "self tap triggers celebrate()",
  );
  assert.match(
    compact,
    /this\.addEventListener\("pointerdown", this\._onSelfDown\)/,
  );
});
