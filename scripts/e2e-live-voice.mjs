#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertDesktopBuild, createTempDataDir, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const { appDir } = assertDesktopBuild();
const { electronBinary } = resolveElectronBinary();
const { WebSocketServer } = createRequire(join(appDir, "package.json"))("ws");
const hostBinary = resolveHostBinary();
const scratch = createTempDataDir("asterdesk-live-voice-e2e-");
const dataDir = join(scratch, "data");
const profileDir = join(scratch, "profile");
const host = new Host(hostBinary, dataDir);
const providerName = "E2E Realtime fixture";
// The public-looking destination is never dialed. The test proxy only maps
// this authority to the TLS fixture on loopback and refuses every other host.
const authority = "1.1.1.1:443";
const fixtureKey = "asterdesk-e2e-placeholder";
const transcript = "Transcript from the local fixture";
const calls = [];
const tunnels = new Set();
let fixtureFailure;
let child, childExit, socket, proxy, tlsServer, wss;
let output = "";

async function waitFor(read, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fixtureFailure) throw fixtureFailure;
    const result = await read();
    if (result) return result;
    await delay(80);
  }
  throw new Error("Timed out: " + label);
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

let sequence = 0;
async function cdp(method, params) {
  const id = ++sequence;
  const controller = new AbortController();
  const onResponse = (event) => {
    const message = JSON.parse(event.data);
    if (message.id === id) controller.abort(message);
  };
  socket.addEventListener("message", onResponse);
  try {
    socket.send(JSON.stringify({ id, method, params }));
    await delay(5_000, undefined, { signal: controller.signal }).catch((error) => {
      if (!controller.signal.aborted) throw error;
    });
    assert.ok(controller.signal.aborted, "CDP timeout: " + method);
    const message = controller.signal.reason;
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    return message.result;
  } finally {
    socket.removeEventListener("message", onResponse);
  }
}

