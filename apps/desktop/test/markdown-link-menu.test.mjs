import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const markdownSource = await readFile(
  new URL("../src/components/Markdown.tsx", import.meta.url),
  "utf8",
);
const koreanCatalog = await readFile(
  new URL("../../../packages/i18n/src/locales/ko/index.ts", import.meta.url),
  "utf8",
);
const previewHookSource = await readFile(
  new URL("../src/hooks/use-preview-target.ts", import.meta.url),
  "utf8",
);
const chatLinkStyles = await readFile(
  new URL("../src/styles/chat-links.css", import.meta.url),
  "utf8",
);

test("chat links use the shared pointer-anchored menu", () => {
  assert.match(markdownSource, /useContextMenu\(\)/);
  assert.match(markdownSource, /<ContextMenu state=\{contextMenu\} onClose=\{closeContextMenu\} \/>/);
  assert.match(markdownSource, /openContextMenu\(event, \{/);
  assert.match(markdownSource, /id: "open-external"/);
  assert.match(markdownSource, /id: "open-workpanel"/);
  assert.match(markdownSource, /id: "copy-address"/);
  assert.match(markdownSource, /id: "reveal-file"/);
  assert.match(markdownSource, /useRevealChatFileRef\(\)/);
});

test("local chat file links resolve before they are revealed", () => {
  assert.match(previewHookSource, /export function useRevealChatFileRef\(\)/);
  // "Show in folder" asks for a directory first, then a file, then the raw path.
  assert.match(previewHookSource, /api\.fsResolveRef\(anchored \?\? raw, sessionId, false, "directory"\)/);
  assert.match(previewHookSource, /api\.fsResolveRef\(anchored \?\? raw, sessionId, false, "file"\)/);
  assert.match(previewHookSource, /if \(result\.cancelled \|\| useAppStore\.getState\(\)\.activeSessionId !== sessionId\) return/);
  assert.match(previewHookSource, /await api\.fsReveal\(relative, sessionId\)/);
  assert.match(previewHookSource, /await api\.fsReveal\(raw, sessionId\)/);
  assert.match(previewHookSource, /chat\.fileRefMissing/);
});

test("assistant local file links are blue and never underlined", () => {
  assert.match(markdownSource, /localFileTarget \? "chat-markdown-file-link" : null/);
  assert.match(
    chatLinkStyles,
    /\.message-row\.assistant \.prose-chat a\.chat-markdown-file-link[\s\S]*?color:\s*var\(--ds-file-link\);[\s\S]*?text-decoration:\s*none;/,
  );
});

test("inline-code file refs share the markdown link's blue, with no resting underline", () => {
  assert.match(
    chatLinkStyles,
    /\.chat-code-link code \{\s*color:\s*var\(--ds-file-link\);\s*text-decoration:\s*none;/,
  );
  // The grey dotted resting baseline made the same path paint differently
  // depending on whether the model wrote it as code or as a link.
  assert.doesNotMatch(chatLinkStyles, /text-decoration:\s*underline dotted/);
  assert.doesNotMatch(chatLinkStyles, /\.chat-code-link code \{[^}]*--ds-text-secondary/);
  // A user bubble keeps its own ink regardless of the assistant-local blue.
  assert.match(
    chatLinkStyles,
    /\.message-row\.user \.message-bubble \.chat-code-link code \{\s*color:\s*var\(--ds-user-message-fg\);/,
  );
});

test("copy link feedback follows the clipboard result", () => {
  assert.match(markdownSource, /await navigator\.clipboard\.writeText\(target\)/);
  assert.match(markdownSource, /t\("settings\.linkCopied"/);
  assert.match(markdownSource, /t\("settings\.linkCopyFailed"/);
  assert.doesNotMatch(
    markdownSource,
    /void navigator\.clipboard\.writeText\([^)]+\);\s*showToast\(/,
  );
});

test("Korean ships every chat link setting and menu label", () => {
  for (const key of [
    "linkOpenTarget",
    "linkOpenTargetWorkpanel",
    "linkOpenTargetExternal",
    "linkContextMenuOpenExternal",
    "linkContextMenuOpenWorkpanel",
    "linkContextMenuCopy",
    "linkContextMenuRevealFile",
    "linkCopied",
    "linkCopyFailed",
  ]) {
    assert.match(koreanCatalog, new RegExp(`\\b${key}:`), key);
  }
});
