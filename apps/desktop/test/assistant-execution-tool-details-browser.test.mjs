import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

// Fresh headless profile and file fixture only; never attach to a running Desktop.
test("execution tool details: actual React flow, historical recovery, session fences and keyboard", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser", timeout: 180000,
}, async t => {
  assert.ok(process.env.PI_SCRATCH_DIR);
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "execution-tool-details-"));
  let child, socket;
  try {
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      resolve: { alias: [
        { find: "@asterdesk/shared", replacement: join(root, "../../packages/shared/src/index.ts") },
        { find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") },
        { find: "react-dom/client", replacement: require.resolve("react-dom/client") },
        { find: /^react-dom$/, replacement: require.resolve("react-dom") },
        { find: /^react$/, replacement: require.resolve("react") },
      ] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: {
        entry: join(root, "test/fixtures/assistant-execution-tool-details.fixture.jsx"), name: "ExecutionToolFixture", formats: ["iife"],
      }, rollupOptions: { output: { inlineDynamicImports: true } } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const css = output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("\n");
    const html = join(directory, "index.html");
    writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    child = spawn(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-extensions", "--disable-sync", "--window-size=380,700", "--remote-debugging-port=0", `--user-data-dir=${join(directory, "profile")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    const endpoint = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("Browser debugging endpoint unavailable")), 20000);
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      let stderr = "";
      child.stderr.on("data", chunk => {
        stderr += chunk;
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
    });
    socket = new WebSocket(endpoint); await once(socket, "open");
    let nextId = 0;
    const pending = new Map();
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (request) { pending.delete(message.id); message.error ? request.reject(Error(JSON.stringify(message.error))) : request.resolve(message.result); }
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++nextId; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send("Page.enable", {}, sessionId);
    const loaded = new Promise(resolve => {
      const listener = event => { const message = JSON.parse(event.data); if (message.method === "Page.loadEventFired" && message.sessionId === sessionId) { socket.removeEventListener("message", listener); resolve(); } };
      socket.addEventListener("message", listener);
    });
    await send("Page.navigate", { url: pathToFileURL(html).href }, sessionId); await loaded;
    const evaluate = async expression => {
      const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    const result = await evaluate("window.fixtureDone");
    assert.ok(result, "fixture did not initialize");
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(result.checks.length >= 28, JSON.stringify(result));
    for (const check of result.checks) await t.test(check.message, () => assert.equal(check.pass, true));
    await send("Page.bringToFront", {}, sessionId);
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    assert.equal(await evaluate('document.querySelector("[data-message-id=wake] > button").focus(); document.activeElement.matches("[data-message-id=wake] > button")'), true);
    const expanded = () => evaluate('document.querySelector("[data-message-id=wake] > button").getAttribute("aria-expanded")');
    assert.equal(await expanded(), "false");
    const key = async (value, code, keyCode) => {
      const text = value === "Enter" ? "\r" : value === " " ? " " : undefined;
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: value, code, windowsVirtualKeyCode: keyCode, ...(text ? { text, unmodifiedText: text } : {}) }, sessionId);
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: value, code, windowsVirtualKeyCode: keyCode }, sessionId);
      await evaluate("new Promise(resolve => requestAnimationFrame(() => resolve(true)))");
    };
    await key("Enter", "Enter", 13);
    assert.equal(await expanded(), "true", "native Enter expands the focused tool heading");
    await key(" ", "Space", 32);
    assert.equal(await expanded(), "false", "native Space collapses the focused tool heading");
    await key("Escape", "Escape", 27);
    assert.equal(await evaluate("Boolean(document.querySelector('dialog'))"), false, "native Escape closes execution modal");
    await send("Browser.close");
  } finally {
    socket?.close();
    if (child && child.exitCode === null) { child.kill(); await Promise.race([once(child, "exit"), new Promise(resolve => setTimeout(resolve, 5000))]); }
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
