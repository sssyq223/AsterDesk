import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = path => JSON.stringify(path.replaceAll("\\", "/"));

// Mount the actual transcript, menu provider and clipboard action. Only the
// desktop IPC boundary and system clipboard are replaced with synthetic edges.
const entrySource = `
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { createInstance } from ${modulePath(require.resolve("i18next"))};
import { I18nextProvider } from ${modulePath(require.resolve("react-i18next"))};
import { ChatTranscript } from ${modulePath(join(root, "src/features/chat/transcript/ChatTranscript.tsx"))};
import { useAppStore } from ${modulePath(join(root, "src/stores/app-store.ts"))};
import { syncAssistantSessionIds } from ${modulePath(join(root, "src/lib/assistant-presentation.ts"))};

const checks = [];
const check = (ok, label) => { if (!ok) throw Error(label); checks.push(label); };
const waitFor = (predicate, label) => new Promise((resolve, reject) => {
  let remaining = 200;
  const inspect = () => {
    if (predicate()) resolve();
    else if (--remaining === 0) reject(Error(label));
    else setTimeout(inspect, 10);
  };
  inspect();
});
const sessionId = "assistant-copy-fixture";
let copied;
Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { copied = text; } } });
window.piDesktop = { invoke: async channel => {
  if (channel === "asterdesk/assistant/get") return { primarySessionId: sessionId, sessions: [] };
  return {};
}, on: () => () => {} };
const messages = [
  { id: "owner", role: "user", content: "  [在](asterdesk://session/copy-target)\\nOnly this prompt  ", status: "complete" },
  { id: "first-reply", role: "assistant", content: "First bubble only", status: "complete" },
  { id: "second-reply", role: "assistant", content: "Second bubble only", status: "complete" },
].map((message, i) => ({ ...message, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
const root = createRoot(document.getElementById("root"));
const i18n = createInstance();
const done = result => { document.getElementById("results").textContent = JSON.stringify(result); };
(async () => {
  await i18n.init({ lng: "en", resources: { en: { translation: {} } } });
  syncAssistantSessionIds({ primarySessionId: sessionId });
  useAppStore.setState({ ready: true, page: "chat", activeSessionId: sessionId,
    retainedSessionIds: [sessionId], sessions: [{ id: sessionId, source: "desktop" }], messages, workspace: null });
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><ChatTranscript sessionId={sessionId} messages={messages} isRunning={false}/></I18nextProvider>));
  await waitFor(() => document.querySelector('[data-assistant-quote-id="second-reply"]'), "assistant bubbles must render");
  const item = id => document.querySelector('[data-context-menu-item="' + id + '"]');
  const open = async (element, clearSelection = true) => {
    if (clearSelection) getSelection()?.removeAllRanges();
    flushSync(() => element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 2 })));
    await waitFor(() => item("copy-conversation"), "conversation action must remain available");
  };
  for (const message of messages) {
    const bubble = message.role === "user"
      ? document.querySelector('[data-message-id="owner"] .message-bubble')
      : document.querySelector('[data-assistant-quote-id="' + message.id + '"]');
    check(!!bubble, message.id + " bubble exists");
    await open(bubble);
    check(!!item("copy"), message.id + " offers single-message Copy");
    check(!!item("reply-quote") && !!item("withdraw-assistant-round"), "quote and withdrawal remain available");
    flushSync(() => item("copy").click());
    await waitFor(() => copied === message.content, message.id + " copies only its exact source");
    check(copied === message.content, message.id + " preserves canonical text and whitespace without neighbouring bubbles");
  }
  const selectedBubble = document.querySelector('[data-assistant-quote-id="second-reply"]');
  const textNode = document.createTreeWalker(selectedBubble, NodeFilter.SHOW_TEXT).nextNode();
  const range = document.createRange();
  range.setStart(textNode, 0); range.setEnd(textNode, 6);
  getSelection().addRange(range);
  await open(selectedBubble, false);
  getSelection().removeAllRanges();
  flushSync(() => item("copy").click());
  await waitFor(() => copied === "Second", "Copy preserves the selection captured before menu focus");
  check(copied === "Second", "selected text takes precedence over the complete bubble");
  await open(document.querySelector('[data-assistant-quote-id="second-reply"]'));
  flushSync(() => item("copy-conversation").click());
  await waitFor(() => copied?.includes("First bubble only") && copied?.includes("Second bubble only"), "whole conversation remains copyable");
  check(copied.includes(messages[0].content.trim()), "whole conversation includes owner text");
  const transcript = document.querySelector('[data-scroll-owner="transcript"]');
  check(!!transcript, "transcript background exists");
  await open(transcript);
  check(!item("copy") && !item("reply-quote"), "background never reuses the last bubble");
  check(!!item("copy-conversation"), "background retains whole-conversation copy");
  done({ checks });
})().catch(error => done({ checks, error: String(error) }));
`;

test("personal assistant right-click copies one exact bubble or the whole conversation explicitly", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 120000,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "assistant-message-copy-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, entrySource);
    const bundle = await build({ configFile: false, root, logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: { alias: { "react/jsx-runtime": require.resolve("react/jsx-runtime") } },
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: { write: false, minify: false, lib: { entry, name: "AssistantMessageCopy", formats: ["iife"] } } });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run",
      "--disable-background-networking", "--window-size=1200,900", `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=10000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, `Browser fixture did not complete: ${dom.slice(-1000)}`);
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(result.checks.length >= 16, JSON.stringify(result));
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
