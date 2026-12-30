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

test("SideAsk source quote, hidden draft and narrow composer stay usable", {
  timeout: 120000,
}, async (t) => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "sideask-panel-tab-"));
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
import ${modulePath(join(root, "src/styles/chat-shell.css"))};
import ${modulePath(join(root, "src/styles/composer.css"))};
import ${modulePath(join(root, "src/styles/ui-kit.css"))};

import ${modulePath(join(root, "src/styles/composer-menus.css"))};
import ${modulePath(join(root, "src/styles/work-panel.css"))};
await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const calls = [];
const source = { id: 'parent', title: 'Parent', mode: 'agent', projectId: 'project', providerId: 'provider', modelId: 'A', thinkingLevel: 'off', permissionMode: 'ask', createdAt: '2026-01-01', updatedAt: '2026-01-01', messages: [
 { id: 'old-user', role: 'user', content: 'old task' }, { id: 'old', role: 'assistant', content: 'completed earlier answer ' + 'long-source-'.repeat(150), status: 'complete' },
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
   child = { ...source, id: 'child', title: 'Side question', messages: [], sideAskParent: args[0].sideAskParent };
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
 providerModels: { provider: ['A', 'B'].map(modelId => ({ modelId, name: modelId + "-very-long-unbroken-model-identifier".repeat(6), reasoning: true, capabilities: ['reasoning'] })) },
 runningSessions: { parent: true }, agentStatuses: { parent: { isRunning: true, turnId: 'parent-turn' } }, isRunning: true });
