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
    '<span class="assistant-mascot-slot" aria-hidden="true"><dot-mascot state="waiting" size="60" decorative=""></dot-mascot></span>',
  );

  const replying = renderMascot({
    runningSessions: { "assistant-1": true },
    messages: [assistantMessage("在。需要")],
  });
  assert.equal(
    replying,
    '<span class="assistant-mascot-slot" aria-hidden="true"><dot-mascot state="replying" size="60" decorative=""></dot-mascot></span>',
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

test("assistant mascot slot centers in the toolbar and binds theme ink", () => {
  const css = readFileSync(
    new URL("../src/components/assistant-mascot.css", import.meta.url),
    "utf8",
  );
  const slot = css.match(/\.assistant-mascot-slot\s*\{([^}]*)\}/)?.[1] ?? "";
  for (const declaration of [
    /position:\s*absolute/,
    /top:\s*calc\(50%\s*\+\s*2px\)/,
    /left:\s*50%/,
    /transform:\s*translate\(-50%,\s*-50%\)/,
    /pointer-events:\s*none/,
  ]) {
    assert.match(slot, declaration);
  }
  assert.match(css, /--dot-mascot-ink:\s*var\(--ds-text-primary\)/);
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
