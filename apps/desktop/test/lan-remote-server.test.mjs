import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Script } from "node:vm";
import { WebSocket } from "ws";
import { mobileClientHtml } from "@asterdesk/remote-web";
import { assertMobileTranscriptRendering, mobileSection } from "./helpers/mobile-transcript-rendering.mjs";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { DEFAULT_LAN_REMOTE_PORT, reconfigureLanRemoteServer, startLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
const { IPC, RACP_WS_SUBPROTOCOL } = await import("@asterdesk/shared");

test("LAN saved port never silently changes, default port is stable, and reconfigure restores on conflict", { timeout: 15_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-port-test-"));
  const oldHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const oldPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  const blocker = createServer();
  const secondBlocker = createServer();
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => ({ call: async () => ({}) }), isSessionBusy: () => false, log: () => {}, invoke: async () => ({}) });
  let app;
  const connectionFile = join(dataDir, "lan-remote", "connection.json");
  try {
    process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
    delete process.env.ASTERDESK_LAN_REMOTE_PORT;
    await mkdir(join(dataDir, "lan-remote"), { recursive: true });
    await new Promise((resolve, reject) => { blocker.once("error", reject); blocker.listen(0, "127.0.0.1", resolve); });
    const occupiedPort = blocker.address().port;
    await writeFile(connectionFile, JSON.stringify({ port: occupiedPort }));
    await assert.rejects(startLanRemoteServer({ dataDir, bridge, log: () => {} }), { code: "EADDRINUSE" });
    assert.equal(JSON.parse(await readFile(connectionFile, "utf8")).port, occupiedPort, "failed bind must not overwrite the saved address");
    await new Promise(resolve => blocker.close(resolve));
    app = await startLanRemoteServer({ dataDir, bridge, log: () => {} });
    assert.equal(app.address.port, occupiedPort, "legacy connection.json is reused without new pairing");
    assert.match(app.url, new RegExp(`^http://.+:${occupiedPort}/$`));
    // Reconfigure onto a busy port must report an error and keep the previous port alive.
    await new Promise((resolve, reject) => { secondBlocker.once("error", reject); secondBlocker.listen(0, "127.0.0.1", resolve); });
    const busyTarget = secondBlocker.address().port;
    const failedMove = await reconfigureLanRemoteServer({ dataDir, bridge, log: () => {}, port: busyTarget, current: app });
    assert.ok(failedMove.error, "reconfiguring to a busy port must report an error");
    assert.equal(failedMove.server?.address.port, occupiedPort, "failed port change must restore the previous listener");
    app = failedMove.server;
    await new Promise(resolve => secondBlocker.close(resolve));
    const moved = await reconfigureLanRemoteServer({ dataDir, bridge, log: () => {}, port: busyTarget, current: app });
    assert.equal(moved.error, null);
    assert.equal(moved.server?.address.port, busyTarget, "reconfiguring to a free port must bind and persist it");
    assert.equal(JSON.parse(await readFile(connectionFile, "utf8")).port, busyTarget);
    app = moved.server;
    await app.stop(); app = null;
    await writeFile(connectionFile, JSON.stringify({ port: "invalid" }));
    await assert.rejects(startLanRemoteServer({ dataDir, bridge, log: () => {} }), /Saved LAN port/);
    process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
    app = await startLanRemoteServer({ dataDir, bridge, log: () => {} });
    assert.ok(app.address.port > 0, "explicit ephemeral port remains available for isolated instances");
    assert.equal(DEFAULT_LAN_REMOTE_PORT, 18765);
  } finally {
    if (app) await app.stop();
    if (blocker.listening) await new Promise(resolve => blocker.close(resolve));
    if (secondBlocker.listening) await new Promise(resolve => secondBlocker.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
    if (oldHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = oldPort;
  }
});
test("shipped mobile transcript renders shared React output", { timeout: 60_000 }, async () => {
  const page = mobileClientHtml({ appVersion: "test", subprotocol: RACP_WS_SUBPROTOCOL });
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "mobile page should contain its client script");
  await assertMobileTranscriptRendering(script);
});