async function evaluate(expression) {
  const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function click(selector, label) {
  const point = await waitFor(() => evaluate(
    "((selector, label) => {"
    + "const el = [...document.querySelectorAll(selector)].find(e => !e.disabled && (!label || e.textContent.trim() === label));"
    + "if (!el) return; el.scrollIntoView({ block: 'center' });"
    + "const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;"
    + "if (el.contains(document.elementFromPoint(x, y))) return { x, y };"
    + "})(" + JSON.stringify(selector) + "," + JSON.stringify(label ?? null) + ")",
  ), label ?? selector);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

const enableSelector = '.live-voice-settings [role="switch"][aria-label="Enable Live voice"]';
const panel = ".live-voice-panel";
const trigger = ".live-voice-control > button";

async function openVoiceSettings() {
  await click('button[aria-label="Settings"]');
  await click(".settings-nav button", "AI");
}

async function waitForPhase(phase) {
  await waitFor(() => evaluate("document.querySelector(" + JSON.stringify(panel + " .live-voice-panel-heading") + ")?.innerText.trim().endsWith(" + JSON.stringify(phase) + ")"), phase);
}

try {
  const cert = join(scratch, "fixture.pem");
  const key = join(scratch, "fixture-key.pem");
  const config = join(scratch, "openssl.cnf");
    await writeFile(config, "[req]\ndistinguished_name = dn\n[dn]\n");
  execFileSync("openssl", ["req", "-config", config, "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=1.1.1.1", "-addext", "subjectAltName=IP:1.1.1.1,DNS:1.1.1.1"], { stdio: "pipe", windowsHide: true });
  tlsServer = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) });
  wss = new WebSocketServer({ server: tlsServer });
  const fixturePort = await listen(tlsServer);
  wss.on("connection", (ws, request) => {
    const call = { ws, frames: 0, closed: false, configured: false };
    calls.push(call);
    const send = (message) => ws.send(JSON.stringify(message));
    ws.on("close", () => { call.closed = true; });
    try {
      assert.match(request.url, /^\/v1\/realtime\?model=/);
      assert.equal(request.headers.authorization, "Bearer " + fixtureKey);
      send({ type: "session.created" });
    } catch (error) { fixtureFailure = error; }
    ws.on("message", (data) => {
      try {
        const { type, session, audio } = JSON.parse(data);
        if (type === "session.update") {
          assert.deepEqual(session.audio.input.format, { type: "audio/pcm", rate: 24000 });
          assert.deepEqual(session.tools ?? [], []);
          call.configured = true;
          send({ type: "session.updated", session });
          setTimeout(() => {
            if (!call.closed) send({ type: "response.output_audio_transcript.done", item_id: "item-fixture", transcript });
          }, 250);
        } else if (type === "input_audio_buffer.append") {
          assert.ok(call.configured);
          const frameBytes = Buffer.from(audio, "base64").length;
          assert.ok(frameBytes > 0 && frameBytes <= 960 && frameBytes % 2 === 0, "valid bounded 24 kHz PCM16 frame");
          ++call.frames;
        }
      } catch (error) { fixtureFailure = error; }
    });
  });
  proxy = createServer((_req, res) => res.writeHead(403).end());
  proxy.on("connect", (request, client, head) => {
    if (request.url !== authority) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const peer = connect(fixturePort, "127.0.0.1");
    const close = () => { client.destroy(); peer.destroy(); tunnels.delete(close); };
    tunnels.add(close);
    for (const conn of [client, peer]) { conn.on("error", close); conn.on("close", close); }
    peer.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) peer.write(head);
      client.pipe(peer).pipe(client);
    });
  });
  const proxyPort = await listen(proxy);

  await host.start();
  await host.call("workspace.set", { path: scratch });
  const { session } = await host.call("session.create", { title: "Live Voice fixture" });
  await host.call("settings.set", { language: "en", networkProxy: { mode: "custom", url: "http://127.0.0.1:" + proxyPort } });
  const { provider } = await host.call("providers.create", {
    name: providerName, vendorKey: "custom", protocol: "openai_compatible", type: "openai_compatible",
    baseUrl: "https://1.1.1.1/v1", authKind: "api_key_and_base_url", apiStyle: "chat_completions",
    defaultModelId: "fixture-realtime", secretValue: fixtureKey,
  });
  await host.stop();

  const env = { ...process.env, ASTERDESK_DATA_DIR: dataDir, ASTERDESK_HOST_BIN: hostBinary,
    ELECTRON_RENDERER_URL: "", NODE_EXTRA_CA_CERTS: cert, ASTERDESK_START_MAXIMIZED: "1", ASTERDESK_LAN_REMOTE: "0" };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(electronBinary, ["--remote-debugging-port=0", "--use-fake-device-for-media-stream",
    "--proxy-server=http://127.0.0.1:" + proxyPort,
    "--user-data-dir=" + profileDir, "."], { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] });
  childExit = once(child, "exit");
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (buf) => { output = (output + buf).slice(-6000); });
  const target = await waitFor(async () => {
    const port = output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1];
    if (!port) return;
    const response = await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(2000) });
    return (await response.json()).find((target) => target.type === "page" && target.url.includes("out/renderer/index.html") && !target.url.includes("surface="));
  }, "Electron renderer", 30_000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });

  await openVoiceSettings();
  assert.equal(await evaluate("document.querySelector(" + JSON.stringify(enableSelector) + ")?.getAttribute('aria-checked')"), "false");
  await click(enableSelector);
  await click('.live-voice-settings section:has([aria-label="Protocol profile"]) [aria-label="Provider account"]');
  await click('[role="option"]', providerName);
  await waitFor(() => evaluate("document.querySelector('.live-voice-settings section:has([aria-label=\"Protocol profile\"])')?.textContent.includes('Ready')"), "binding readiness");
  await click(".settings-back");
  await evaluate(
    "void (window.__fixtureMediaEvents = []);"
    + "window.piDesktop.on(window.piDesktop.channels.event.liveVoiceChanged, value => window.__fixtureMediaEvents.push({phase: value.phase, muted: value.muted, notice: value.notice?.code, error: value.error, release: value.mediaRelease}));"
    + "window.piDesktop.on(window.piDesktop.channels.event.liveVoiceTranscript, value => window.__fixtureMediaEvents.push({transcript: value.segment?.text, role: value.segment?.role}));"
    + "const post = MessagePort.prototype.postMessage; MessagePort.prototype.postMessage = function(message, transfer) { try { return message?.kind === 'input-pcm' ? post.call(this, message) : post.call(this, message, transfer); } catch (error) { window.__fixtureMediaEvents.push({kind: message?.kind, error: error.message}); throw error; } }; true",
  );
  await click(trigger);
  await waitForPhase("Connected");
  await waitFor(() => evaluate("document.querySelector('.live-voice-transcripts')?.textContent.includes(" + JSON.stringify(transcript) + ")"), "visible provider transcript");
  assert.equal(calls[0].frames, 0, "the microphone starts muted");
  await click(panel + " button", "End call");
  await waitForPhase("Ended");
  await waitFor(() => calls[0]?.closed, "fixture socket closed after hang-up");
  console.log("PASS Live Voice: opt-in, binding, muted microphone, transcript and hang-up");

  await click(panel + " button", "Start Live voice");
  await waitForPhase("Connected");
  await openVoiceSettings();
  await click(enableSelector);
  await waitFor(() => calls[1]?.closed, "fixture socket closed after disabling Live Voice");
  assert.equal(calls.length, 2);

  const exitTimer = setTimeout(() => child?.kill(), 5000);
  await cdp("Browser.close", {}).catch(() => child?.kill());
  await childExit;
  clearTimeout(exitTimer);
  child = null;
  await host.start();
  const { liveVoice } = await host.call("settings.get");
  assert.equal(liveVoice.enabled, false);
  assert.equal(liveVoice.bindings[0].providerId, provider.id);
  const saved = await host.call("session.get", { id: session.id });
  assert.ok(!JSON.stringify(saved).includes(transcript));
  console.log("PASS Live Voice: microphone reacquired, disabling disconnects, binding persists, transcript stays out of session");
} catch (error) {
  if (socket?.readyState === WebSocket.OPEN) {
    const state = await evaluate("[...document.querySelectorAll('.live-voice-settings, .live-voice-panel')].map(e => e.innerText)").catch(() => []);
    console.error("Live Voice UI:", state);
    console.error("Live Voice media diagnostics:", await evaluate("window.__fixtureMediaEvents").catch(() => []));
    console.error("Fixture status:", { failure: fixtureFailure?.message, calls: calls.map(({ frames, closed, configured }) => ({ frames, closed, configured })) });
  }
  console.error(output);
  throw error;
} finally {
  socket?.close();
  child?.kill();
  await childExit?.catch(() => {});
  await host.stop();
  for (const call of calls) call.ws.terminate();
  for (const close of tunnels) close();
  wss?.close();
  tlsServer?.close();
  proxy?.close();
  const target = await realpath(scratch);
  assert.equal(dirname(target).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  assert.ok(basename(target).startsWith("asterdesk-live-voice-e2e-"));
  await rm(target, { recursive: true, force: true, maxRetries: 3 });
}
