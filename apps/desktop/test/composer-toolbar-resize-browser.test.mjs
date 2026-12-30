import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const worktreeManifest = JSON.parse(readFileSync(join(root, "resources/plugins/pi.worktree-display/manifest.json"), "utf8"));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));
const widths = [560, 640, 641, 760, 761, 980, 760, 640, 560, 450, 410, 402, 401, 400, 399, 320, 450, 560, 640, 760, 980];
const variants = ["send", "stop", "enhancing", "undo"];
const layouts = ["home", "docked"];

test("production composer toolbar follows its own width through resize, reopen and remount", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async t => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "composer-toolbar-resize-"));
  try {
    const entry = join(dir, "entry.jsx");
    const store = join(dir, "store.js");
    const api = join(dir, "api.js");
    const i18n = join(dir, "i18n.js");
    writeFileSync(store, `export const useAppStore = select => select(globalThis.fixtureState);
useAppStore.getState = () => globalThis.fixtureState;`);
    writeFileSync(api, `export const invoke = () => { throw Error("No live IPC allowed"); };
export const api = new Proxy({
  sessionWorkspaceEvidence(input) {
    globalThis.evidenceRequests.push(input);
    return Promise.resolve(structuredClone(globalThis.workspaceEvidence));
  },
}, { get(target, key) {
  if (key in target) return target[key];
  return () => { throw Error('No live API allowed: ' + String(key)); };
} });`);
    writeFileSync(i18n, "export const useTranslation = () => ({ t: globalThis.translate });");
    writeFileSync(entry, `
import React, { act, useState } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import ${modulePath(join(root, "src/styles/globals.css"))};
import { ComposerChangesSummary } from ${modulePath(join(root, "src/features/chat/composer/ComposerChangesSummary.tsx"))};
import { ComposerToolbar } from ${modulePath(join(root, "src/features/chat/composer/ComposerToolbar.tsx"))};
import { zhCN } from ${modulePath(join(root, "../../packages/i18n/src/locales/zh-CN/index.ts"))};
const widths = ${JSON.stringify(widths)};
const variants = ${JSON.stringify(variants)};
const layouts = ${JSON.stringify(layouts)};
` + String.raw`
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.piDesktop = { platform: 'win32' };
globalThis.translate = (key, args = {}) => {
  const value = key.split('.').reduce((node, part) => node?.[part], zhCN);
  return String(typeof value === 'string' ? value : args.defaultValue ?? key)
    .replace(/{{(\w+)}}/g, (_, name) => String(args[name] ?? ''));
};
const workspacePath = 'D:/fixture/asterdesk';
const worktreePath = 'D:/fixture/asterdesk-worktrees/subagent-file-changes';
const otherPath = 'D:/fixture/asterdesk-worktrees/another-long-running-worktree';
globalThis.evidenceRequests = [];
globalThis.workspaceEvidence = {
  startupKind: 'project', startupPath: workspacePath, startupWorktreePath: workspacePath,
  startupBranch: 'main', startupHead: '39b4e4c7c761f5024cdab1686931f4a88d3bb46d',
  worktrees: [
    { path: worktreePath, repoRoot: workspacePath, branch: 'fix/subagent-file-changes',
      head: '39b4e4c7c761f5024cdab1686931f4a88d3bb46d', present: true,
      upstream: 'origin/fix/subagent-file-changes', ahead: 2, behind: 0, files: 1, additions: 38, deletions: 7 },
    { path: otherPath, repoRoot: workspacePath, branch: 'fix/another-long-running-worktree',
      present: true, files: 1, additions: 12, deletions: 3 },
  ],
};
const manifest = ${JSON.stringify(worktreeManifest)};
const plugin = { id: manifest.id, enabled: manifest.enabledByDefault, bundled: true, source: 'builtin', permissions: [] };
globalThis.fixtureState = {
  plugins: [plugin], workspace: { path: workspacePath },
  activeSessionId: 'toolbar-resize', selectingSessionId: null, providers: [], sessions: [],
  sessionHistory: { 'toolbar-resize': { messageStart: 0, hasMoreBefore: false } },
  agentStatuses: {}, runningSessions: {}, sessionCompactions: {}, settings: { contextUsageDisplay: 'used' },
};
const messages = [otherPath, worktreePath].map((path, index) => ({
  id: 'write-' + index, role: 'tool', toolName: 'Write', toolStatus: 'success',
  toolResult: { details: { root: 'external', path: path + '/src/changed.ts',
    changeStats: { version: 1, complete: true, additions: index ? 38 : 12, deletions: index ? 7 : 3 } } },
}));
const longLabelProfile = { modelLabel: 'Claude Opus Long Model Name With Extended Context', thinkingLabel: '深度思考' };
const shortLabelProfile = { modelLabel: 'GPT-6.1 Sol', thinkingLabel: '快速' };
// A real provider-prefixed id: the narrow tiers used to clip it mid-version.
const realIdLabelProfile = { modelLabel: 'cn:deepseek-v4.1-flash', thinkingLabel: '高' };
const usage = { inputTokens: 42000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
const noop = () => {};
const asyncNoop = async () => {};
let app;
function Fixture({ variant, width, layout, labelProfile = longLabelProfile }) {
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  return <main className="main-pane" style={{ width: 1300, minWidth: 1300, maxWidth: 1300,
    flex: '0 0 1300px', height: 700, position: 'relative' }}>
    <div className={'composer-dock composer-dock-' + layout} style={{ marginTop: layout === 'home' ? 240 : 0 }}>
      <div className="composer-stack" style={{ width, '--chat-width-transition': 'none' }}>
        <div className="composer-shell">
          <ComposerToolbar t={translate} mode="agent" planningLive={false}
            providerId="fixture" modelId="long-model" thinkingLevel="high" thinkingLabel={labelProfile.thinkingLabel}
            composerPermissionMode="auto" permissionOpen={permissionOpen} setPermissionOpen={setPermissionOpen}
            controlsBlocked={false} pasting={false} pickAndAttach={asyncNoop}
            configureActiveSession={asyncNoop} showToast={noop} modelReady sendBlocked={false}
            modelLabel={labelProfile.modelLabel} value="A draft" enhancementDraft="A draft"
            modelMenu={{ open: modelOpen, setOpen: setModelOpen, view: 'root', query: '',
              setQuery: noop, setModelHighlight: noop, showView: noop, thinkingMenuLevels: ['off', 'high'],
              modelGroups: [], flatModels: [], commitThinkingLevel: asyncNoop, onMenuKeyDown: noop }}
            contextUsage={{ usage, turnUsage: usage, contextWindow: 200000, contextTokens: 42000, tools: [] }}
            enhancingPrompt={variant === 'enhancing'} enhancementUndoText={variant === 'undo' ? 'Original draft' : null}
            enhancePrompt={asyncNoop} undoPromptEnhancement={noop} clearEnhancementError={noop}
            runActive={variant === 'stop'} hasDraftContent={variant !== 'stop'} abort={asyncNoop} submit={asyncNoop}
            sessionMessages={messages} workspacePath={workspacePath} />
        </div>
      </div>
    </div>
  </main>;
}
const snapshots = [];
const modelIdChecks = [];
const fatal = message => { throw Error(message); };
const query = selector => document.querySelector(selector) ?? fatal('Missing production element: ' + selector);
const rect = element => {
  const { x, y, left, right, top, bottom, width, height } = element.getBoundingClientRect();
  return { x, y, left, right, top, bottom, width, height };
};
const visible = element => !!element && element.checkVisibility({ checkVisibilityCSS: true }) &&
  element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
const close = (a, b) => Math.abs(a - b) <= 1;
function inspect(variant, width, phase, layout, labelProfile = longLabelProfile) {
  // A layout read flushes container queries after every width mutation. Only
  // the fixture's width animation is disabled; no toolbar CSS is overridden.
  const stack = rect(query('.composer-stack'));
  const toolbar = query('.composer-toolbar');
  const rail = rect(toolbar);
  const failures = [];
  const check = (ok, message) => { if (!ok) failures.push(message); };
  const permission = query('.composer-permission .mode-chip');
  const worktree = query('.composer-worktree-chip');
  const model = query('.composer-model-thinking-chip');
  const percent = query('.context-inspector-ring-value');
  const controls = [
    ['attach', query('.composer-plus button')], ['permission', permission],
    ...(width > 640 ? [['worktree', worktree]] : []),
    ['context', query('.context-inspector-trigger')], ['model', model],
    ['enhance', query('.composer-enhance-btn')],
    ...(variant === 'undo' ? [['undo', query('.composer-enhance-undo')]] : []),
    [variant === 'stop' ? 'stop' : 'send', query(variant === 'stop' ? '.stop-btn' : '.send-btn')],
  ];
  const boxes = controls.map(([name, element]) => ({ name, ...rect(element) }));
  check(close(rect(query('.main-pane')).width, 1300), 'main-pane must remain 1300px');
  check(close(stack.width, width), 'composer-stack must have the requested independent width');
  check(getComputedStyle(query('.main-pane')).containerName.split(' ').includes('main-pane'), 'production main-pane container is active');
  check(getComputedStyle(query('.composer-stack')).containerName.split(' ').includes('composer-stack'), 'production composer-stack container is active');
  for (const selector of ['.composer-toolbar', '.composer-left', '.composer-right']) {
    check(getComputedStyle(query(selector)).flexWrap === 'nowrap', selector + ' must always be nowrap');
  }
  check(rail.left >= stack.left - 1 && rail.right <= stack.right + 1, 'toolbar must fit composer-stack');
  const leftGroup = rect(query('.composer-left'));
  const rightGroup = rect(query('.composer-right'));
  if (width <= 640) {
    check(getComputedStyle(query('.composer-left')).display !== 'contents' &&
      getComputedStyle(query('.composer-right')).display !== 'contents', 'compact controls remain grouped instead of sharing toolbar space-between');
    if (width >= 400) check(rightGroup.left - leftGroup.right > 8, 'compact toolbar preserves a clear gap between left and right control groups');
  }
  const padding = getComputedStyle(toolbar);
  for (const [index, [name, element]] of controls.entries()) {
    const box = boxes[index];
    check(visible(element), name + ' stays visible');
    check(close(box.top + box.height / 2, boxes[0].top + boxes[0].height / 2), name + ' stays on the same row');
    check(box.left >= rail.left + parseFloat(padding.paddingLeft) - 1 &&
      box.right <= rail.right - parseFloat(padding.paddingRight) + 1, name + ' fits inside toolbar padding');
    check(element.scrollWidth <= element.clientWidth + 1, name + ' content must not overflow its button');
    if (index) check(box.left >= boxes[index - 1].right - 1, boxes[index - 1].name + ' must not overlap ' + name);
  }
  // Absolute-positioned worktree/menu popovers intentionally escape the rail.
  // Check the buttons themselves, not their ancestors' popover scrollWidth.
  const iconOnly = width <= 640;
  check(visible(query('.composer-permission .mode-chip > span')) === !iconOnly,
    'permission label' + (iconOnly ? ' must collapse at <=640px' : ' must restore above 640px'));
  if (iconOnly) {
    check(close(rect(permission).width, 28) && close(rect(permission).height, 28), 'collapsed permission target must be 28px');
    check(!visible(query('.composer-worktree')), 'worktree trigger leaves the rail at <=640px');
  } else {
    // The worktree caret was removed with the model chevron: one chip is one
    // click target, and a trailing caret implies an expander the chip does not
    // have. Only the labels that still exist are checked here.
    for (const selector of ['.composer-worktree-name', '.composer-worktree-more']) {
      check(visible(query(selector)), selector + ' must restore above 640px');
    }
    check(visible(worktree.querySelector('svg')), 'worktree glyph stays visible above 640px');
  }
  check(visible(permission.querySelector('svg')), 'permission glyph stays visible');
  // The undo affordance no longer needs its own tier: the worktree trigger
  // leaves the rail at the same compact width.
  const reasoningTier = width > 400;
  const reasoning = query('.composer-model-thinking-level');
  check(visible(reasoning) === reasoningTier, 'reasoning label follows the 400px composer-stack tier');
  // The model chevron was removed outright: the trigger is a plain chip with no
  // trailing caret, so only the dot and the level still have a tier.
  const reasoningDot = query('.composer-model-thinking-dot');
  check(visible(reasoningDot) === reasoningTier, 'reasoning separator follows the 400px composer-stack tier');
  if (labelProfile === shortLabelProfile && reasoningTier) {
    check(reasoning.textContent === labelProfile.thinkingLabel && reasoning.scrollWidth <= reasoning.clientWidth + 1,
      'short GPT reasoning label stays fully visible at the normal composer floor');
  }
  const modelName = query('.composer-model-thinking-model');
  check(modelName.textContent === labelProfile.modelLabel && visible(modelName) && rect(modelName).width >= 24, 'model name must retain readable space at every width');
  check(model.getAttribute('aria-label').includes(labelProfile.modelLabel), 'full model name remains accessible');
  check(query('.composer-worktree-name').textContent === 'subagent-file-changes', 'real worktree evidence renders its long name');
  check(query('.composer-worktree-more').textContent === '+1', 'real evidence includes the other-worktree count');
  check(visible(percent) && percent.textContent.trim() === '21%', 'context percentage must remain visible');
  const percentText = document.createRange(); percentText.selectNodeContents(percent);
  const textBox = percentText.getBoundingClientRect(), contextBox = rect(query('.context-inspector-trigger'));
  check(textBox.left >= contextBox.left - 1 && textBox.right <= contextBox.right + 1, 'entire context percentage fits its trigger');
  check(!document.querySelector(variant === 'stop' ? '.send-btn' : '.stop-btn'), 'send/stop rendering matches the run state');
  check(query('.composer-enhance-btn').getAttribute('aria-busy') === String(variant === 'enhancing'), 'enhancement busy state matches the variant');
  if (variant === 'enhancing') check(visible(query('.composer-enhance-btn .tool-spinner')), 'loading spinner remains visible');
  snapshots.push({ variant, width, phase, layout, failures, boxes });
}
async function render(variant, width, layout, labelProfile = longLabelProfile) {
  await act(async () => app.render(<Fixture variant={variant} width={width} layout={layout} labelProfile={labelProfile} />));
  if (!document.querySelector('.composer-worktree-chip')) fatal('Asynchronous workspace evidence did not render');
}
async function remount(variant, width, layout, labelProfile = longLabelProfile) {
  if (app) await act(async () => app.unmount());
  app = createRoot(document.getElementById('root'));
  await render(variant, width, layout, labelProfile);
}
(async () => {
  for (const layout of layouts) {
    for (const variant of variants) {
      await remount(variant, widths[0], layout);
      for (const width of widths) {
        await render(variant, width, layout);
        inspect(variant, width, 'resize', layout);
      }
      for (const width of [560, 760]) {
        await render(variant, width, layout);
        const before = evidenceRequests.length;
        for (const open of [true, false, true]) {
          await act(async () => query('.composer-worktree-chip').click());
          if (query('.composer-worktree-chip').getAttribute('aria-expanded') !== String(open)) fatal('Worktree popover did not toggle');
        }
        if (evidenceRequests.length <= before) fatal('Reopening must revalidate production worktree evidence');
        inspect(variant, width, 'reopen', layout);
        await act(async () => query('.composer-worktree-chip').click());
      }
      for (const width of [320, 980]) {
        await remount(variant, width, layout);
        inspect(variant, width, 'remount', layout);
      }
    }
  }
  for (const layout of layouts) {
    const floorWidth = layout === 'home' ? 402 : 410;
    await remount('send', floorWidth, layout, shortLabelProfile);
    inspect('send', floorWidth, 'minimum-pane-floor', layout, shortLabelProfile);
    await render('send', 390, layout, shortLabelProfile);
    inspect('send', 390, 'narrow-collapse', layout, shortLabelProfile);
  }
  for (const layout of layouts) {
    for (const width of [402, 410, 450, 560, 640, 760]) {
      await remount('send', width, layout, realIdLabelProfile);
      const modelName = query('.composer-model-thinking-model');
      modelIdChecks.push({ width, layout, text: modelName.textContent,
        client: modelName.clientWidth, scroll: modelName.scrollWidth });
    }
  }
  if (!evidenceRequests.length || evidenceRequests.some(input => input.startupPath !== workspacePath ||
    input.touched.length !== 2 || !input.touched.some(file => file.path === worktreePath + '/src/changed.ts' && file.additions === 38))) {
    fatal('Expected realistic successful-write requests at the isolated external API boundary');
  }
  Object.assign(fixtureState, { messages, isRunning: true });
  async function toggle(plugins) {
    fixtureState.plugins = plugins;
    await act(async () => app.render(<><ComposerChangesSummary compact />
      <Fixture variant="stop" width={980} layout="docked" /></>));
    const heading = query('.composer-changes-heading').textContent;
    if (!heading.includes('2 个文件已更改') || !heading.includes('+50') || !heading.includes('−10') ||
        document.querySelectorAll('.composer-changes-files li').length !== 2) fatal('Changed file summary lost: ' + heading);
  }
  await toggle([plugin]);
  await act(async () => query('.composer-worktree-chip').click());
  const beforeDisable = evidenceRequests.length;
  for (const inactive of [[{ ...plugin, enabled: false }], [], [{ ...plugin, source: 'local' }],
    [{ ...plugin, scope: { mode: 'projects', projects: ['D:/elsewhere'] } }]]) {
    await toggle(inactive);
    if (document.querySelector('.composer-worktree') || evidenceRequests.length !== beforeDisable)
      fatal('Inactive plugin retained the chip or queried Git');
  }
  await toggle([plugin]);
  if (query('.composer-worktree-chip').getAttribute('aria-expanded') !== 'false' ||
      evidenceRequests.length <= beforeDisable) fatal('Re-enabling did not refresh the chip');
  await act(async () => app.unmount());
  document.getElementById('results').textContent = JSON.stringify({ snapshots, modelIdChecks, requests: evidenceRequests.length });
})().catch(error => {
  document.getElementById('results').textContent = JSON.stringify({ error: String(error), snapshots });
});
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [tailwindcss(), { name: "isolated-toolbar-host", enforce: "pre", resolveId(source) {
        if (source.endsWith("/stores/app-store")) return store;
        if (source.endsWith("/lib/api")) return api;
        if (source === "react-i18next") return i18n;
      } }],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "ToolbarResize", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    // Build the real stylesheet entry with the production Tailwind plugin so
    // resets, shared imports and the entire globals.css cascade are preserved.
    const styles = output.find(item => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof styles, "string", "production stylesheet bundle must be present");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<style>${styles}</style></head><body><div id="root"></div><pre id="results"></pre>
<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--window-size=1400,900", `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=15000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    t.diagnostic(`${result.snapshots.length} layout checkpoints; ${result.requests} isolated workspace-evidence requests`);
    await t.test("provider-prefixed model ids keep their version suffix", () => {
      assert.ok(result.modelIdChecks.length, "the real-id pass must execute");
      // 402/410 are the real composer floors; the id must survive them whole.
      const clipped = result.modelIdChecks.filter(item => item.scroll > item.client + 1);
      assert.deepEqual(clipped, [], `real model ids must not ellipsize above the supported floor: ${JSON.stringify(result.modelIdChecks)}`);
      assert.ok(result.modelIdChecks.some(item => item.width === 450), "the narrow tier must be covered");
    });
    for (const layout of layouts) {
      for (const variant of variants) {
        await t.test(`${layout}/${variant}`, () => {
          const snapshots = result.snapshots.filter(snapshot => snapshot.variant === variant && snapshot.layout === layout);
          assert.equal(snapshots.length, widths.length + 4 + (variant === 'send' ? 2 : 0), "every resize/reopen/remount checkpoint must execute");
          const failures = snapshots.filter(snapshot => snapshot.failures.length);
          const summary = [...new Set(failures.flatMap(snapshot => snapshot.failures))].map(message => ({
            message,
            checkpoints: failures.filter(snapshot => snapshot.failures.includes(message))
              .map(({ width, phase }) => `${phase}:${width}`),
          }));
          assert.equal(failures.length, 0, JSON.stringify(summary, null, 2));
        });
      }
    }
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
