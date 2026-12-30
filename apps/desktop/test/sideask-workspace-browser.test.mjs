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
import { WorkPanel } from ${modulePath(join(root, "src/components/workpanel/WorkPanel.tsx"))};
import { switchWorkPanelSession } from ${modulePath(join(root, "src/stores/slices/work-panel-slice.ts"))};
import ${modulePath(join(root, "src/styles/tokens.css"))};
import ${modulePath(join(root, "src/styles/base.css"))};
import ${modulePath(join(root, "src/styles/composer.css"))};
import ${modulePath(join(root, "src/styles/chat-shell.css"))};
import ${modulePath(join(root, "src/styles/work-panel.css"))};
import ${modulePath(join(root, "src/styles/composer-menus.css"))};
await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const calls = [];
const source = { id: 'parent', title: 'Parent', mode: 'agent', projectId: 'project', providerId: 'provider', modelId: 'A', thinkingLevel: 'off', permissionMode: 'ask', createdAt: '2026-01-01', updatedAt: '2026-01-01', messages: [
 { id: 'old-user', role: 'user', content: 'old task' }, { id: 'old', role: 'assistant', content: 'completed earlier answer ' + 'long source '.repeat(80), status: 'complete' },
 { id: 'new-user', role: 'user', content: 'new task' }, { id: 'current', role: 'assistant', content: 'persisted intermediate answer', status: 'complete' }
] };
const other = { ...source, id: 'other', title: 'Other parent', messages: [] };
let completedGets = 0;
let child; let rejectFork = false; let failPrompt = false; let failGet = false; let staleGet; let holdGet = false; let holdFork = false; let resolveFork;
window.piDesktop = { on: () => () => {}, invoke: async (channel, ...args) => {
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
   completedGets++;
 } else if (channel === IPC.invoke.agentPrompt) {
   if (failPrompt) return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Fixture prompt failure' } };
   data = { accepted: true };
 } else if (channel === IPC.invoke.sessionConfigure || channel === IPC.invoke.sessionConfigureModel) {
   child = { ...child, ...args[1] }; data = { session: child };
   if (channel === IPC.invoke.sessionConfigureModel) data.modelSwitch = { turnId: 'child-turn', state: 'pending', ...args[1] };
 } else if (channel === IPC.invoke.planListCheckpoints) data = { checkpoints: [] };
 return { ok: true, data };
}};
useAppStore.setState({ activeSessionId: 'parent', sessions: [source, other], messages: source.messages, page: 'chat',
 workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null, workPanelContexts: {}, workPanelWidth: 560,
 providers: [{ id: 'provider', name: 'Fixture', enabled: true, hasSecret: true, authKind: 'api-key', apiKind: 'openai-completions', models: ['A', 'B'].map(id => ({ id, enabled: true, thinkingLevels: ['off', 'low', 'high'] })) }],
 providerModels: { provider: ['A', 'B'].map(modelId => ({ modelId, name: modelId, reasoning: true, capabilities: ['reasoning'] })) },
 runningSessions: { parent: true }, agentStatuses: { parent: { isRunning: true, turnId: 'parent-turn' } }, isRunning: true });