window.fixture = { store: useAppStore, calls, IPC,
 open: (id = 'old') => useAppStore.getState().openSideAskPanel(id, { selectedText: '' }),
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
    await page.locator(".sideask-panel-input").waitFor();
    assert.equal(
      await page.locator(".sideask-panel-toggle,.sideask-resize,.sideask-panel-close").count(),
      0,
    );
    assert.equal(await page.locator('.sideask-panel-source details, details.sideask-panel-source, .sideask-panel-source summary').count(), 0);
    assert.equal(await page.evaluate(() => {
      const quote = document.querySelector('.sideask-panel-source');
      return quote.title.includes('long-source') && quote.textContent.trim() === quote.title && quote.getAttribute('aria-label').includes(quote.title) && getComputedStyle(quote).whiteSpace === 'nowrap' && getComputedStyle(quote).textOverflow === 'ellipsis' && quote.scrollWidth > quote.clientWidth;
    }), true);
    await page.waitForFunction(() => document.activeElement === document.querySelector('.sideask-panel-input'));
    await page.locator(".sideask-panel-input").fill("keep this draft");
    await page.evaluate(() => {
      window.fixture.inputNode = document.querySelector(".sideask-panel-input");
    });
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.waitForFunction(() => document.getElementById("work-panel-surface-sideask").hidden);
    assert.equal(
      await page.evaluate(() => document.querySelector(".sideask-panel").getClientRects().length),
      0,
    );
    await page.locator("[role=tab][aria-controls=work-panel-surface-sideask]").click();
    await page.waitForFunction(() => !document.getElementById("work-panel-surface-sideask").hidden);
    assert.equal(
      await page.evaluate(
        () =>
          document.querySelector(".sideask-panel-input") === window.fixture.inputNode &&
          window.fixture.inputNode.value === "keep this draft",
      ),
      true,
    );
    async function assertResponsiveComposer(expectModel) {
      // Resize the real dock ancestor, not SideAsk itself: its clipping main/surface
      // must not conceal an oversized composer during a panel drag or flex shrink.
      for (const width of [600, 480, 360, 320]) {
        await page.evaluate((width) => {
          const dock = document.querySelector(".work-panel");
          dock.style.width = `${width}px`;
          dock.style.maxWidth = `${width}px`;
          dock.style.animation = "none";
          dock.style.flex = `0 0 ${width}px`;
        }, width);
        await page.waitForFunction((width) =>
          Math.abs(document.querySelector(".work-panel").getBoundingClientRect().width - width) < 1,
        width);
        const layout = await page.evaluate(() => {
          const composer = document.querySelector(".sideask-panel-compose");
          const input = composer.querySelector("textarea");
          const controls = [...composer.querySelectorAll("textarea, button")]
            .filter((node) => node.getClientRects().length);
          const failures = [];
          for (const control of controls) {
            const rect = control.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) failures.push(`${control.className}: empty`);
            // Check every ancestor, including overflow:hidden on work-panel-main.
            for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
              const bounds = ancestor.getBoundingClientRect();
              if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
                  rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
                failures.push(`${control.className} clipped by ${ancestor.className}`);
              }
              if (ancestor.scrollWidth > ancestor.clientWidth + 1) {
                failures.push(`${ancestor.className}: horizontal overflow ${ancestor.scrollWidth}/${ancestor.clientWidth}`);
              }
              if (ancestor.classList.contains("work-panel-main")) break;
            }
          }
          const inputRect = input.getBoundingClientRect();
          const stageRect = input.parentElement.getBoundingClientRect();
          return {
            failures,
            modelCount: composer.querySelectorAll(".sideask-model-controls button").length,
            inputFillsStage: Math.abs(inputRect.width - stageRect.width) < 1,
          };
        });
        assert.deepEqual(layout.failures, [], `SideAsk responsive layout at ${width}px: ${JSON.stringify(layout)}`);
        assert.equal(layout.inputFillsStage, true, `Textarea must fill its shrinking stage at ${width}px`);
        if (expectModel) assert.ok(layout.modelCount > 0, "Real child model controls must be visible");
      }
    }
    await assertResponsiveComposer(false);
    // No-prompt materialization uses the Host UI projection, not inherited rows.
    await page.evaluate(() => window.fixture.store.getState().configureSideAsk("parent", { providerId: "p", modelId: "m2" }));
    await page.waitForFunction(() => window.fixture.store.getState().sideAskPanelTarget?.childId === "child");
    assert.equal(await page.evaluate(() => document.querySelectorAll(".sideask-conversation [data-message-id]").length), 0);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-conversation").textContent.includes("old task")), false);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(
      () =>
        window.fixture.store.getState().sideAskPanelTarget?.childId === "child" &&
        window.fixture.store.getState().runningSessions.child,
    );
    await page.waitForFunction(() => document.querySelector(".sideask-panel-input").value === "");
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.filter((c) => c.channel === window.fixture.IPC.invoke.sessionFork)
            .length,
      ),
      1,
    );
    // Deliver the accepted message through the same external event boundary as Host.
    await page.evaluate(() => window.fixture.event({ type: "message_end", message: { id: "child-u", role: "user", content: "raw question" } }));
    await page.waitForFunction(() => document.querySelector(".sideask-conversation").textContent.includes("raw question"));
    await assertResponsiveComposer(true);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-conversation").textContent.includes("old task")), false);
    assert.equal(await page.evaluate(() => document.querySelector(".sideask-conversation").textContent.includes("raw question")), true);
    await page.getByRole("button", { name: "Stop generating" }).click();
    await page.waitForFunction(() =>
      window.fixture.calls.some((c) => c.channel === window.fixture.IPC.invoke.agentAbort),
    );
    assert.equal(
      await page.evaluate(
        () =>
          window.fixture.calls.filter((c) => c.channel === window.fixture.IPC.invoke.sessionFork)
            .length,
      ),
      1,
    );
    await page.evaluate(() => window.fixture.finish());
    await page.getByRole("button", { name: "Send", exact: true }).waitFor();
    await page.locator(".sideask-panel-input").fill("follow-up " + "unbroken".repeat(100));
    await assertResponsiveComposer(true);
    assert.equal(await page.getByTestId("parent").textContent(), "Parent stays mounted");
    assert.equal(await page.evaluate(() => document.querySelector(".main-pane").style.width), "");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
