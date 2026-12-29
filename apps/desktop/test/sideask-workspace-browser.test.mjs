import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { launchIsolatedBrowser } from "./helpers/isolated-browser.mjs";

const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [require.resolve("vite")] }));
const root = fileURLToPath(new URL("..", import.meta.url));
const modulePath = (path) => JSON.stringify(path.replaceAll("\\", "/"));

test("SideAsk user path keeps streaming, configuration and controls isolated from the running parent", {
  timeout: 120000,
}, async (t) => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "sideask-browser-"));
  const entry = join(dir, "fixture.tsx");
  const output = join(dir, "bundle.js");
  writeFileSync(
    entry,
    `
import React from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import i18n from ${modulePath(require.resolve("i18next"))};
import { initReactI18next } from ${modulePath(require.resolve("react-i18next"))};
import { en } from ${modulePath(join(root, "../../packages/i18n/src/locales/en/index.ts"))};
import { IPC } from '@asterdesk/shared';
import { useAppStore } from ${modulePath(join(root, "src/stores/app-store.ts"))};
import { SideAskPanel } from ${modulePath(join(root, "src/components/SideAskPanel.tsx"))};
import ${modulePath(join(root, "src/styles/chat-shell.css"))};
await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const calls = [];
const source = { id: 'parent', title: 'Parent', mode: 'agent', projectId: 'project', providerId: 'provider', modelId: 'A', thinkingLevel: 'off', permissionMode: 'ask', createdAt: '2026-01-01', updatedAt: '2026-01-01', messages: [
 { id: 'old-user', role: 'user', content: 'old task' }, { id: 'old', role: 'assistant', content: 'completed earlier answer', status: 'complete' },
 { id: 'new-user', role: 'user', content: 'new task' }, { id: 'current', role: 'assistant', content: 'persisted intermediate answer', status: 'complete' }
] };
let child; let rejectFork = false; let failPrompt = false; let failGet = false; let staleGet; let holdGet = false; let holdFork = false; let resolveFork;
window.piDesktop = { invoke: async (channel, ...args) => {
 calls.push({ channel, args });
 let data = {};
 if (channel === IPC.invoke.sessionFork) {
   if (rejectFork || args[0].throughMessageId === 'current') return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Only completed earlier turns can be used' } };
   child = { ...source, id: 'child', title: 'Side question', messages: source.messages.slice(0, 2), sideAskParent: args[0].sideAskParent };
   if (holdFork) await new Promise(resolve => { resolveFork = resolve; });
   data = { session: child };
 } else if (channel === IPC.invoke.sessionGet) {
   if (failGet) return { ok: false, error: { code: 'INTERNAL', message: 'Fixture transcript unavailable' } };
   if (holdGet) await new Promise(resolve => { staleGet = resolve; });
   data = { session: child };
 } else if (channel === IPC.invoke.agentPrompt) {
   if (failPrompt) return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Fixture prompt failure' } };
   data = { accepted: true };
 } else if (channel === IPC.invoke.sessionConfigure || channel === IPC.invoke.sessionConfigureModel) {
   child = { ...child, ...args[1] }; data = { session: child };
   if (channel === IPC.invoke.sessionConfigureModel) data.modelSwitch = { turnId: 'child-turn', state: 'pending', ...args[1] };
 } else if (channel === IPC.invoke.planListCheckpoints) data = { checkpoints: [] };
 return { ok: true, data };
}};
useAppStore.setState({ activeSessionId: 'parent', sessions: [source], messages: source.messages, page: 'chat',
 providers: [{ id: 'provider', name: 'Fixture', enabled: true, hasSecret: true, authKind: 'api-key', apiKind: 'openai-completions', models: ['A', 'B'].map(id => ({ id, enabled: true, thinkingLevels: ['off', 'low', 'high'] })) }],
 providerModels: { provider: ['A', 'B'].map(modelId => ({ modelId, name: modelId, reasoning: true, capabilities: ['reasoning'] })) },
 runningSessions: { parent: true }, agentStatuses: { parent: { isRunning: true, turnId: 'parent-turn' } }, isRunning: true });
window.fixture = { store: useAppStore, calls, IPC,
 open: (id = 'old') => useAppStore.getState().openSideAskPanel(id, { selectedText: 'earlier answer' }),
 event: (event) => useAppStore.getState().handleAgentEvent({ sessionId: 'child', ts: Date.now(), turnId: 'child-turn', event }),
 finish: () => useAppStore.setState(s => ({ runningSessions: { parent: true }, agentStatuses: { ...s.agentStatuses, child: { isRunning: false } } })),
 flags: value => { rejectFork = !!value.rejectFork; failPrompt = !!value.failPrompt; failGet = !!value.failGet; holdGet = !!value.holdGet; holdFork = !!value.holdFork; },
 get waitingForGet() { return Boolean(staleGet); },
 releaseGet: () => { staleGet?.(); staleGet = undefined; }, releaseFork: () => resolveFork?.(),
};
createRoot(document.getElementById('root')!).render(<div className="main-pane" style={{position: 'fixed', inset: 0, overflow: 'hidden'}}><div data-testid="parent">Parent stays mounted</div><SideAskPanel /></div>);
`,
  );
  let browser;
  let server;
  try {
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: "browser",
      format: "esm",
      outfile: output,
      absWorkingDir: root,
      nodePaths: [join(root, "node_modules")],
      jsx: "automatic",
      logLevel: "silent",
      loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
      alias: {
        i18next: require.resolve("i18next"),
        "react-i18next": require.resolve("react-i18next"),
      },
    });
    const { readFileSync } = await import("node:fs");
    server = createServer((req, res) => {
      if (req.url === "/bundle.js") {
        res.setHeader("Content-Type", "text/javascript");
        res.end(readFileSync(output));
      } else if (req.url === "/bundle.css") {
        res.setHeader("Content-Type", "text/css");
        res.end(readFileSync(join(dir, "bundle.css")));
      } else
        res.end(
          '<html><head><link rel="stylesheet" href="/bundle.css"><style>:root{--ds-toolbar-height:32px}body{margin:0}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>',
        );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    browser = await launchIsolatedBrowser(dir);
    const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => Boolean(window.fixture));
    await page.evaluate(() => window.fixture.open());
    const pane = page.getByRole("complementary", { name: "Ask about the selected content" });
    try {
      await pane.waitFor();
    } catch (error) {
      throw new Error(
        error.message +
          JSON.stringify(
            await page.evaluate(() => ({
              body: document.body.innerText,
              target: window.fixture.store.getState().sideAskPanelTarget,
            })),
          ) +
          errors.join("\n"),
      );
    }
    assert.equal(await page.getByTestId("parent").textContent(), "Parent stays mounted");
    await page.locator(".sideask-panel-input").fill("first question");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () => window.fixture.store.getState().sideAskPanelTarget?.childId === "child",
    );
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().activeSessionId),
      "parent",
    );
    await page.evaluate(() => {
      window.fixture.event({
        type: "status",
        status: { isRunning: true, currentTurnId: "child-turn" },
      });
      window.fixture.event({
        type: "message_start",
        message: { id: "live", role: "assistant", content: "", status: "streaming" },
      });
      window.fixture.event({
        type: "message_update",
        message: {
          id: "live",
          role: "assistant",
          content: "streamed first answer",
          status: "streaming",
        },
      });
    });
    await page.getByText("streamed first answer", { exact: false }).waitFor();
    await page.evaluate(() => {
      window.fixture.event({
        type: "tool_start",
        toolCallId: "tool",
        toolName: "read",
        args: { path: "fixture.txt" },
      });
    });
    await page.waitForFunction(() =>
      window.fixture.store.getState().retainedTranscripts.child.some((row) => row.id === "tool"),
    );
    await page.getByLabel("SideAsk model", { exact: true }).selectOption({ label: "B" });
    await page.waitForFunction(() =>
      window.fixture.calls.some(
        (call) => call.channel === window.fixture.IPC.invoke.sessionConfigureModel,
      ),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.find(
            (call) => call.channel === window.fixture.IPC.invoke.sessionConfigureModel,
          ).args[0],
      ),
      "child",
    );
    assert.equal(
      await page.evaluate(
        () => window.fixture.store.getState().sessions.find((row) => row.id === "parent").modelId,
      ),
      "A",
    );
    await page.waitForFunction(
      () => !document.querySelector('select[aria-label="SideAsk thinking"]').disabled,
    );
    await page.getByLabel("SideAsk thinking", { exact: true }).selectOption({ label: "High" });
    await page.waitForFunction(
      () =>
        window.fixture.calls.filter(
          (call) => call.channel === window.fixture.IPC.invoke.sessionConfigureModel,
        ).length === 2,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.fixture.calls
          .filter((call) => call.channel === window.fixture.IPC.invoke.sessionConfigureModel)
          .map((call) => call.args[0]),
      ),
      ["child", "child"],
    );
    await page.evaluate(() => {
      window.fixture.event({
        type: "tool_permission_request",
        request: {
          sessionId: "child",
          requestId: "child-permission",
          toolCallId: "write",
          toolName: "Write",
          argsPreview: { path: "note.txt" },
          risk: "medium",
          reason: "Save child note",
        },
      });
      window.fixture.event({
        type: "asktool_request",
        request: {
          sessionId: "child",
          requestId: "child-question",
          toolCallId: "ask",
          questions: [{ question: "Continue this child?", options: ["Yes", "No"] }],
        },
      });
    });
    await page.getByRole("button", { name: "Allow once", exact: true }).click();
    await page.waitForFunction(() =>
      window.fixture.calls.some(
        (call) => call.channel === window.fixture.IPC.invoke.toolResolvePermission,
      ),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.find(
            (call) => call.channel === window.fixture.IPC.invoke.toolResolvePermission,
          ).args[0].requestId,
      ),
      "child-permission",
    );
    await page.getByText("Continue this child?", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    await page.waitForFunction(() =>
      window.fixture.calls.some(
        (call) => call.channel === window.fixture.IPC.invoke.askToolResolve,
      ),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.find(
            (call) => call.channel === window.fixture.IPC.invoke.askToolResolve,
          ).args[0].requestId,
      ),
      "child-question",
    );
    await page.getByRole("button", { name: "Stop generating", exact: true }).click();
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls
            .filter((call) => call.channel === window.fixture.IPC.invoke.agentAbort)
            .at(-1).args[0].sessionId,
      ),
      "child",
    );
    await page.evaluate(() => window.fixture.finish());
    await page.locator(".sideask-panel-input").fill("continuous followup");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () =>
        window.fixture.calls.filter(
          (call) => call.channel === window.fixture.IPC.invoke.agentPrompt,
        ).length === 2,
    );
    await page.getByText("continuous followup", { exact: false }).waitFor();
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.filter(
            (call) => call.channel === window.fixture.IPC.invoke.sessionFork,
          ).length,
      ),
      1,
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls
            .filter((call) => call.channel === window.fixture.IPC.invoke.agentPrompt)
            .at(-1).args[0].sessionId,
      ),
      "child",
    );
    // Failed child sends retain the draft and retry without a second branch.
    await page.evaluate(() => {
      window.fixture.finish();
      window.fixture.flags({ failPrompt: true });
    });
    await page.locator(".sideask-panel-input").fill("retry child");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("Fixture prompt failure", { exact: false }).waitFor();
    assert.equal(
      await page.evaluate(() => document.querySelector(".sideask-panel-input").value),
      "retry child",
    );
    await page.evaluate(() => window.fixture.flags({ failPrompt: false }));
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () =>
        window.fixture.calls.filter(
          (call) => call.channel === window.fixture.IPC.invoke.agentPrompt,
        ).length === 4,
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.filter(
            (call) => call.channel === window.fixture.IPC.invoke.sessionFork,
          ).length,
      ),
      1,
    );
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1500,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector(".sideask-resize")).display !== "none",
    );
    await page.evaluate(() =>
      document
        .querySelector(".sideask-resize")
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
    );
    await page.waitForFunction(
      () => document.querySelector(".sideask-resize").getAttribute("aria-valuenow") === "440",
    );
    const handle = await page.evaluate(() => {
      const rect = document.querySelector(".sideask-resize").getBoundingClientRect();
      return { x: rect.right - 1, y: rect.y + 100 };
    });
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...handle });
    await page.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...handle,
      button: "left",
      clickCount: 1,
    });
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: handle.x - 40,
      y: handle.y,
      button: "left",
      buttons: 1,
    });
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: handle.x - 40,
      y: handle.y,
      button: "left",
      clickCount: 1,
    });
    await page.waitForFunction(
      () => Number(document.querySelector(".sideask-resize").getAttribute("aria-valuenow")) > 460,
    );
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 600,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector(".sideask-resize")).display === "none",
    );
    assert.ok(
      await page.evaluate(
        () =>
          document.querySelector(".sideask-panel").getBoundingClientRect().width <=
          window.innerWidth,
      ),
    );
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1500,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const abortCount = await page.evaluate(
      () =>
        window.fixture.calls.filter((call) => call.channel === window.fixture.IPC.invoke.agentAbort)
          .length,
    );
    await page.getByRole("button", { name: "Collapse SideAsk", exact: true }).click();
    assert.equal(await page.locator(".sideask-panel").count(), 0);
    await page.locator(".sideask-panel-toggle").click();
    await pane.waitFor();
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.filter(
            (call) => call.channel === window.fixture.IPC.invoke.agentAbort,
          ).length,
      ),
      abortCount,
    );
    await page.getByRole("button", { name: "Close", exact: true }).click();
    assert.equal(
      await page.evaluate(() =>
        window.fixture.store.getState().sessions.some((row) => row.id === "child"),
      ),
      true,
    );
    await page.locator(".sideask-panel-toggle").click();
    await page.locator(".sideask-panel-entry").click();
    await page.locator(".sideask-model-controls").waitFor();
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().activeSessionId),
      "parent",
    );
    t.diagnostic("streaming, controls, resizing, collapse and history verified");
    // A failed history read is recoverable without navigation or a new branch.
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.evaluate(() => {
      window.fixture.flags({ failGet: true });
      window.fixture.store.getState().openSideAskPanel("old", { childId: "child" });
    });
    await page.getByText("Fixture transcript unavailable", { exact: false }).waitFor();
    await page.evaluate(() => window.fixture.flags({}));
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-error"));
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().activeSessionId),
      "parent",
    );
    t.diagnostic("transcript-load failure and retry verified");
    // Wait for an actual outstanding read before closing; reselecting an already
    // open child alone does not dispatch another detail request.
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.evaluate(() => {
      window.fixture.flags({ holdGet: true });
      window.fixture.store.getState().openSideAskPanel("old", { childId: "child" });
    });
    await page.waitForFunction(() => window.fixture.waitingForGet);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.evaluate(() => {
      window.fixture.flags({ holdGet: false });
      window.fixture.releaseGet();
    });
    await page.waitForFunction(() => !window.fixture.store.getState().sideAskPanelTarget);
    assert.equal(await page.evaluate(() => window.fixture.store.getState().messages[1].id), "old");
    t.diagnostic("outstanding transcript read after close verified");
    // Host rejects the persisted assistant inside the active turn, not merely streaming rows.
    await page.evaluate(() => {
      window.fixture.finish();
      window.fixture.open("current");
    });
    await page.locator(".sideask-panel-input").fill("forbidden current-turn ask");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().pendingForkSessionIds.parent),
      undefined,
    );
    // Late fork and transcript reads must not reopen or navigate after switching parent.
    await page.evaluate(() => {
      window.fixture.flags({ holdFork: true });
      window.fixture.open();
    });
    await page.locator(".sideask-panel-input").fill("late question");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () => window.fixture.store.getState().pendingForkSessionIds.parent === true,
    );
    await page.evaluate(() => {
      window.fixture.store.setState({ activeSessionId: "other", messages: [] });
      window.fixture.releaseFork();
    });
    await page.waitForFunction(() => !window.fixture.store.getState().pendingForkSessionIds.parent);
    assert.equal(await page.locator(".sideask-panel").count(), 0);
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().activeSessionId),
      "other",
    );
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
