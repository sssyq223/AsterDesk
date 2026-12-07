/** Isolated send latency and preparation ownership regression. No user data/providers. */
import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { edgeExecutable, startEdge, newPage, until } from "../apps/desktop/test/fixtures/mobile-connection-browser.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(join(tmpdir(), "asterdesk-send-latency-"));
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
    env: { ...process.env, ASTERDESK_LAN_BROWSER_SCENARIO: "latency" },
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
  for (const transport of ['ws','http']) {
  const page = await newPage(browser, `http://127.0.0.1:${address.port}/?pair=${encodeURIComponent(address.manualToken)}&mobile-diagnostics=1`, {
    beforeLoadScript: transport === 'http' ? "localStorage.setItem('asterdesk.lan.transport.v1','http')" : '',
  });
  pages.push(page); await ready(page);
  await page.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await click(page, '[data-session-id="browser-test-session"]');
  await until(() => page.evaluate("!document.querySelector('#composer').hidden"), "existing composer ready");
  const rendering = await page.evaluate(`(()=>{
    const measurements=[];
    for(let i=0;i<6;i++){const begin=performance.now();renderTranscript();measurements.push(performance.now()-begin)}
    return {historyRows:document.querySelectorAll('[data-message-id]').length,ms:measurements};
  })()`);
  console.log(JSON.stringify({transport,phase:'existing-history-render',...rendering}));
  assert.ok(rendering.historyRows >= 80, 'exercise loaded history');
  const sendTimes = await page.evaluate(`(async()=>{
    const prompt=${JSON.stringify(`Latency ${transport} fixture existing send`)};
    const oldReplies=new Set(Array.from(document.querySelectorAll('[aria-label="助手消息"]')).map(node=>node.dataset.messageId));
    const input=document.querySelector('#prompt');input.value=prompt;input.dispatchEvent(new Event('input',{bubbles:true}));
    const begin=performance.now();let firstUserMs=null,firstReplyMs=null;
    let shown;const visible=new Promise(resolve=>shown=resolve);
    const observe=()=>{const body=document.querySelector('#chat').textContent;
      if(firstUserMs===null&&body.includes(prompt))firstUserMs=performance.now()-begin;
      if(firstReplyMs===null&&Array.from(document.querySelectorAll('[aria-label="助手消息"]')).some(node=>!oldReplies.has(node.dataset.messageId)&&node.textContent.includes('即时回复'))){firstReplyMs=performance.now()-begin;shown()}};
    const observer=new MutationObserver(observe);observer.observe(document.querySelector('#chat'),{subtree:true,childList:true,characterData:true});
    const pending=document.querySelector('#send').onclick();const dispatched=performance.now();
    await pending;const receiptMs=performance.now()-begin;observe();await visible;observer.disconnect();
    return {handlerBeforeAwaitMs:dispatched-begin,receiptMs,firstUserMs,firstReplyMs};
  })()`);
  await until(() => page.evaluate("document.querySelector('#chat').textContent.includes('即时回复')"), "immediate reply displayed");
  await control('finish-recovery-turn');
  await until(() => page.evaluate("document.querySelector('#send').getAttribute('aria-label')==='发送'"), "existing turn finished");
  results.push({transport,phase:'existing-send',...sendTimes,rendering});
  console.log(JSON.stringify({transport,phase:'existing-send',...sendTimes}));
  await click(page, '#headerNewSession');
  await control('hold-next-create');
  await input(page, '#prompt', 'Latency fixture new send');
  await click(page, '#send');
  // Creation is held at the external Host boundary. A second input event and a
  // frame must still be serviceable, and local echo must not wait for the Host.
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  assert.ok(await page.evaluate("document.querySelector('#chat').textContent.includes('Latency fixture new send')"), 'new-conversation echo must appear before Host creation completes');
  await until(async () => (await control('creation-state')).pending, 'held Host creation reached');
  const held = await control('creation-state');
  await page.evaluate("document.querySelector('#send').onclick()");
  await control('release-create');
  await until(() => page.evaluate("document.querySelector('#chat').textContent.includes('即时回复')"), 'new conversation reply');
  assert.equal(await page.evaluate("Array.from(document.querySelectorAll('[aria-label=\"用户消息\"]')).filter(n=>n.textContent.includes('Latency fixture new send')).length"),1);
  await control('finish-recovery-turn');
  await until(() => page.evaluate("document.querySelector('#send').getAttribute('aria-label')==='发送'"), 'new turn finished');
  assert.equal((await control('creation-state')).creates, held.creates, 'repeat click cannot duplicate creation');
  results.push({transport,phase:'new-send',echoBeforeCreation:true,oneUserRow:true});

  await click(page, '#headerNewSession');await control('hold-next-create');
  await input(page, '#prompt', 'Creation failure draft');await click(page, '#send');
  await until(async () => (await control('creation-state')).pending, 'failed creation boundary');
  await control('reject-create');
  await until(() => page.evaluate("!document.querySelector('#send').disabled"), 'failed creation re-enables send');
  assert.equal(await page.evaluate("document.querySelector('#prompt').value"), 'Creation failure draft');
  assert.ok(await page.evaluate("document.querySelector('#chat').textContent.includes('发送失败')"));

  await click(page, '#headerNewSession');await control('hold-next-create');
  await input(page, '#prompt', 'Abandoned creation');await click(page, '#send');
  await until(async () => (await control('creation-state')).pending, 'abandoned creation boundary');
  const beforeSwitch = await control('creation-state');
  await click(page, '#headerNewSession');await input(page, '#prompt', 'Newer draft');
  await control('release-create');
  await until(() => page.evaluate("!creatingConversation"), 'stale creation settled');
  assert.equal(await page.evaluate("document.querySelector('#prompt').value"), 'Newer draft');
  assert.equal((await control('creation-state')).prompts, beforeSwitch.prompts, 'abandoned creation never sends');
  assert.equal(await page.evaluate("document.querySelector('#chat').textContent.includes('Abandoned creation')"), false);
  results.push({transport,phase:'preparation-recovery',draftAfterFailure:true,staleCreationIgnored:true});
  assert.deepEqual(page.errors,[]);
  }
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const base = execFileSync("git", ["rev-parse", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
  const dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim());
  const bundleSha256 = createHash("sha256").update(await readFile(join(root, "packages/remote-web/dist/mobile-client.js"))).digest("hex");
  const htmlSha256 = createHash("sha256").update(await (await fetch(`http://127.0.0.1:${address.port}/`)).text()).digest("hex");
  console.log(JSON.stringify({ pass: true, revision, base, dirty, bundleSha256, htmlSha256, results,  skipped: ["Physical iPhone/WebKit lifecycle and Safari/Home Screen storage behavior"] }));
} finally {
  for (const page of pages) await page.close().catch(() => {});
  await browser?.stop();
  if (child && child.exitCode === null) { const stopped = new Promise(resolveExit => child.once("exit", resolveExit)); child.kill(); await stopped; }
  await rm(directory, { recursive: true, force: true });
}