test("LAN preview pairs over HTTP and initializes RACP-WS with the cookie", { timeout: 60_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-test-"));
  const session = {
    id: "s1",
    title: "LAN session",
    projectPath: "C:\\work\\asterdesk",
    mode: "agent",
    permissionMode: "ask",
    providerId: "openai",
    modelId: "gpt-test",
    thinkingLevel: "medium",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    messages: [
      { id: "u1", role: "user", content: "历史问题", createdAt: new Date(0).toISOString(), status: "complete" },
      { id: "a1", role: "assistant", content: "历史回答", createdAt: new Date(1).toISOString(), status: "complete" },
    ],
  };
  const sessions = [session];
  const projects = [{ id: 1, path: "C:\\work\\asterdesk", name: "AsterDesk" }];
  const prompts = [];
  const host = {
    async call(method, params = {}) {
      if (method === "providers.list") return { providers: [{ id: "openai", name: "OpenAI", oauthAccountLabel: "潘大王", enabled: true, authKind: "none", defaultModelId: "gpt-test", supportsReasoning: true, supportsVision: true, supportedThinkingLevels: ["off", "medium", "high"], models: [{ id: "gpt-test", alias: "GPT Test", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off", "medium", "high"], defaultThinkingLevel: "medium", supportsImages: true }] }] };
      if (method === "settings.get") return { defaultProviderId: "openai", defaultModelId: "gpt-test" };
      if (method === "session.list") return { sessions };
      if (method === "projects.list") return { projects };
      if (method === "session.getContext") { assert.equal(params.usageOnly, true); return {contextTokens: null}; }
      if (method === "session.get") {
        const current = sessions.find((item) => item.id === params.id);
        if (!current) return {session: null};
        if (params.summaryOnly) return {session: {...current, messages: []}};
        const position = params.messageAround ? current.messages.findIndex(message => message.id === params.messageAround) : -1;
        if (params.messageAround && position < 0) return {session: null};
        const end = position >= 0 ? position + 1 : params.messageBefore ?? current.messages.length;
        const start = Math.max(0, end - (params.messageLimit ?? current.messages.length));
        return {session: {...current, messages: current.messages.slice(start, end), messageCount: current.messages.length, messageStart: start, messageEnd: end, hasMoreBefore: start > 0, hasMoreAfter: end < current.messages.length}};
      }
      if (method === "session.create") {
        const created = {
          id: `created-${sessions.length}`,
          title: params.title ?? "",
          projectPath: params.projectPath,
          mode: params.mode ?? "agent",
          permissionMode: "ask",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messages: [],
        };
        sessions.push(created);
        return { session: created };
      }
      if (method === "session.configure") {
        const current = sessions.find((item) => item.id === params.id);
        if (current) Object.assign(current, params);
        return { session: current };
      }
      if (method === "session.delete") {
        const index = sessions.findIndex((item) => item.id === params.id);
        if (index >= 0) sessions.splice(index, 1);
        return { ok: true };
      }
      if (method.startsWith("session.queue")) return { entries: [] };
      if (method === "permissions.pending") return { requests: [] };
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    assistantController: {
      isAssistantSession: async id => id === "s1",
      snapshot: async () => ({ primarySessionId: "s1", tasks: [], pending: [], proposals: [], reminders: [], reports: [] }),
      open: async () => ({ sessionId: "s1" }),
    },
    isSessionBusy: () => false,
    log: () => undefined,
    invoke: async (channel, args) => {
      if (channel === IPC.invoke.promptEnhance) {
        return { enhancedDraft: `增强：${args[0]?.draft ?? ""}` };
      }
      if (channel === IPC.invoke.agentPrompt) {
        prompts.push(args[0]);
        return { accepted: true, turnId: "rt_1" };
      }
      if (channel === IPC.invoke.projectRemove) {
        const path = args[0]?.path;
        const projectIndex = projects.findIndex((item) => item.path === path);
        if (projectIndex < 0) return { removed: false, sessionsRemoved: 0 };
        projects.splice(projectIndex, 1);
        const before = sessions.length;
        for (let index = sessions.length - 1; index >= 0; index -= 1) {
          if (sessions[index].projectPath === path) sessions.splice(index, 1);
        }
        return { removed: true, sessionsRemoved: before - sessions.length };
      }
      return {};
    },
  });
  const oldHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const oldPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
  delete process.env.ASTERDESK_LAN_REMOTE_PORT;
  let app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
  const initialPort = app.address.port;
  try {
    const probeDeviceSession = async (headers = {}, status = 401, expected = { code: "DEVICE_AUTH_REQUIRED" }) => {
      const response = await fetch(`http://127.0.0.1:${app.address.port}/v1/device-session`, { headers });
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("connection"), "close", "auth probe must close keep-alive socket before WebSocket attempts");
      assert.equal(response.headers.get("set-cookie"), null, "probing must not issue or renew credentials");
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
      assert.deepEqual(await response.json(), expected, "the probe must not disclose tokens or device identity");
    };
    await probeDeviceSession();
    await probeDeviceSession({ Cookie: "asterdesk_device=forged" });
    await probeDeviceSession({ Cookie: "asterdesk_device=%E0%A4%A" });
    const health = await fetch(`http://127.0.0.1:${app.address.port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const pageResponse = await fetch(`http://127.0.0.1:${app.address.port}/`);
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.text();
    assert.match(page, /rel="icon" href="\/favicon\.ico"/, "mobile page should declare its favicon");
    assert.match(page, /<img class="brand-mark" src="\/favicon\.ico"/, "mobile header should reuse the AsterDesk brand mark");
    assert.doesNotMatch(page, /class="brand-mark">✦/, "mobile header should not render the placeholder sparkle icon");
    assert.match(page, /class="status disconnected" id="status"[^>]*>已断开<\/span>/, "mobile header should expose its disconnected state");
    assert.match(page, /\.status\.connected:before\{background:var\(--status-connected\)\}/, "connected state should use its own status-dot color");
    assert.match(page, /\.status\.connecting:before\{background:var\(--status-connecting\)/, "connecting state should use its own status-dot color");
    assert.match(page, /\.status\.disconnected:before\{background:var\(--status-disconnected\)\}/, "disconnected state should use its own status-dot color");
    assert.doesNotMatch(page, /main\.with-composer \.app-header\{display:none\}/, "connection state should remain visible after opening a conversation");
    assert.match(page, /\.conversation-head\{position:sticky;top:50px;/, "conversation controls should sit below the persistent connection header");
    assert.match(page, /\.app-header\{[^}]*background:var\(--page\)\}/, "mobile brand header should be opaque while messages scroll underneath");
    assert.match(page, /\.conversation-head\{[^}]*background:var\(--page\)\}/, "mobile conversation header should be opaque while messages scroll underneath");
    assert.doesNotMatch(page, /\.app-header\{[^}]*backdrop-filter/, "mobile brand header should not blur message content");
    assert.doesNotMatch(page, /\.conversation-head\{[^}]*backdrop-filter/, "mobile conversation header should not blur message content");
    const faviconResponse = await fetch(`http://127.0.0.1:${app.address.port}/favicon.ico`);
    assert.equal(faviconResponse.status, 200);
    assert.match(faviconResponse.headers.get("content-type") ?? "", /^image\/svg\+xml/);
    const favicon = await faviconResponse.text();
    assert.match(favicon, /<svg/);
    assert.match(favicon, /<circle[^>]+r="4\.4"/, "mobile favicon should use the AsterDesk orbit logo");
    const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, "mobile page should contain its client script");
    assert.doesNotThrow(() => new Script(script), "mobile client script should parse in a browser");
    assert.match(script, /function setStatus\(value,kind='disconnected'\)/, "unclassified connection failures should render as disconnected");
    const uuidHelperStart = script.indexOf("function mobileUuid()");
    const uuidHelperEnd = script.indexOf("\nfunction text(value)", uuidHelperStart);
    assert.ok(uuidHelperStart >= 0 && uuidHelperEnd > uuidHelperStart, "mobile client should generate durable UUID message ids");
    const mobileMessageId = new Script(`${script.slice(uuidHelperStart, uuidHelperEnd)};mobileUuid()`).runInNewContext({ Math, Uint8Array });
    assert.match(mobileMessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.match(script, /id:mobileUuid\(\)/, "mobile optimistic and durable user rows should share one UUID");
    assert.match(script, /function formatMessageTimestamp\(value,now=Date\.now\(\)\)/, "mobile messages should format their recorded time like desktop messages");
    const timestampHelperStart = script.indexOf("function formatMessageTimestamp(value");
    const timestampHelperEnd = script.indexOf("\nfunction messageModelLabel", timestampHelperStart);
    const formattedTime = new Script(
      `${mobileSection(script, "const mobileTimestampFormats=", "const CLIENT_VERSION=")}${script.slice(timestampHelperStart, timestampHelperEnd)};formatMessageTimestamp('2026-09-30T10:30:00',new Date('2026-09-30T12:00:00').getTime()).short`,
    ).runInNewContext({ Date, Intl, Number, Math });
    assert.equal(formattedTime, "今天 10:30", "same-day mobile message times should stay compact");
    const modelNameStart = script.indexOf("function formatModelDisplayName(value)");
    const modelNameEnd = script.indexOf("\nfunction messageModelLabel", modelNameStart);
    const formattedModels = new Script(
      `function text(value){return value===undefined||value===null?'':String(value)};${script.slice(modelNameStart, modelNameEnd)};[formatModelDisplayName('gpt-5.6-sol'),formatModelDisplayName('gpt-6-astra'),formatModelDisplayName('DeepSeek-V4-Flash')]`,
    ).runInNewContext();
    assert.deepEqual([...formattedModels], ["GPT-5.6 Sol", "GPT-6 Astra", "DeepSeek-V4-Flash"], "mobile model labels should match desktop capitalization without changing other brands");
    assert.match(script, /modelLabel'\)\.textContent=chosen\?formatModelDisplayName/, "the compact composer model label should use the formatted name");
    assert.match(script, /menuOption\(formatModelDisplayName\(model\.label\|\|model\.modelId\)/, "the mobile model menu should use the same display name");
    assert.match(page, /\.message-meta-time\{[^}]*font-variant-numeric:tabular-nums/, "message times should use the quiet desktop metadata treatment");
    assert.match(script, /function scrollRoot\(\)\{return \$\('\.conversation-scroll'\)\}/, "mobile transcript should scroll its dedicated conversation viewport");
    const selectionStart = script.indexOf("async function selectSession(");
    const loadStart = script.indexOf("async function loadSelectedSession(", selectionStart);
    const loadEnd = script.indexOf("function projectLabelFor(", loadStart);
    assert.ok(selectionStart >= 0 && loadStart > selectionStart && loadEnd > loadStart, "mobile selection and loading functions should be present");
    assert.match(script.slice(selectionStart, loadStart), /setDrawer\(false\)/, "opening a mobile session should show loading before awaiting the host");
    const loadSession = script.slice(loadStart, loadEnd);
    assert.match(loadSession, /syncComposerInset\(\);scrollToLatest\(\)/, "a loaded mobile session should start at its latest message");
    assert.doesNotMatch(loadSession, /setDrawer\(false\)/, "finishing a load should preserve the page the user is now reading");
    assert.doesNotMatch(script, /chat\.scrollTop=chat\.scrollHeight/, "mobile transcript should not scroll a non-scrollable message element");
    assert.match(
      script,
      /turnState\.endedAt=turnState\.visibleEndedAt\|\|endedAt/,
      "mobile timing should exclude host cleanup after the final visible item",
    );
    const timingHelperStart = script.indexOf("function envelopeTime(envelope)");
    const timingHelperEnd = script.indexOf("\nfunction applyMessageEvent", timingHelperStart);
    assert.ok(timingHelperStart >= 0 && timingHelperEnd > timingHelperStart, "mobile page should track visible turn timing boundaries");
    const visibleEnd = new Script(
      `let turnState={active:true,startedAt:1000,endedAt:0,visibleEndedAt:0,status:''};${script.slice(timingHelperStart, timingHelperEnd)};trackVisibleTurnBoundary({type:'message_end',message:{role:'assistant'}},{occurredAt:'1970-01-01T00:00:03.000Z'});turnState.visibleEndedAt`,
    ).runInNewContext({ Date, Number });
    assert.equal(visibleEnd, 3000, "assistant completion should freeze the user-visible elapsed time");
    assert.match(script, /function normalizeItem\(item\)/, "mobile client should normalize snapshot items");
    assert.match(script, /snapshot\.activeItems\|\|\[\]/, "mobile client should restore active streamed items");
    assert.match(script, /item\.delta/, "mobile client should consume stream deltas");
    assert.match(script, /tool\.progress/, "mobile client should consume tool progress");
    // Tool grouping, summary copy and disclosure state are checked against the
    // actual shared React output in the dedicated transcript rendering test.
    assert.match(page, /\.tool-activity-group\[open\]>summary \.tool-activity-caret\{transform:rotate\(90deg\)\}/, "mobile tool disclosure should show its expanded state");
    assert.match(page, /\.composer-toolbar button,\.composer-toolbar select,\.composer-toolbar \.menu-trigger\{font-size:12px;font-weight:400\}/, "mobile composer controls should use the desktop toolbar type weight");
    assert.match(script, /function isMobileThinkingActive\(message\)/, "mobile thinking rows should share the desktop active-state rule");
    assert.match(script, /message\.thinking\?\.trim\(\)\|\|message\.attachments/, "completed thinking-only messages remain available to the shared disclosure");
    assert.doesNotMatch(script, /<span>已思考<\/span>/, "compact mobile history should not retain completed thinking placeholders");
    assert.match(script, /events\/unsubscribe/, "mobile client should release the previous session subscription");
    assert.match(script, /call\('project\/list'\)/, "mobile client should load the project catalog");
    assert.match(script, /call\('session\/create'/, "mobile client should create sessions through RACP");
    assert.match(script, /openProjects/, "mobile client should keep project accordion state");
    assert.match(script, /aria-expanded/, "mobile project rows should expose their expanded state");
    // Shared sidebar chevrons and expanded-state semantics are checked against
    // the rendered React output in the dedicated transcript rendering test.
    assert.match(script, /function bindSwipe\(row,content\)/, "mobile project and session rows should support horizontal swipe gestures");
    assert.match(script, /call\('session\/delete'/, "mobile session deletion should use RACP");
    assert.match(script, /call\('project\/delete'/, "mobile project deletion should use RACP");
    assert.match(page, /touch-action:pan-y/, "swipe rows should preserve vertical drawer scrolling");
    assert.match(page, /\.session-drawer\{[^}]*box-shadow:none/, "closed mobile drawer should not leak a shadow into the conversation");
    assert.match(page, /\.workspace\.drawer-open \.session-drawer\{[^}]*box-shadow:/, "open mobile drawer should retain its separation shadow");
    assert.match(page, /\.swipe-row\{[^}]*background:transparent/, "closed swipe rows should not leak the red delete layer");
    assert.match(page, /\.project-swipe>\.swipe-content\{background:var\(--surface\)/, "project swipe content should stay opaque while moving");
    assert.match(page, /\.session-swipe>\.swipe-content[^}]*\{background:transparent/, "session rows should remain visually unboxed");
    assert.match(page, /\.session\.running \.dot\{[^}]*background:var\(--status-connected\)/, "running mobile sessions should use a green status dot");
    assert.match(page, /\.session\.waiting_approval \.dot,\.session\.waiting_input \.dot\{[^}]*background:var\(--warning\)/, "sessions waiting on the user should use a warning-colored dot");
    assert.match(page, /\.session\.error \.dot\{[^}]*background:var\(--status-disconnected\)/, "failed sessions should use an error-colored dot");
    assert.match(page, /\.swipe-actions\{[^}]*opacity:0/, "the delete layer should be fully hidden while a row is closed");
    assert.match(page, /\.swipe-row\.dragging \.swipe-actions\{opacity:1\}/, "the delete layer should appear during a horizontal gesture");
    const swipeHelperStart = script.indexOf("function swipeShouldOpen(wasOpen,dx,width=76)");
    const swipeHelperEnd = script.indexOf("\nfunction bindSwipe", swipeHelperStart);
    assert.ok(swipeHelperStart >= 0 && swipeHelperEnd > swipeHelperStart, "mobile page should expose a deterministic swipe threshold");
    const swipeThresholds = new Script(`${script.slice(swipeHelperStart, swipeHelperEnd)};[swipeShouldOpen(false,-39),swipeShouldOpen(false,-37),swipeShouldOpen(true,37),swipeShouldOpen(true,39)]`).runInNewContext();
    assert.deepEqual([...swipeThresholds], [true, false, true, false]);
    assert.match(script, /PINNED_SESSIONS_KEY/, "mobile session pins should persist on the paired phone");
    // The shared phone sidebar now uses flat session rows with a delete action;
    // its rendered controls and working swipe gesture are exercised above.
    assert.match(script, /groupTranscriptTurns/, "mobile transcript should group each request with its response activity");
    assert.match(script, /INTERNAL_MARKERS/, "mobile client should hide internal instruction rows");
    assert.doesNotMatch(script, /function roleLabel/, "mobile transcript should not prefix messages with speaker labels");
    // Markdown emphasis, code, GFM table alignment and safe URLs are exercised
    // through the shared renderer above; retain the mobile viewport style check.
    assert.match(page, /\.markdown-table-wrap\{[^}]*overflow-x:auto/, "mobile Markdown tables should scroll within the narrow viewport");
    assert.match(script, /call\('model\/list'\)/, "mobile client should load the non-secret model catalog");
    assert.match(script, /call\('session\/configure'/, "mobile composer should configure its active session");
    assert.match(script, /call\('prompt\/enhance'/, "mobile composer should enhance a draft through RACP");
    assert.match(script, /call\('session\/compact'/, "mobile composer should compact context through RACP");
    assert.match(script, /event\?\.type==='compaction_start'\)\{startCompaction\(envelope,event\)/, "mobile transcript should surface live context compaction events");
    assert.match(script, /event\?\.type==='compaction_end'\)\{finishCompaction\(envelope,event\)/, "mobile transcript should settle context compaction events");
    assert.match(script, /turnState\.status='正在压缩上下文…'/, "active turns should explain when context is being compacted");
    assert.match(script, /event\?\.reason!=='manual'&&activeTurnId/, "automatic compaction should return to the running turn instead of ending it");
    assert.match(script, /activeCompaction=foregroundItems\.find\(item=>item\.itemType==='compaction'\)/, "reattaching restores foreground compaction after background items are filtered out");
    assert.match(script, /startCompaction\(\{occurredAt:new Date\(\)\.toISOString\(\)\},\{reason:'manual'\}\)/, "manual compaction should show its pending row immediately before the RPC completes");
    const timingApi = new Script(`
      let turnState={active:true,startedAt:1000,endedAt:0,visibleEndedAt:0,status:'',activity:'turn'},activeTurnId='turn',currentSessionMeta=null,timerHandle;
      const renderTranscript=()=>{},renderComposerControls=()=>{},clearInterval=()=>{};
      ${mobileSection(script, "function envelopeTime(envelope)", "function applyMessageEvent")}
      trackVisibleTurnBoundary({type:'message_end',message:{role:'assistant'}},{occurredAt:'1970-01-01T00:00:03.000Z'});
      finishTimer('已完成',9000);
      turnState.endedAt;
    `).runInNewContext({ Date, Number });
    assert.equal(timingApi, 3000, "finishing after host cleanup must retain the last visible completion time");
    const metricsSource = mobileSection(script, "const countTurnProcessSteps=", "const applyMessageUpdate=") + mobileSection(script, "function turnProcessMetrics(", "let transcriptScrollSignature=");
    const metrics = JSON.parse(new Script(
      `${metricsSource};JSON.stringify(turnProcessMetrics({request:{role:'user',createdAt:'2026-01-01T00:00:00.000Z'},responses:[{role:'assistant',text:'progress',status:'complete',createdAt:'2026-01-01T00:00:01.000Z',responseDurationMs:1000},{role:'tool',createdAt:'2026-01-01T00:00:04.000Z'},{role:'assistant',text:'answer',status:'complete',createdAt:'2026-01-01T00:00:07.000Z',responseDurationMs:1000}]}))`,
    ).runInNewContext());
    assert.deepEqual(metrics, { steps: 2, durationMs: 8000 });
    assert.match(script, /call\('attachment\/create'/, "mobile composer should upload attachments through RACP");
    assert.match(script, /globalThis\.crypto\?\.subtle/, "mobile attachment hashing should use Web Crypto when available");
    const hashHelperStart = script.indexOf("function sha256Bytes(bytes)");
    const hashHelperEnd = script.indexOf("\nasync function sha256(file)", hashHelperStart);
    assert.ok(hashHelperStart >= 0 && hashHelperEnd > hashHelperStart, "mobile page should include its HTTP-safe SHA-256 fallback");
    const fallbackHash = new Script(`${script.slice(hashHelperStart, hashHelperEnd)};sha256Bytes(new Uint8Array([97,98,99]))`).runInNewContext({
      DataView,
      Math,
      Uint8Array,
      Uint32Array,
    });
    assert.equal(fallbackHash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.match(page, /id="newSessionForm"/, "mobile page should expose the new-session form");
    assert.match(page, /id="headerNewSession"/, "mobile conversation header should expose a new-session action");
    const newSessionActions = [];
    const newSessionControls = new Map();
    const newSessionControl = selector => {
      if (!newSessionControls.has(selector)) newSessionControls.set(selector, {});
      return newSessionControls.get(selector);
    };
    new Script(mobileSection(script, "$('#newSessionButton').onclick=", "\n$('#send').onclick=")).runInNewContext({
      $: newSessionControl,
      showNewSessionForm: () => newSessionActions.push("form"),
      clearSelectedSession: () => newSessionActions.push("clear"),
      createSession: () => newSessionActions.push("create"),
    });
    newSessionControl("#headerNewSession").onclick();
    newSessionControl("#newSessionButton").onclick();
    assert.deepEqual(newSessionActions, ["clear", "form"], "the header starts a blank conversation while the drawer opens the creation form");
    assert.match(page, /id="headerSideAsk"[\s\S]*id="headerNewSession"/, "mobile Side Ask should sit immediately before the new-session action");
    assert.match(page, /id="copySelection"[\s\S]*id="sideAskSelection"/, "selected assistant text should expose copy and Side Ask actions");
    assert.match(page, /\.conversation-head\{grid-template-columns:34px minmax\(0,1fr\) 34px 34px\}/, "mobile conversation header should reserve aligned slots for Side Ask and compose");
    assert.match(script, /document\.addEventListener\('selectionchange',scheduleSelectionToolbar\)/, "mobile selection actions should follow native touch selection");
    assert.match(script, /navigator\.clipboard\?\.writeText/, "mobile selected text should use the browser clipboard when available");
    assert.match(script, /document\.execCommand\('copy'\)/, "mobile selected text should retain an HTTP-compatible copy fallback");
    assert.match(script, /call\('session\/fork',\{sessionId:sourceSession,title:[^}]*throughMessageId:target\.messageId\}\)/, "mobile Side Ask should branch through the selected assistant message");
    assert.match(script, /\$\('#headerSideAsk'\)\.onclick=openSideAskHistory/, "the fixed Side Ask button should open Side Ask history");
    assert.match(page, /id="sideAskHistory" class="sideask-history"/, "mobile Side Ask should expose a touch-friendly history sheet");
    assert.match(script, /SIDEASK_HISTORY_KEY/, "mobile-created Side Ask relationships should persist for history navigation");
    assert.match(script, /onSideAsk:openSideAskForMessage/, "the React reply action should use the client Side Ask handler");
    assert.match(page, /id="headerSideAsk"[^>]*aria-label="Side Ask"[^>]*><svg class="sideask-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11\.5/, "mobile Side Ask should retain its accessible button and dedicated conversation icon");
    assert.match(script, /function openSideAskForMessage\(messageId,selectedText=''/, "reply actions should target the selected historical assistant message");
    assert.match(script, /\$\('#sideAskSelection'\)\.onclick=\(\)=>openSideAskPanel\(true\)/, "selected assistant text should remain the direct Side Ask creation path");
    assert.match(page, /id="openMobileSettings"/, "mobile drawer should expose phone settings");
    assert.match(page, /\.drawer-view>#sessions\{[^}]*overflow-y:auto/, "mobile session list should scroll without hiding the settings entry");
    assert.match(page, /id="themeToggle"/, "mobile drawer should expose the desktop-style theme toggle beside settings");
    assert.match(script, /mobilePreferences\.theme==='light'\?'dark':'light'/, "mobile theme toggle should switch directly between light and dark modes");
    assert.doesNotMatch(page, /手机端设置/, "mobile settings should use the same concise label as desktop");
    assert.match(page, /消息字号/, "mobile settings should expose readable transcript sizing");
    assert.match(script, /MOBILE_PREFERENCES_KEY/, "mobile preferences should persist on the phone");
    assert.match(script, /expandTools:mobilePreferences\.expandTools/, "the client should pass the saved expansion preference to React");
    assert.match(script, /permissionMode:mobilePreferences\.defaultPermission/, "new mobile sessions should use the configured approval default");
    assert.match(script, /return session\.workspaceLabel\|\|'无项目会话'/, "sessions without a project should use a clear group label");
    assert.match(page, /id="permission"/, "mobile page should expose the approval mode selector");
    assert.match(page, /id="permissionMenu"/, "mobile approval mode should use a touch-friendly custom menu");
    assert.match(page, /--warning:#e25507/, "mobile light mode should reuse the desktop full-access warning color");
    assert.match(page, /--warning:#ff8549/, "mobile dark mode should reuse the desktop full-access warning color");
    assert.match(page, /\.permission-control\.is-full-access \.permission-trigger[^}]*color:var\(--warning\)!important/, "mobile full-access trigger should override the muted toolbar color");
    assert.match(script, /if\(value==='auto'\)option\.classList\.add\('is-full-access'\)/, "mobile full-access menu option should use the warning color");
    assert.match(page, /id="modelThinkingMenu"/, "mobile model controls should use a touch-friendly custom menu");
    assert.match(page, /\.composer-toolbar \.context-control\{color:var\(--text\)!important/, "mobile context text should use the primary foreground color");
    assert.match(page, /\.composer-toolbar \.model-trigger\{color:var\(--text\);font-weight:400\}/, "mobile model and thinking text should use the primary foreground color without heavy weight");
    assert.match(page, /class="menu-chevron"/, "mobile model menu should use a centered SVG chevron");
    assert.match(script, /function groupedModels\(\)/, "mobile model menu should group models by account");
    assert.match(script, /className='model-provider-count'/, "mobile account rows should expose their model count");
    assert.match(script, /function modelMenuBack\(label,onSelect\)/, "mobile model detail should return to the account list");
    assert.match(page, /id="context"/, "mobile page should expose context usage");
    assert.match(page, /让 AsterDesk 帮你做任何事/, "mobile composer should reuse the desktop prompt copy");
    assert.match(page, /请求批准/, "mobile composer should reuse the desktop permission labels");
    assert.match(script, /button\.dataset\.action=stopping\?'stop':'send'/, "mobile composer should switch one submit control between send and stop");
    assert.match(page, /class="send-glyph"/, "mobile submit control should use the desktop-style SVG arrow");
    assert.match(page, /class="stop-glyph"/, "mobile submit control should keep the stop state in the same button");
    assert.doesNotMatch(page, /id="stop"/, "mobile composer should not render a second stop button");
    assert.match(page, /id="interactionStack"/, "mobile composer should reserve inline approval and input cards");
    assert.match(page, /id="queueStack"/, "mobile composer should reserve compact queued-turn controls");
    assert.match(page, /--composer-height/, "mobile transcript spacing should follow the dynamic composer height");
    assert.match(script, /call\('approval\/respond'/, "mobile approvals should resolve through RACP");
    assert.match(script, /call\('input\/respond'/, "mobile input requests should resolve through RACP");
    assert.match(script, /snapshot\.pendingApprovals\|\|\[\]/, "mobile client should restore pending approvals");
    assert.match(script, /snapshot\.pendingInputs\|\|\[\]/, "mobile client should restore pending input requests");
    // The real shared approval and question cards above cover allowed actions,
    // approval modes and single/multiple choice; the client owns RPC routing.
    assert.match(script, /resolve:payload=>resolveInteraction\(item,payload\)/, "shared cards should submit through the client interaction handler");
    assert.doesNotMatch(script, /window\.prompt\(/, "mobile input requests should avoid native prompt dialogs");
    assert.match(script, /call\('turn\/reorder'/, "mobile queue controls should reorder waiting turns");
    assert.match(script, /call\('turn\/send-now'/, "mobile queue controls should send a waiting turn immediately through its own operation");
    assert.match(script, /call\('turn\/cancel'/, "mobile queue controls should cancel a waiting turn");
    assert.match(script, /applyQueuedTurns\(snapshot\.queuedTurns,true\)/, "mobile client should restore queued turns");
    // Queued state and history button labels are asserted on actual React output.
    assert.match(script, /DRAFT_KEY_PREFIX/, "mobile text drafts should persist per session");
    assert.match(script, /saveCurrentDraft\(\)/, "mobile client should save a draft before switching sessions");
    assert.match(script, /applyDraft\(loadDraft\(session\.id\)\)/, "mobile client should restore the selected session draft");
    assert.match(script, /event\.key==='Enter'&&\(event\.ctrlKey\|\|event\.metaKey\)/, "mobile Enter should remain a newline while Ctrl or Command plus Enter sends");

    const directPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const directResponse = await fetch(`http://127.0.0.1:${app.address.port}/?pair=${encodeURIComponent(directPairing.token)}`);
    assert.equal(directResponse.status, 200);
    const directCookie = directResponse.headers.get("set-cookie");
    assert.match(directCookie ?? "", /asterdesk_device=/);
    assert.match(await directResponse.text(), /AsterDesk/);
    assert.match(directResponse.headers.get("set-cookie") ?? "", /Max-Age=34560000; HttpOnly; SameSite=Lax/);

    const directDeviceCookie = directCookie.split(";")[0];
    const probeOrigin = `http://127.0.0.1:${app.address.port}`;
    const credentialsPath = join(dataDir, "lan-remote", "credentials.json");
    const credentialState = async () => {
      const state = JSON.parse(await readFile(credentialsPath, "utf8"));
      // authenticateToken records last-seen activity, but must not change authorization.
      return { ...state, devices: state.devices.map(({ lastSeenAt, ...device }) => device) };
    };
    const beforeProbes = await credentialState();
    await probeDeviceSession({ Cookie: directDeviceCookie }, 200, { authenticated: true });
    await probeDeviceSession({ Cookie: directDeviceCookie, Origin: probeOrigin }, 200, { authenticated: true });
    await probeDeviceSession({ Cookie: `${directDeviceCookie}forged` });
    await probeDeviceSession({ Cookie: `asterdesk_device=${encodeURIComponent(directPairing.token)}` });
    await probeDeviceSession({ Cookie: directDeviceCookie.replace("asterdesk_device=", "other_device=") });
    await probeDeviceSession({ Authorization: `Bearer ${decodeURIComponent(directDeviceCookie.split("=")[1])}` });
    for (const origin of ["http://example.invalid", "http://127.0.0.1:1", probeOrigin.replace("http:", "https:"), "null", "not-an-origin"]) {
      await probeDeviceSession({ Cookie: directDeviceCookie, Origin: origin }, 403, { code: "ORIGIN_NOT_ALLOWED" });
    }
    await probeDeviceSession({ Origin: "http://example.invalid" }, 403, { code: "ORIGIN_NOT_ALLOWED" });
    const preflight = await fetch(`${probeOrigin}/v1/device-session`, {
      method: "OPTIONS",
      headers: { Origin: "http://example.invalid", "Access-Control-Request-Method": "GET" },
    });
    assert.equal(preflight.status, 404, "the read-only probe must not add a CORS preflight route");
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal(preflight.headers.get("set-cookie"), null);
    await preflight.text();
    assert.deepEqual(await credentialState(), beforeProbes, "probing must not mint, rotate, extend, consume, or revoke credentials");

    const manualPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    await probeDeviceSession({ Cookie: directDeviceCookie }, 200, { authenticated: true });
    const baseUrl = `http://127.0.0.1:${app.address.port}`;
    const profiles = [
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1", "iPhone · Safari"],
      ["Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36", "Android · Chrome"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0", "Windows · Edge"],
    ];
    const pairedProfiles = await Promise.all(profiles.map(async ([ua, label], index) => {
      const response = index === 0
        ? await fetch(`${baseUrl}/?pair=${encodeURIComponent(manualPairing.token)}`, { headers: { "user-agent": ua } })
        : await fetch(`${baseUrl}/pair`, { method: "POST", headers: { "content-type": "application/json", "user-agent": ua }, body: JSON.stringify({ token: manualPairing.token, label: "" }) });
      assert.equal(response.status, 200);
      await response.text();
      return { label, cookie: response.headers.get("set-cookie").split(";")[0] };
    }));
    assert.equal(new Set(pairedProfiles.map(profile => profile.cookie)).size, 3);
    for (const profile of pairedProfiles) assert.ok((await app.listDevices()).some(device => device.label === profile.label));
    const reopened = await fetch(`${baseUrl}/?pair=${encodeURIComponent(manualPairing.token)}`, { headers: { Cookie: pairedProfiles[0].cookie } });
    assert.equal(reopened.headers.get("set-cookie").split(";")[0], pairedProfiles[0].cookie);
    await reopened.text();
    assert.equal((await app.listDevices()).length, 4, "reopening an invite must reuse the existing device");
    const profileSockets = await Promise.all(pairedProfiles.map(async profile => {
      const socket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: profile.cookie }, handshakeTimeout: 2000 });
      await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return socket;
    }));
    const profilesRevoked = Promise.all(profileSockets.map(socket => new Promise(resolve => socket.once("close", resolve))));
    const response = await fetch(`http://127.0.0.1:${app.address.port}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: directCookie.split(";")[0] },
      body: JSON.stringify({ token: manualPairing.token, label: "test phone" }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie ?? "", /asterdesk_device=/);
    assert.match(cookie ?? "", /Max-Age=34560000; HttpOnly; SameSite=Strict/);
    const resumed = await fetch(`http://127.0.0.1:${app.address.port}/`, { headers: { Cookie: cookie.split(";")[0] } });
    assert.equal(resumed.status, 200);
    assert.match(resumed.headers.get("set-cookie") ?? "", /Max-Age=34560000; HttpOnly/);
    const socket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: cookie.split(";")[0] }, handshakeTimeout: 2000 });
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "connection/initialize", params: { protocolVersion: "1.0", client: { name: "test", version: "1" }, bindings: ["RACP-WS"], capabilities: { eventReplay: true, history: true } } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 1)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 1)?.result?.server?.name, "asterdesk-desktop-lan");
    assert.equal(messages.find((m) => m.id === 1)?.result?.capabilities?.attachments, true);
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/attach", params: { sessionId: "s1", includeSnapshot: true } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 2)) { clearInterval(timer); resolve(); } }, 5); });
    const attachMessage = messages.find((m) => m.id === 2);
    assert.equal(attachMessage?.error, undefined, JSON.stringify(attachMessage?.error));
    assert.deepEqual(
      attachMessage?.result?.snapshot?.items.map((item) => item.content.content),
      ["历史问题", "历史回答"],
    );
    for (const [id, method, params, expected] of [
      [301, "assistant/snapshot", {}, { primarySessionId: "s1", tasks: [], pending: [], proposals: [], reminders: [], reports: [] }],
      [303, "assistant/snapshot", { chat: { sessionId: "s1", messageIds: [] } }, { receipts: [], proposals: [] }],
      [302, "assistant/command", { action: "open" }, { sessionId: "s1" }],
    ]) {
      const reply = new Promise(resolve => {
        const accept = data => {
          const message = JSON.parse(String(data));
          if (message.id !== id) return;
          socket.off("message", accept);
          resolve(message);
        };
        socket.on("message", accept);
      });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      assert.deepEqual((await reply).result, expected);
    }
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "project/list", params: {} }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 3)) { clearInterval(timer); resolve(); } }, 5); });
    assert.deepEqual(messages.find((m) => m.id === 3)?.result?.projects, [{ id: "1", label: "AsterDesk", archived: false }]);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/create", params: { title: "手机新会话", projectId: "1", permissionMode: "ask" } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 4)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 4)?.result?.session?.title, "手机新会话");
    assert.equal(messages.find((m) => m.id === 4)?.result?.session?.projectId, "1");
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "model/list", params: {} }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 5)) { clearInterval(timer); resolve(); } }, 5); });
    assert.deepEqual(messages.find((m) => m.id === 5)?.result?.models?.[0], {
      providerId: "openai",
      providerName: "潘大王",
      modelId: "gpt-test",
      label: "GPT Test",
      contextWindow: 128000,
      supportsVision: true,
      supportsReasoning: true,
      thinkingLevels: ["off", "medium", "high"],
      isDefault: true,
    });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "prompt/enhance", params: { sessionId: "s1", draft: "原始提示词", providerId: "openai", modelId: "gpt-test", thinkingLevel: "medium" } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 11)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 11)?.error, undefined, JSON.stringify(messages.find((m) => m.id === 11)?.error));
    assert.equal(messages.find((m) => m.id === 11)?.result?.enhancedDraft, "增强：原始提示词");
    const attachmentBytes = Buffer.from("LAN attachment test", "utf8");
    const attachmentHash = createHash("sha256").update(attachmentBytes).digest("hex");
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "attachment/create", params: { sessionId: "s1", name: "note.txt", mimeType: "text/plain", sizeBytes: attachmentBytes.length, sha256: attachmentHash } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 6)) { clearInterval(timer); resolve(); } }, 5); });
    const reserved = messages.find((m) => m.id === 6)?.result;
    assert.match(reserved?.attachment?.id ?? "", /^att_/);
    const unauthenticatedUpload = await fetch(`http://127.0.0.1:${app.address.port}${reserved.uploadTarget}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: attachmentBytes });
    assert.equal(unauthenticatedUpload.status, 401);
    const corruptUpload = await fetch(`http://127.0.0.1:${app.address.port}${reserved.uploadTarget}`, { method: "PUT", headers: { Cookie: cookie.split(";")[0], "content-type": "application/octet-stream" }, body: Buffer.alloc(attachmentBytes.length, 0) });
    assert.equal(corruptUpload.status, 400);
    const upload = await fetch(`http://127.0.0.1:${app.address.port}${reserved.uploadTarget}`, { method: "PUT", headers: { Cookie: cookie.split(";")[0], "content-type": "application/octet-stream" }, body: attachmentBytes });
    assert.equal(upload.status, 200);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "attachment/complete", params: { attachmentId: reserved.attachment.id, sizeBytes: attachmentBytes.length, sha256: attachmentHash } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 7)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 7)?.result?.attachment?.status, "ready");
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "turn/start", params: { sessionId: "s1", input: { text: "读取附件", attachments: [{ id: reserved.attachment.id }] }, context: { requestId: "attachment-turn" } } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 8)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 8)?.error, undefined);
    assert.equal(prompts[0]?.attachments?.[0]?.name, "note.txt");
    assert.match(prompts[0]?.attachments?.[0]?.path ?? "", /scratch[\\/]s1[\\/]pasted/);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/delete", params: { sessionId: "created-1" } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 9)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 9)?.result?.ok, true);
    assert.equal(sessions.some((item) => item.id === "created-1"), false);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "project/delete", params: { projectId: "1" } }));
    await new Promise((resolve) => { const timer = setInterval(() => { if (messages.some((m) => m.id === 10)) { clearInterval(timer); resolve(); } }, 5); });
    assert.equal(messages.find((m) => m.id === 10)?.result?.removed, true);
    assert.equal(projects.length, 0);
    socket.terminate();

    const firstDevice = (await app.listDevices()).find((device) => device.label === "test phone");
    assert.ok(firstDevice?.lastSeenAt, "a connected device should persist its last-seen time");
    const storedCredentials = JSON.parse(await readFile(join(dataDir, "lan-remote", "credentials.json"), "utf8"));
    assert.ok(
      storedCredentials.devices.find((device) => device.deviceId === firstDevice.deviceId)?.lastSeenAt,
      "last-seen time should survive a process restart",
    );
    await app.stop();
    await profilesRevoked;
    app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
    assert.equal(app.address.port, initialPort, "restart must preserve the origin saved in the phone home-screen icon");
    assert.equal(JSON.parse(await readFile(join(dataDir, "lan-remote", "connection.json"), "utf8")).port, initialPort);
    const startupPairing = await app.issuePairing();
    const restartedPage = await fetch(`http://127.0.0.1:${app.address.port}/`, { headers: { Cookie: cookie.split(";")[0] } });
    assert.match(restartedPage.headers.get("set-cookie") ?? "", /Max-Age=34560000; HttpOnly/, "desktop startup must preserve existing device authorization");
    assert.equal((await app.listDevices()).some(device => device.deviceId === firstDevice.deviceId), true);
    const resumedSocket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: cookie.split(";")[0] }, handshakeTimeout: 2000 });
    await new Promise((resolve, reject) => { resumedSocket.once("open", resolve); resumedSocket.once("error", reject); });
    const revokedConnection = new Promise(resolve => resumedSocket.once("close", code => resolve(code)));

    const replacementPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    await probeDeviceSession({ Cookie: cookie.split(";")[0] }, 200, { authenticated: true });
    assert.equal(resumedSocket.readyState, WebSocket.OPEN, "invitation rotation preserves connected devices");
    assert.equal(await app.revokeDevice(firstDevice.deviceId), true);
    assert.equal(await revokedConnection, 1008, "explicit revocation immediately disconnects the selected device");
    await probeDeviceSession({ Cookie: cookie.split(";")[0] });
    for (const profile of pairedProfiles) {
      const denied = await fetch(`http://127.0.0.1:${app.address.port}/?pair=${encodeURIComponent(manualPairing.token)}`, { headers: { Cookie: profile.cookie } });
      assert.equal(denied.status, 200, "other paired devices retain access even with an old saved invitation URL");
      await denied.text();
      await probeDeviceSession({ Cookie: profile.cookie }, 200, { authenticated: true });
    }
    assert.equal((await app.listDevices()).length, pairedProfiles.length);
    const stalePairing = await fetch(`http://127.0.0.1:${app.address.port}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: startupPairing.token }) });
    assert.equal(stalePairing.status, 401, "refresh must also invalidate the previous unused pairing code");
    const rejectedUpgrade = await new Promise((resolve, reject) => {
      const denied = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: cookie.split(";")[0] }, handshakeTimeout: 2000 });
      denied.once("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode); denied.terminate(); });
      denied.once("open", () => { denied.terminate(); reject(new Error("revoked device unexpectedly connected")); });
      denied.once("error", reject);
    });
    assert.equal(rejectedUpgrade, 401, "refresh must reject a new connection with the old device credential");
    const revokedPage = await fetch(`http://127.0.0.1:${app.address.port}/`, { headers: { Cookie: cookie.split(";")[0] } });
    assert.equal(revokedPage.headers.get("set-cookie"), null, "refresh must not renew revoked devices");
    const replacementResponse = await fetch(`http://127.0.0.1:${app.address.port}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie.split(";")[0] },
      body: JSON.stringify({ token: replacementPairing.token, label: "renamed phone" }),
    });
    assert.equal(replacementResponse.status, 200);
    const replacementCookie = replacementResponse.headers.get("set-cookie");
    assert.match(replacementCookie ?? "", /asterdesk_device=/);
    const replacementSocket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], {
      headers: { Cookie: replacementCookie.split(";")[0] },
    });
    await new Promise((resolve, reject) => {
      replacementSocket.once("open", resolve);
      replacementSocket.once("error", reject);
    });
    const activeDevices = await app.listDevices();
    assert.deepEqual(activeDevices.map((device) => device.label).sort(), [...pairedProfiles.map(profile => profile.label), "renamed phone"].sort());
    replacementSocket.terminate();
    assert.equal(await app.revokeDevice(activeDevices.find(device => device.label === "renamed phone").deviceId), true);
    await probeDeviceSession({ Cookie: replacementCookie.split(";")[0] });
  } finally {
    await app.stop();
    await rm(dataDir, { recursive: true, force: true });
    if (oldHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = oldPort;
  }
});

test("device pairing link reports clipboard success and failure", async () => {
  const source = await readFile(join(here, "..", "src", "components", "settings", "RemoteDevicesPage.tsx"), "utf8");
  const card = await readFile(join(here, "..", "src", "components", "settings", "RemotePairingCard.tsx"), "utf8");
  assert.match(source, /showToast\(t\("chat\.copied"\), \{ variant: "success" \}\)/);
  assert.match(source, /showToast\(t\("chat\.copyFailed"\), \{ variant: "error" \}\)/);
  assert.match(card, /props\.copied \? t\("chat\.copied"\) : t\("chat\.copy"\)/);
});

test("relay URL application reports validation progress and its outcome", async () => {
  const source = await readFile(join(here, "..", "src", "components", "settings", "RemoteDevicesPage.tsx"), "utf8");
  assert.match(source, /relayBusy \? t\("settings\.devices\.applyingRelayUrl"\) : t\("settings\.devices\.applyRelayUrl"\)/);
  assert.match(source, /showToast\(t\("settings\.devices\.relayUrlApplied"\), \{ variant: "success" \}\)/);
  assert.match(source, /showToast\(t\("settings\.devices\.relayUrlApplyFailed", \{ error: message \}\), \{ variant: "error" \}\)/);
});

test("relay diagnostics separate Worker, desktop, and phone state without copying credentials", async () => {
  const source = await readFile(join(here, "..", "src", "components", "settings", "RemoteDevicesPage.tsx"), "utf8");
  assert.match(source, /api\.relayRemoteDiagnose\(\)/);
  assert.match(source, /settings\.devices\.relayWorker/);
  assert.match(source, /settings\.devices\.relayDesktop/);
  assert.match(source, /settings\.devices\.relayPhone/);
  assert.match(source, /pairedDevices: relayStatus\.devices\.length/);
  assert.doesNotMatch(source, /hostToken|contentKey|privateKey/);
});

test("desktop starts LAN remote control by default with an explicit opt-out", async () => {
  const source = await readFile(join(here, "..", "electron", "main", "bootstrap", "startup.ts"), "utf8");
  assert.match(source, /process\.env\.ASTERDESK_LAN_REMOTE !== "0"/);
  assert.doesNotMatch(source, /process\.env\.ASTERDESK_LAN_REMOTE === "1"/);
});

test("LAN rejects an in-flight reusable exchange after revocation", async () => {
  const { LanCredentialStore } = await import("../electron/main/lan-remote-credentials.ts");
  const { DeviceTokenAuthenticator, hashToken } = await import("@asterdesk/racp");
  const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-race-"));
  try {
    const store = new LanCredentialStore(dataDir);
    const auth = new DeviceTokenAuthenticator(store);
    const invitation = await auth.issuePairingToken(null, { reusable: true });
    const saveDevice = store.saveDevice.bind(store);
    store.saveDevice = async (record, pairing) => {
      await store.revokePairingAuthorizations(new Date().toISOString());
      return saveDevice(record, pairing);
    };
    await assert.rejects(auth.pair(hashToken(invitation.token), "racing phone"), /revoked or expired/);
    assert.deepEqual(await store.listDevices(), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LAN labels distinguish common browser platforms", async () => {
  const { lanBrowserLabel } = await import("../electron/main/lan-remote-server.ts");
  assert.equal(lanBrowserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/17.0 Mobile/15E148 Safari/604.1"), "iPad · Safari");
  assert.equal(lanBrowserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Version/17.0 Safari/605.1"), "macOS · Safari");
  assert.equal(lanBrowserLabel("Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0"), "Linux · Firefox");
  assert.equal(lanBrowserLabel(), "设备 · 浏览器");
});

test("LAN HTTP SSE+POST stream enforces auth, ownership, RPC roundtrip, and revocation", async () => {
  const { startLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
  const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
  const { AgentHost } = await import("@asterdesk/agent-host");
  const { IPC } = await import("@asterdesk/shared");
  const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-http-stream-"));
  const host = new AgentHost({ now: () => "2026-11-27T00:00:00.000Z" });
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => false,
    log: () => undefined,
    invoke: async () => ({}),
  });
  const oldHost = process.env.ASTERDESK_LAN_REMOTE_HOST;
  const oldPort = process.env.ASTERDESK_LAN_REMOTE_PORT;
  process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
  process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
  const app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
  try {
    const base = `http://127.0.0.1:${app.address.port}`;
    const unauth = await fetch(`${base}/v1/racp/stream`);
    assert.equal(unauth.status, 401);

    const pairing = await app.issuePairing({ pairingLifetimeMs: null, deviceLifetimeMs: null });
    const pair1 = await fetch(`${base}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: pairing.token, label: "iPhone 1" }),
    });
    assert.equal(pair1.status, 200);
    const cookie1 = pair1.headers.get("set-cookie").split(";")[0];
    const device1 = (await pair1.json()).deviceId;

    const pair2 = await fetch(`${base}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: pairing.token, label: "iPhone 2" }),
    });
    assert.equal(pair2.status, 200);
    const cookie2 = pair2.headers.get("set-cookie").split(";")[0];

    const controller = new AbortController();
    const streamRes = await fetch(`${base}/v1/racp/stream`, {
      headers: { Cookie: cookie1 },
      signal: controller.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events = [];
    const readUntil = async (predicate) => {
      const deadline = Date.now() + 5000;
      while (!predicate(events)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE event; got ${JSON.stringify(events)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split;
        while ((split = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          let event = "message";
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length > 0) events.push({ event, data: JSON.parse(dataLines.join("\n")) });
        }
      }
      return events;
    };

    await readUntil((list) => list.some((e) => e.event === "ready"));
    const streamId = events.find((e) => e.event === "ready").data.streamId;
    assert.ok(streamId);

    const crossDevice = await fetch(`${base}/v1/racp/stream/${encodeURIComponent(streamId)}/send`, {
      method: "POST",
      headers: { Cookie: cookie2, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "connection/ping", params: {} }),
    });
    assert.equal(crossDevice.status, 403);

    const initSend = await fetch(`${base}/v1/racp/stream/${encodeURIComponent(streamId)}/send`, {
      method: "POST",
      headers: { Cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "connection/initialize",
        params: { protocolVersion: "1.0", client: { name: "test-http", version: "1.0" }, bindings: ["RACP-WS"], capabilities: {} },
      }),
    });
    assert.equal(initSend.status, 204);
    await readUntil((list) => list.some((e) => e.event === "message" && e.data.id === 1));
    const initReply = events.find((e) => e.event === "message" && e.data.id === 1).data;
    assert.ok(initReply.result?.server?.name);

    const notifySend = await fetch(`${base}/v1/racp/stream/${encodeURIComponent(streamId)}/send`, {
      method: "POST",
      headers: { Cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifySend.status, 204);

    const pingSend = await fetch(`${base}/v1/racp/stream/${encodeURIComponent(streamId)}/send`, {
      method: "POST",
      headers: { Cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "connection/ping", params: {} }),
    });
    assert.equal(pingSend.status, 204);
    await readUntil((list) => list.some((e) => e.event === "message" && e.data.id === 2));

    assert.equal(await app.revokeDevice(device1), true);
    await readUntil((list) => list.some((e) => e.event === "close" && e.data.code === 1008));
    controller.abort();
  } finally {
    await app.stop();
    await rm(dataDir, { recursive: true, force: true });
    if (oldHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = oldPort;
  }
});