window.fixture = { store: useAppStore, calls, IPC,
 open: (id = 'old') => useAppStore.getState().openSideAskPanel(id, { selectedText: 'earlier answer' }),
 event: (event) => {
   if (event.message) {
     const index = child.messages.findIndex(row => row.id === event.message.id);
     child = { ...child, messages: index < 0 ? [...child.messages, event.message] : child.messages.map((row, i) => i === index ? event.message : row) };
   }
   useAppStore.getState().handleAgentEvent({ sessionId: 'child', ts: Date.now(), turnId: 'child-turn', event });
 },
 switchParent: (id) => useAppStore.setState(state => ({ ...switchWorkPanelSession(state, id), activeSessionId: id, messages: id === 'parent' ? source.messages : other.messages })),
 reopen: () => useAppStore.getState().openWorkPanelTab({ id: 'sideask', kind: 'sideask' }),
 get completedGets() { return completedGets; },
 finish: () => useAppStore.setState(s => ({ runningSessions: { parent: true }, agentStatuses: { ...s.agentStatuses, child: { isRunning: false } } })),
 flags: value => { rejectFork = !!value.rejectFork; failPrompt = !!value.failPrompt; failGet = !!value.failGet; holdGet = !!value.holdGet; holdFork = !!value.holdFork; },
 get waitingForGet() { return Boolean(staleGet); },
 releaseGet: () => { staleGet?.(); staleGet = undefined; }, releaseFork: () => resolveFork?.(),
};
function Parent() {
 const node = React.useRef(null);
 React.useEffect(() => { window.fixture.parentNode = node.current; window.fixture.parentMounts = (window.fixture.parentMounts || 0) + 1; }, []);
 return <main ref={node} className="main-pane" data-testid="parent" style={{flex: '1 1 0', minWidth: 0}}>Parent stays mounted</main>;
}
function Workspace() {
 const open = useAppStore(state => state.workPanelOpen);
 const [width, setWidth] = React.useState(window.innerWidth);
 React.useEffect(() => {
   const resize = () => setWidth(window.innerWidth);
   window.addEventListener('resize', resize);
   return () => window.removeEventListener('resize', resize);
 }, []);
 return <div data-testid="workspace" style={{position: 'fixed', inset: 0, display: 'flex', overflow: 'hidden'}}><Parent />{open && <WorkPanel containerWidth={width} sidebarCollapsed onClose={() => useAppStore.getState().collapseWorkPanel()} />}</div>;
}
createRoot(document.getElementById('root')!).render(<Workspace />);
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
        // Expand Tailwind theme variables for this esbuild-only browser fixture.
        res.end(readFileSync(join(dir, "bundle.css"), "utf8").replaceAll("@theme", ":root"));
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
    const pane = page.locator("#work-panel-surface-sideask");
    const closeSideAsk = async () => {
      await page.getByRole("button", { name: "Close Ask about the selected content", exact: true }).click();
      await page.waitForFunction(() => !window.fixture.store.getState().workPanelTabs.some(tab => tab.id === "sideask"));
    };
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
    assert.deepEqual(await page.evaluate(() => {
      const surface = document.getElementById("work-panel-surface-sideask");
      const tab = document.getElementById(surface.getAttribute("aria-labelledby"));
      return { role: surface.getAttribute("role"), label: tab.textContent.trim(), controls: tab.getAttribute("aria-controls") };
    }), { role: "tabpanel", label: "Ask about the selected content", controls: "work-panel-surface-sideask" });
    assert.equal(await page.getByTestId("parent").textContent(), "Parent stays mounted");
    assert.equal(await page.locator('.sideask-panel details').count(), 0);
    assert.equal(await page.evaluate(() => document.querySelector('.sideask-panel-source').title), 'earlier answer');
    await page.locator('.sideask-panel-history-toggle').click();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.sideask-history-dialog input'));
    assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]').getAttribute('aria-modal')), 'true');
    await page.evaluate(() => {
      const close = document.querySelector('.sideask-history-dialog-head button');
      close.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.sideask-history-dialog input')), true);
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.sideask-history-dialog-head button')), true);
    await page.locator('.sideask-history-dialog-head button').click();
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.sideask-panel-history-toggle')), true);
    await page.locator('.sideask-panel-history-toggle').click();
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    await page.locator('.sideask-panel-history-toggle').click();
    await page.evaluate(() => document.querySelector('.central-dialog-overlay').click());
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    // Real target text must truncate visually while retaining its complete accessible copy.
    await page.evaluate(() => window.fixture.store.getState().openSideAskPanel('old', { selectedText: 'long source '.repeat(80).trim() }));
    await page.waitForFunction(() => document.querySelector('.sideask-panel-source').title.startsWith('long source'));
    assert.deepEqual(await page.evaluate(() => {
      const quote = document.querySelector('.sideask-panel-source');
      return { text: quote.title, nowrap: getComputedStyle(quote).whiteSpace, ellipsis: getComputedStyle(quote).textOverflow, truncated: quote.scrollWidth > quote.clientWidth, accessible: quote.getAttribute('aria-label').includes(quote.title) };
    }), { text: 'long source '.repeat(80).trim(), nowrap: 'nowrap', ellipsis: 'ellipsis', truncated: true, accessible: true });
    await page.evaluate(() => window.fixture.open());
    const draft = page.locator(".sideask-panel-input");
    const geometry = await page.evaluate(() => {
      const editor = document.querySelector(".sideask-panel-input");
      editor.focus();
      const shell = editor.closest(".sideask-panel-compose");
      const toolbar = shell.querySelector(".composer-toolbar");
      const send = toolbar.querySelector(".send-btn:not(.stop)");
      // Compare both surfaces under the same theme, width and focus state.
      const reference = document.createElement("div");
      reference.className = "composer-shell";
      reference.style.cssText = "position:fixed;left:-3000px;width:" + shell.offsetWidth + "px";
      reference.innerHTML = '<div class="composer-input-wrap"><div class="composer-input-stage"><div contenteditable="true" class="composer-input"></div></div></div><div class="composer-toolbar"><div class="composer-left"><button class="icon-btn icon-btn-square" disabled></button></div><div class="composer-right"><button class="icon-btn composer-model-thinking-chip">A</button><button class="send-btn" disabled><svg width="16" height="16"></svg></button></div></div>';
      const noMotion = document.createElement("style");
      noMotion.textContent = ".composer-shell { transition: none !important; }";
      document.body.append(reference, noMotion);
      const style = (element, keys) => keys.map((key) => getComputedStyle(element)[key]);
      const measure = (card, input, bar, action) => ({
        card: style(card, ["backgroundColor", "borderRadius", "borderWidth", "boxShadow"]),
        input: style(input, ["fontFamily", "fontSize", "lineHeight", "resize", "outlineStyle"]),
        bar: style(bar, ["padding", "height"]),
        action: style(action, ["height", "width", "borderRadius", "backgroundColor"]),
      });
      const actual = measure(shell, editor, toolbar, send);
      const mainEditor = reference.querySelector(".composer-input");
      mainEditor.focus();
      const expected = measure(reference, mainEditor, reference.querySelector(".composer-toolbar"), reference.querySelector(".send-btn"));
      const compact = {
        height: editor.getBoundingClientRect().height, padding: getComputedStyle(editor).padding,
        shellHeight: shell.getBoundingClientRect().height, mainHeight: reference.getBoundingClientRect().height,
      };
      reference.remove();
      noMotion.remove();
      editor.focus();
      return { actual, expected, compact };
    });
    assert.deepEqual(geometry.actual, geometry.expected, "SideAsk shares main composer typography, chrome, and footer geometry");
    assert.equal(geometry.compact.height, 28, "the compact SideAsk input starts at one control row");
    assert.equal(geometry.compact.padding, "0px");
    assert.ok(geometry.compact.shellHeight < geometry.compact.mainHeight, "the empty SideAsk card is more compact than the main composer");
    assert.deepEqual(geometry.actual.action.slice(0, 2), ["28px", "28px"]);
    const draftSize = () => page.evaluate(() => {
      const editor = document.querySelector(".sideask-panel-input");
      return { height: editor.clientHeight, content: editor.scrollHeight };
    });
    const initial = await draftSize();
    await draft.fill("draft\n".repeat(12));
    const expanded = await draftSize();
    assert.ok(expanded.height > initial.height && expanded.content > expanded.height);
    await draft.fill("");
    assert.equal((await draftSize()).height, initial.height);
    assert.equal(await page.locator(".sideask-panel-compose .send-btn:not(.stop) svg").count(), 1);
    await draft.fill("draft");
    const keyboard = await page.evaluate(() => {
      const editor = document.querySelector(".sideask-panel-input");
      const modified = (options) => {
        const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
        editor.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return { shift: modified({ shiftKey: true }), composing: modified({ isComposing: true }), mainInput: editor.matches(".composer-input") };
    });
    assert.deepEqual(keyboard, { shift: false, composing: false, mainInput: false });
    assert.equal(await page.evaluate(() => window.fixture.calls.filter(call => call.channel === window.fixture.IPC.invoke.agentPrompt).length), 0);
    await page.locator(".sideask-panel-input").fill("first question");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () => window.fixture.store.getState().sideAskPanelTarget?.childId === "child",
    );
    assert.equal(
      await page.evaluate(() => window.fixture.store.getState().activeSessionId),
      "parent",
    );
    await page.waitForFunction(() => window.fixture.calls.some(call => call.channel === window.fixture.IPC.invoke.agentPrompt));
    assert.equal(await page.evaluate(() => window.fixture.calls.find(call => call.channel === window.fixture.IPC.invoke.agentPrompt).args[0].content), "first question");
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
    assert.equal(await page.locator(".sideask-model-controls select").count(), 0);
    // The real picker keeps both footer actions reachable with a long model name.
    // WorkPanel deliberately collapses at narrow app-window widths; constrain its tab instead.
    await page.evaluate(() => {
      const panel = document.querySelector('.sideask-panel');
      panel.style.width = '320px';
      panel.style.maxWidth = '320px';
      panel.style.flex = '0 0 auto';
    });
    await page.evaluate(() => window.fixture.store.setState(state => ({ providerModels: { ...state.providerModels, provider: state.providerModels.provider.map(model => model.modelId === 'A' ? { ...model, displayName: 'A very long fixture model name '.repeat(12) } : model) } })));
    await page.waitForFunction(() => Boolean(document.querySelector('.composer-model-thinking-chip')?.textContent.includes('very long')));
    assert.equal(await page.evaluate(() => {
      const panel = document.querySelector('.sideask-panel').getBoundingClientRect();
      const input = document.querySelector('.sideask-panel-input').getBoundingClientRect();
      const footer = document.querySelector('.sideask-panel-compose .composer-toolbar').getBoundingClientRect();
      const controls = [...document.querySelectorAll('.sideask-panel-compose .send-btn.stop, .sideask-model-controls .composer-model-thinking-chip')];
      return input.bottom <= footer.top && controls.length === 2 && controls.every(node => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.left >= panel.left && rect.right <= Math.min(panel.right, window.innerWidth) + 1;
      });
    }), true);
    // Configuration is unavailable while the child is streaming.
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-model-controls .composer-model-thinking-chip").disabled), true);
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
    assert.equal(await page.locator(".sideask-panel-compose .send-btn.stop svg").count(), 1);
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
    // Configure the stopped child while the parent continues running.
    await page.waitForFunction(() => !document.querySelector(".sideask-model-controls .composer-model-thinking-chip").disabled);
    await page.locator(".sideask-model-controls .composer-model-thinking-chip").click();
    await page.locator('.composer-menu-entry[role="menuitem"]').waitFor();
    await page.locator('.composer-menu-entry[role="menuitem"]').click();
    await page.getByLabel("Search models").waitFor();
    await page.getByLabel("Search models").fill("B");
    await page.waitForFunction(() => Boolean(document.querySelector('[role="menuitemradio"]')));
    await page.locator('[role="menuitemradio"][title="B"]').click();
    await page.waitForFunction(() =>
      window.fixture.calls.some(
        (call) => call.channel === window.fixture.IPC.invoke.sessionConfigure && call.args[1].modelId === "B",
      ),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.find(
            (call) => call.channel === window.fixture.IPC.invoke.sessionConfigure && call.args[1].modelId === "B",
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

    await page.waitForFunction(() => !document.querySelector(".sideask-model-controls .composer-model-thinking-chip").disabled && !document.querySelector('[role="menu"]'));
    await page.locator(".sideask-model-controls .composer-model-thinking-chip").click();
    await page.waitForFunction(() => Boolean(document.querySelector('[role="slider"]')));
    await page.evaluate(() => {
      const slider = document.querySelector('[role="slider"]');
      slider.focus();
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    await page.waitForFunction(
      () =>
        window.fixture.calls.filter(
          (call) => call.channel === window.fixture.IPC.invoke.sessionConfigure,
        ).length === 2,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.fixture.calls
          .filter((call) => call.channel === window.fixture.IPC.invoke.sessionConfigure)
          .map((call) => call.args[0]),
      ),
      ["child", "child"],
    );
    assert.equal(await page.evaluate(() => window.fixture.store.getState().sessions.find(row => row.id === "child").thinkingLevel), "high");
    assert.equal(await page.evaluate(() => window.fixture.store.getState().sessions.find(row => row.id === "parent").thinkingLevel), "off");
    // Committing thinking closes the menu while configuration is pending.
    await page.waitForFunction(() => !document.querySelector(".sideask-model-controls .composer-model-thinking-chip").disabled);
    await page.locator(".sideask-model-controls .composer-model-thinking-chip").click();
    await page.waitForFunction(() => Boolean(document.querySelector('[role="slider"]')));
    await page.evaluate(() => {
      const slider = document.querySelector('[role="slider"]');
      slider.focus();
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
    await page.evaluate(() => { document.querySelector('.sideask-panel').removeAttribute('style'); });
    await page.waitForFunction(() => window.fixture.store.getState().sessions.find(row => row.id === "child").thinkingLevel === "high");
    await page.waitForFunction(() => document.activeElement === document.querySelector(".composer-model-thinking-chip"));
    await page.locator(".sideask-panel-input").fill("continuous followup");
    assert.equal(await page.evaluate(() => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      document.querySelector(".sideask-panel-input").dispatchEvent(event);
      return event.defaultPrevented;
    }), true);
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
    // SideAsk is a single real work-panel tab, not an independent third pane.
    assert.deepEqual(
      await page.evaluate(() => window.fixture.store.getState().workPanelTabs.filter(tab => tab.kind === "sideask")),
      [{ id: "sideask", kind: "sideask" }],
    );
    assert.equal(await page.locator(".work-panel .sideask-panel").count(), 1);
    assert.equal(await page.locator(".sideask-resize, .sideask-panel-toggle").count(), 0);
    assert.equal(await page.locator('[data-testid="workspace"] > .sideask-panel').count(), 0);
    assert.equal(await page.locator('[data-testid="workspace"] > *').count(), 2);
    await page.waitForFunction(() => {
      const parent = document.querySelector('[data-testid="parent"]').getBoundingClientRect();
      const panel = document.querySelector(".work-panel").getBoundingClientRect();
      return parent.width > 0 && panel.width > 0 && Math.abs(parent.right - panel.left) < 2;
    });
    const abortCount = await page.evaluate(
      () => window.fixture.calls.filter(call => call.channel === window.fixture.IPC.invoke.agentAbort).length,
    );
    await page.locator(".sideask-panel-input").fill("draft retained across tabs");
    await page.evaluate(() => { window.fixture.inputNode = document.querySelector(".sideask-panel-input"); });
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByTestId("work-panel-empty").waitFor();
    assert.equal(await page.locator(".sideask-panel").count(), 1);
    assert.equal(await page.evaluate(() => {
      const surface = document.getElementById("work-panel-surface-sideask");
      return surface.hidden && getComputedStyle(surface).display === "none";
    }), true);
    await page.getByRole("tab", { name: "Ask about the selected content", exact: true }).click();
    await page.waitForFunction(() => !document.getElementById("work-panel-surface-sideask").hidden);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-panel-input") === window.fixture.inputNode), true);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-panel-input").value), "draft retained across tabs");
    await page.getByText("streamed first answer", { exact: false }).waitFor();

    // The dock owns both keyboard and pointer resizing for SideAsk.
    const widthBefore = await page.evaluate(() => window.fixture.store.getState().workPanelWidth);
    await page.evaluate(() => document.querySelector(".work-panel-resize").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    await page.waitForFunction(() => Number(document.querySelector(".work-panel-resize").getAttribute("aria-valuenow")) === window.fixture.store.getState().workPanelWidth);
    assert.equal(await page.evaluate(() => window.fixture.store.getState().workPanelWidth), widthBefore + 16);
    const handle = await page.evaluate(() => {
      const rect = document.querySelector(".work-panel-resize").getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + 100 };
    });
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...handle });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...handle, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: handle.x - 40, y: handle.y, button: "left", buttons: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: handle.x - 40, y: handle.y, button: "left", clickCount: 1 });
    await page.waitForFunction(() => window.fixture.store.getState().workPanelWidth === 616);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-panel-input").value), "draft retained across tabs");

    // Explicit tab closure retains the child and its running state/history.
    await page.evaluate(() => window.fixture.event({ type: "status", status: { isRunning: true, currentTurnId: "child-turn" } }));
    await closeSideAsk();
    assert.equal(await page.locator(".sideask-panel").count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.store.getState().sessions.some(row => row.id === "child")), true);
    assert.equal(await page.evaluate(() => Boolean(window.fixture.store.getState().runningSessions.child)), true);
    await page.evaluate(() => window.fixture.reopen());
    await pane.waitFor();
    await page.getByRole("button", { name: "Side questions", exact: true }).click();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.sideask-history-dialog input'));
    await page.locator('.sideask-history-dialog input').fill('no matching side question fixture');
    await page.waitForFunction(() => !document.querySelector('.sideask-panel-entry'));
    assert.equal(await page.locator('.sideask-history-dialog .sideask-panel-empty').count(), 1);
    await page.locator('.sideask-history-dialog input').fill('first question');
    await page.locator(".sideask-panel-entry").click();
    await page.waitForFunction(() => !document.querySelector('.sideask-history-dialog'));
    await page.locator(".sideask-model-controls").waitFor();
    await page.getByText("streamed first answer", { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.fixture.store.getState().activeSessionId), "parent");
    assert.equal(await page.evaluate(() => window.fixture.calls.filter(call => call.channel === window.fixture.IPC.invoke.agentAbort).length), abortCount);

    // Session context switching uses the production helper, restoring the tab and child.
    await page.evaluate(() => window.fixture.switchParent("other"));
    await page.waitForFunction(() => !window.fixture.store.getState().workPanelTabs.some(tab => tab.id === "sideask"));
    assert.equal(await page.locator(".sideask-panel").count(), 0);
    await page.evaluate(() => window.fixture.switchParent("parent"));
    await pane.waitFor();
    await page.getByText("streamed first answer", { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.fixture.store.getState().activeWorkPanelTabId), "sideask");
    assert.equal(await page.evaluate(() => window.fixture.store.getState().sideAskPanelTarget.childId), "child");
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="parent"]') === window.fixture.parentNode && window.fixture.parentMounts === 1), true);
    t.diagnostic("real work-panel tabs, draft retention, shared resizing, close/reopen history and parent context restore verified");
    // A failed history read is recoverable without navigation or a new branch.
    await closeSideAsk();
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
    await closeSideAsk();
    await page.evaluate(() => {
      window.fixture.flags({ holdGet: true });
      window.fixture.store.getState().openSideAskPanel("old", { childId: "child" });
    });
    await page.waitForFunction(() => window.fixture.waitingForGet);
    await closeSideAsk();
    await page.evaluate(() => {
      window.fixture.flags({ holdGet: false });
      window.fixture.releaseGet();
    });
    await page.waitForFunction(() => !window.fixture.store.getState().workPanelTabs.some(tab => tab.id === "sideask"));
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
      window.fixture.switchParent("other");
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
