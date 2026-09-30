import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Script } from "node:vm";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { startLanRemoteServer } = await import("../electron/main/lan-remote-server.ts");
const { IPC, RACP_WS_SUBPROTOCOL } = await import("@asterdesk/shared");

test("LAN preview pairs over HTTP and initializes RACP-WS with the cookie", async () => {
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
      if (method === "providers.list") return { providers: [{ id: "openai", name: "OpenAI", enabled: true, authKind: "none", defaultModelId: "gpt-test", supportsReasoning: true, supportsVision: true, supportedThinkingLevels: ["off", "medium", "high"], models: [{ id: "gpt-test", alias: "GPT Test", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off", "medium", "high"], defaultThinkingLevel: "medium", supportsImages: true }] }] };
      if (method === "settings.get") return { defaultProviderId: "openai", defaultModelId: "gpt-test" };
      if (method === "session.list") return { sessions };
      if (method === "projects.list") return { projects };
      if (method === "session.get") return { session: sessions.find((item) => item.id === params.id) ?? null };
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
  process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
  const app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
  try {
    const pageResponse = await fetch(`http://127.0.0.1:${app.address.port}/`);
    assert.equal(pageResponse.status, 200);
    const page = await pageResponse.text();
    const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, "mobile page should contain its client script");
    assert.doesNotThrow(() => new Script(script), "mobile client script should parse in a browser");
    assert.match(script, /function normalizeItem\(item\)/, "mobile client should normalize snapshot items");
    assert.match(script, /attached\.snapshot\?\.activeItems/, "mobile client should restore active streamed items");
    assert.match(script, /item\.delta/, "mobile client should consume stream deltas");
    assert.match(script, /tool\.progress/, "mobile client should consume tool progress");
    assert.match(script, /events\/unsubscribe/, "mobile client should release the previous session subscription");
    assert.match(script, /call\('project\/list'\)/, "mobile client should load the project catalog");
    assert.match(script, /call\('session\/create'/, "mobile client should create sessions through RACP");
    assert.match(script, /openProjects/, "mobile client should keep project accordion state");
    assert.match(script, /aria-expanded/, "mobile project rows should expose their expanded state");
    assert.match(script, /M7\.5 5\.5L12 10l-4\.5 4\.5/, "mobile project and session rows should use centered SVG chevrons");
    assert.match(script, /function bindSwipe\(row,content\)/, "mobile project and session rows should support horizontal swipe gestures");
    assert.match(script, /call\('session\/delete'/, "mobile session deletion should use RACP");
    assert.match(script, /call\('project\/delete'/, "mobile project deletion should use RACP");
    assert.match(page, /touch-action:pan-y/, "swipe rows should preserve vertical drawer scrolling");
    assert.match(page, /\.swipe-row\{[^}]*background:transparent/, "closed swipe rows should not leak the red delete layer");
    assert.match(page, /\.project-swipe>\.swipe-content\{background:var\(--surface\)/, "project swipe content should stay opaque while moving");
    assert.match(page, /\.session-swipe>\.swipe-content[^}]*\{background:transparent/, "session rows should remain visually unboxed");
    assert.match(page, /\.swipe-actions\{[^}]*opacity:0/, "the delete layer should be fully hidden while a row is closed");
    assert.match(page, /\.swipe-row\.dragging \.swipe-actions\{opacity:1\}/, "the delete layer should appear during a horizontal gesture");
    const swipeHelperStart = script.indexOf("function swipeShouldOpen(wasOpen,dx,width=76)");
    const swipeHelperEnd = script.indexOf("\nfunction bindSwipe", swipeHelperStart);
    assert.ok(swipeHelperStart >= 0 && swipeHelperEnd > swipeHelperStart, "mobile page should expose a deterministic swipe threshold");
    const swipeThresholds = new Script(`${script.slice(swipeHelperStart, swipeHelperEnd)};[swipeShouldOpen(false,-39),swipeShouldOpen(false,-37),swipeShouldOpen(true,37),swipeShouldOpen(true,39)]`).runInNewContext();
    assert.deepEqual([...swipeThresholds], [true, false, true, false]);
    assert.match(script, /PINNED_SESSIONS_KEY/, "mobile session pins should persist on the paired phone");
    assert.match(script, /text:pinned\?'取消置顶':'置顶'/, "mobile session swipe actions should toggle pinning");
    assert.match(script, /className:'swipe-delete'/, "mobile swipe actions should retain deletion");
    assert.match(script, /groupTranscriptTurns/, "mobile transcript should group each request with its response activity");
    assert.match(script, /INTERNAL_MARKERS/, "mobile client should hide internal instruction rows");
    assert.doesNotMatch(script, /function roleLabel/, "mobile transcript should not prefix messages with speaker labels");
    assert.match(script, /function renderMarkdown\(root,value\)/, "mobile transcript should render Markdown into safe DOM nodes");
    assert.match(script, /document\.createElement\('strong'\)/, "mobile Markdown should render inline emphasis");
    assert.match(script, /document\.createElement\('pre'\)/, "mobile Markdown should render fenced code blocks");
    assert.match(script, /call\('model\/list'\)/, "mobile client should load the non-secret model catalog");
    assert.match(script, /call\('session\/configure'/, "mobile composer should configure its active session");
    assert.match(script, /call\('prompt\/enhance'/, "mobile composer should enhance a draft through RACP");
    assert.match(script, /call\('session\/compact'/, "mobile composer should compact context through RACP");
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
    assert.match(script, /\$\('#headerNewSession'\)\.onclick=showNewSessionForm/, "header new-session action should open the existing creation form");
    assert.match(page, /id="permission"/, "mobile page should expose the approval mode selector");
    assert.match(page, /id="permissionMenu"/, "mobile approval mode should use a touch-friendly custom menu");
    assert.match(page, /id="modelThinkingMenu"/, "mobile model controls should use a touch-friendly custom menu");
    assert.match(page, /class="menu-chevron"/, "mobile model menu should use a centered SVG chevron");
    assert.match(page, /id="context"/, "mobile page should expose context usage");
    assert.match(page, /让 AsterDesk 帮你做任何事/, "mobile composer should reuse the desktop prompt copy");
    assert.match(page, /请求批准/, "mobile composer should reuse the desktop permission labels");
    assert.match(script, /button\.dataset\.action=stopping\?'stop':'send'/, "mobile composer should switch one submit control between send and stop");
    assert.match(page, /class="send-glyph"/, "mobile submit control should use the desktop-style SVG arrow");
    assert.match(page, /class="stop-glyph"/, "mobile submit control should keep the stop state in the same button");
    assert.doesNotMatch(page, /id="stop"/, "mobile composer should not render a second stop button");

    const directPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const directResponse = await fetch(`http://127.0.0.1:${app.address.port}/?pair=${encodeURIComponent(directPairing.token)}`);
    assert.equal(directResponse.status, 200);
    const directCookie = directResponse.headers.get("set-cookie");
    assert.match(directCookie ?? "", /asterdesk_device=/);
    assert.match(await directResponse.text(), /AsterDesk/);

    const manualPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
    const response = await fetch(`http://127.0.0.1:${app.address.port}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: directCookie.split(";")[0] },
      body: JSON.stringify({ token: manualPairing.token, label: "test phone" }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie ?? "", /asterdesk_device=/);
    const socket = new WebSocket(`ws://127.0.0.1:${app.address.port}/v1/racp/ws`, [RACP_WS_SUBPROTOCOL], { headers: { Cookie: cookie.split(";")[0] } });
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
      providerName: "OpenAI",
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

    const replacementPairing = await app.issuePairing({ pairingLifetimeMs: 60_000, deviceLifetimeMs: 60_000 });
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
    assert.deepEqual(activeDevices.map((device) => device.label), ["renamed phone"]);
    replacementSocket.terminate();
  } finally {
    await app.stop();
    await rm(dataDir, { recursive: true, force: true });
    if (oldHost === undefined) delete process.env.ASTERDESK_LAN_REMOTE_HOST; else process.env.ASTERDESK_LAN_REMOTE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ASTERDESK_LAN_REMOTE_PORT; else process.env.ASTERDESK_LAN_REMOTE_PORT = oldPort;
  }
});

test("device pairing link reports clipboard success and failure", async () => {
  const source = await readFile(join(here, "..", "src", "components", "settings", "RemoteDevicesPage.tsx"), "utf8");
  assert.match(source, /showToast\(t\("chat\.copied"\), \{ variant: "success" \}\)/);
  assert.match(source, /showToast\(t\("chat\.copyFailed"\), \{ variant: "error" \}\)/);
  assert.match(source, /copied \? t\("chat\.copied"\) : t\("chat\.copy"\)/);
});
