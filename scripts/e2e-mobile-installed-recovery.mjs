/** Isolated real LAN server + browser user path. No Electron/user data/providers. */
import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { edgeExecutable, startEdge, newPage, until } from "../apps/desktop/test/fixtures/mobile-connection-browser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(join(tmpdir(), "asterdesk-installed-recovery-"));
let child, browser;
const pages = [];
const results = [];
let requestId = 0;
async function control(type) {
  const id = ++requestId;
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Fixture command timed out: ${type}`)); }, 10_000);
    const cleanup = () => { clearTimeout(timer); child.off("message", receive); };
    const receive = reply => {
      if (reply.requestId !== id) return;
      cleanup();
      if (reply.error) reject(new Error(reply.error)); else resolveReply(reply.result);
    };
    child.on("message", receive);
    child.send({ type, requestId: id });
  });
}
const ready = page => until(async () => (await page.snapshot()).state === "已连接", "authenticated ready state");
const click = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
async function input(page, selector, value) {
  await page.evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
}

try {
  child = fork(join(root, "apps/desktop/test/fixtures/lan-remote-browser-server.mjs"), [], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, ASTERDESK_LAN_BROWSER_SCENARIO: "recovery" },
  });
  let errors = "";
  child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-4000); });
  const address = await new Promise((resolveAddress, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Fixture startup timed out: ${errors}`)), 30_000);
    child.stdout.on("data", chunk => {
      output += chunk;
      const line = output.split("\n").find(item => item.startsWith("{"));
      if (line) { clearTimeout(timer); resolveAddress(JSON.parse(line)); }
    });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Fixture exited (${code}): ${errors}`)); });
  });
  browser = await startEdge(await edgeExecutable(), join(directory, "edge-profile"));
  let code = address.manualCode;
  // Browser-menu handoff copies a bounded transfer, never another context's cookie.
  const scannerUrl = new URL(address.url);
  scannerUrl.hostname = "127.0.0.1";
  const scanner = await newPage(browser, scannerUrl.href);
  pages.push(scanner);
  await ready(scanner);
  const handedOffUrl = await scanner.evaluate("location.href");
  assert.ok(new URL(handedOffUrl).searchParams.has("handoff"), "scanner retains a bounded browser transfer");
  assert.equal(new URL(handedOffUrl).searchParams.has("pair"), false, "reusable invitation is removed");
  const safari = await newPage(browser, handedOffUrl);
  pages.push(safari);
  await ready(safari);
  assert.equal((await safari.snapshot()).pairOpen, false, "transfer pairs without code entry");
  assert.equal(await safari.evaluate("location.search"), "", "recipient cleans the transfer URL");
  await safari.reload(); await ready(safari);
  assert.equal((await safari.snapshot()).pairOpen, false, "independent browser retains its own pairing on reload");
  const replay = await newPage(browser, handedOffUrl);
  try {
    await until(async () => (await replay.snapshot()).state === "尚未配对", "transfer cannot be replayed in another context");
    assert.ok(await replay.evaluate("document.querySelector('.connection-empty').textContent.includes('当前入口输入桌面六位短码')"));
  } finally { await replay.close(); }
  results.push({ path: "scanner-to-independent-browser", automaticTransfer: true, noReplay: true, reloadWithoutPairing: true });
  ({ code } = await control("rotate-invitation"));
  for (const transport of ["ws", "http"]) {
    const page = await newPage(browser, `http://127.0.0.1:${address.port}/`, {
      beforeLoadScript: transport === "http" ? "localStorage.setItem('asterdesk.lan.transport.v1','http')" : "",
    });
    pages.push(page);
    await until(async () => (await page.snapshot()).state === "尚未配对", "fresh browser requires its own authorization");
    await click(page, "#emptyPair");
    await input(page, "#token", code);
    await click(page, "#pairBtn");
    await ready(page);
    assert.equal(await page.evaluate("ws instanceof WebSocket"), transport === "ws", "exercise each real transport");
    await page.reload(); await ready(page);
    assert.equal((await page.snapshot()).pairOpen, false, "reload reuses authorization without a camera");
    ({ code } = await control("rotate-invitation"));
    await page.reload(); await ready(page);

    // Height lost to browser chrome/keyboard must scroll, never shrink card content.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 650, deviceScaleFactor: 1, mobile: true });
    await click(page, '#tabbar [data-goto="settings"]');
    const card = await page.evaluate(`(()=>{const card=document.querySelector('.mobile-settings-group');return {height:card.clientHeight,content:card.scrollHeight}})()`);
    assert.ok(card.height >= card.content - 1, `settings card clips controls: ${JSON.stringify(card)}`);
    await click(page, '#tabbar [data-goto="list"]');
    await until(() => page.evaluate("Boolean(document.querySelector('[data-session-id=\"browser-test-session\"]'))"), "session catalog");
    await click(page, '[data-session-id="browser-test-session"]');
    await until(() => page.evaluate("!document.querySelector('#composer').hidden"), "session attached");
    const prompt = `Installed ${transport} fixture message`;
    await input(page, "#prompt", prompt);
    await click(page, "#send");
    await until(() => page.evaluate("document.querySelector('#chat').textContent.includes('即时回复')"), "reply visible before provider completion");
    assert.equal(await page.evaluate("document.querySelector('#send').getAttribute('aria-label')"), "停止");
    await control("finish-recovery-turn");
    await until(() => page.evaluate("document.querySelector('#send').getAttribute('aria-label')==='发送'"), "completed streaming turn");
    const text = await page.evaluate("document.querySelector('#chat').textContent");
    assert.ok(text.includes(prompt));
    assert.ok(text.includes("即时回复" + "，流式内容".repeat(60)), "batching retains every delta");
    assert.equal(await page.evaluate(`Array.from(document.querySelectorAll('[aria-label="用户消息"]')).filter(node=>node.textContent.includes(${JSON.stringify(prompt)})).length`), 1, "one submitted user row");
    assert.deepEqual(page.errors, [], "no uncaught browser exception");
    results.push({ transport, paired: true, reusedAfterRotation: true, immediateReply: true, allDeltas: true, settingsUnclipped: true });
  }
  const generations = await Promise.all(pages.map(async page => (await page.snapshot()).control.generation));
  const restarted = await control("restart-listener");
  assert.equal(restarted.port, address.port);
  for (const [index, page] of pages.entries()) {
    await until(async () => {
      const snapshot = await page.snapshot();
      return snapshot.state === "已连接" && snapshot.control.generation > generations[index];
    }, "automatic recovery after same-port server restart");
    assert.equal((await page.snapshot()).pairOpen, false);
    await page.reload(); await ready(page);
    assert.equal((await page.snapshot()).pairOpen, false);
  }
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const base = execFileSync("git", ["rev-parse", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
  const dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim());
  const bundleSha256 = createHash("sha256").update(await readFile(join(root, "packages/remote-web/dist/mobile-client.js"))).digest("hex");
  const htmlSha256 = createHash("sha256").update(await (await fetch(`http://127.0.0.1:${address.port}/`)).text()).digest("hex");
  console.log(JSON.stringify({ pass: true, revision, base, dirty, bundleSha256, htmlSha256, results, restartedOnSavedPort: true, skipped: ["Physical iPhone/WebKit lifecycle and Safari/Home Screen storage behavior"] }));
} finally {
  for (const page of pages) await page.close().catch(() => {});
  await browser?.stop();
  if (child && child.exitCode === null) { const stopped = new Promise(resolveExit => child.once("exit", resolveExit)); child.kill(); await stopped; }
  await rm(directory, { recursive: true, force: true });
}
