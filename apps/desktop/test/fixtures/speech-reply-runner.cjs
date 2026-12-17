const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const dir = process.env.PI_SPEECH_UI_TEST_DIR;
if (!dir) throw Error("An isolated fixture directory is required");
app.setPath("userData", join(dir, "profile"));
const watchdog = setTimeout(() => { console.error("Speech reply fixture timed out"); app.exit(1); }, 45_000);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // No real host, preload, profile, network or provider is used by this fixture.
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_details, callback) => callback({ cancel: true }));
  const evaluate = (source) => win.webContents.executeJavaScript(source, true);
  const wait = async (source) => {
    const deadline = Date.now() + 10_000;
    while (!await evaluate(source)) {
      if (Date.now() > deadline) throw Error(`Timed out: ${source}\n${await evaluate("document.body.innerText")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const click = async (selector, button = "left") => {
    win.focus(); win.webContents.focus();
    await wait("document.hasFocus()");
    const point = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw Error('Control not found: ' + ${JSON.stringify(selector)});
      const r = el.getBoundingClientRect(); return {x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2)};
    })()`);
    win.webContents.sendInputEvent({ type: "mouseDown", button, clickCount: 1, ...point });
    win.webContents.sendInputEvent({ type: "mouseUp", button, clickCount: 1, ...point });
  };
  const phase = (value) => wait(`window.speechFixture.snapshot().phase === ${JSON.stringify(value)}`);
  const singleIcon = async () => {
    assert.equal(await evaluate('document.querySelectorAll(".speech-reply-bar").length'), 1);
    assert.equal(await evaluate('[...document.querySelectorAll(".speech-reply-bar svg")].filter(el => getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden" && el.getBoundingClientRect().width > 0).length'), 1);
  };
  await win.loadFile(join(dir, "index.html"));
  await wait("Boolean(window.speechFixture)");
  await wait('Boolean(document.querySelector(".speech-reply-bar"))');
  assert.equal(await evaluate('Boolean(document.querySelector(".prose-chat"))'), false, "Configured reply starts as voice, not text");
  assert.deepEqual(await evaluate("window.speechFixture.requests()"), [], "Never synthesize automatically");
  await singleIcon();
  await wait('getComputedStyle(document.querySelector(".speech-reply-bar")).display === "inline-flex"');
  for (const color of ['rgb(238, 228, 255)', 'rgb(220, 245, 230)']) {
    await evaluate(`document.documentElement.style.setProperty('--appearance-user-bg', ${JSON.stringify(color)}); document.documentElement.style.setProperty('--appearance-user-fg', '#4b3c86')`);
    await wait(`getComputedStyle(document.querySelector('.speech-reply-bar')).backgroundColor === ${JSON.stringify(color)}`);
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".speech-reply-bar")).backgroundColor'), color, 'Voice follows the user bubble color');
  }
  await evaluate("document.documentElement.style.setProperty('--appearance-user-bg', 'rgb(238, 228, 255)')");
  if (process.env.PI_SPEECH_SCREENSHOT) {
    await win.webContents.insertCSS(':root { --radius-full: 9999px; --radius-round: 50%; --radius-hairline: 2px; --text-xs: 12px; --ds-bg-primary: #fff; --ds-text-primary: #1f1f24; --ds-text-secondary: #7b7b86; }');
    await wait('getComputedStyle(document.querySelector(".speech-reply-bar")).backgroundColor === "rgb(238, 228, 255)"');
    require('node:fs').writeFileSync(process.env.PI_SPEECH_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
  }

  await click(".speech-reply-bar", "right");
  await wait('document.querySelector(\'[role="menuitem"]\')?.textContent === "View text"');
  await click('[data-context-menu-item="speech-text"]');
  await wait('document.querySelector(".speech-reply-transcript")?.textContent.includes("deterministic assistant")');
  await click(".speech-reply-bar", "right");
  await wait('document.querySelector(\'[role="menuitem"]\')?.textContent === "Hide text"');
  await click('[data-context-menu-item="speech-text"]');
  await wait('!document.querySelector(".prose-chat")');

  await click(".speech-reply-bar");
  await phase("playing");
  assert.deepEqual(await evaluate("window.speechFixture.requests()"), [{ sessionId: "session-one", messageId: "reply-one" }]);
  assert.equal(await evaluate('document.querySelector(".speech-reply-bar").getAttribute("aria-label")'), "Pause playback");
  assert.equal(await evaluate('document.querySelector(".speech-reply-duration").textContent'), "1:06");
  await singleIcon();
  await evaluate("window.speechFixture.seek(17.5)");
  await click(".speech-reply-bar");
  await phase("paused");
  assert.equal(await evaluate('document.querySelector(".speech-reply-bar").getAttribute("aria-label")'), "Resume playback");
  assert.equal(await evaluate("window.speechFixture.clips()[0].paused"), true);
  await singleIcon();
  await click(".speech-reply-bar");
  await phase("playing");
  assert.deepEqual(await evaluate("window.speechFixture.clips().map(({currentTime,paused,plays}) => ({currentTime,paused,plays}))"), [{ currentTime: 17.5, paused: false, plays: 2 }]);
  assert.equal(await evaluate("window.speechFixture.requests().length"), 1, "Resume reuses the synthesized clip");
  await singleIcon();

  await evaluate("window.speechFixture.show('text')");
  await phase("idle");
  await wait('!document.querySelector(".speech-reply-bar") && Boolean(document.querySelector(".prose-chat"))');
  assert.equal(await evaluate("window.speechFixture.clips()[0].paused"), true);
  await evaluate("window.speechFixture.show('voice')");
  await click(".speech-reply-bar");
  await phase("playing");
  await evaluate("window.speechFixture.render({sessionId:'session-two'})");
  await phase("idle");
  assert.equal(await evaluate("window.speechFixture.clips().at(-1).paused"), true, "Session change stops the previous clip");
  await click(".speech-reply-bar");
  await phase("playing");
  await evaluate("window.speechFixture.unmount()");
  await phase("idle");
  assert.equal(await evaluate("window.speechFixture.clips().at(-1).paused"), true, "Unmount stops playback");

  // An IPC completion after unmount must not create a media element.
  await evaluate("window.speechFixture.render(); window.speechFixture.deferSynthesis(true)");
  await wait('Boolean(document.querySelector(".speech-reply-bar"))');
  const clipCount = await evaluate("window.speechFixture.clips().length");
  await click(".speech-reply-bar");
  await phase("loading");
  await evaluate("window.speechFixture.unmount()");
  await phase("idle");
  await evaluate("window.speechFixture.resolveSynthesis()");
  assert.equal(await evaluate("window.speechFixture.clips().length"), clipCount);
  assert.equal(await evaluate("window.speechFixture.snapshot().phase"), "idle");
  await evaluate("window.speechFixture.show('settings')");
  // Match the app reset: native dialog UA margins cannot be relied on.
  await win.webContents.insertCSS('dialog { margin: 0; }');
  await wait('[...document.querySelectorAll("button")].some(b => b.textContent === "Edit audio service" && !b.disabled)');
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Edit audio service").click()');
  await wait('Boolean(document.querySelector(\'input[aria-label="Endpoint"]\'))');
  await wait('!document.querySelector(\'input[aria-label="Endpoint"]\').disabled');
  const centered = await evaluate(`(() => {
    const r = document.querySelector('dialog').getBoundingClientRect();
    return Math.abs(r.x + r.width / 2 - innerWidth / 2) < 2 && Math.abs(r.y + r.height / 2 - innerHeight / 2) < 2;
  })()`);
  assert.equal(centered, true, "Audio dialog must remain centered under the app reset");
  assert.equal(await evaluate('document.querySelector(\'input[aria-label="API key"]\').type'), "password");
  const input = async (label, value) => evaluate(`(() => {
    const el = document.querySelector('input[aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await input("Endpoint", "https://speech.example");
  await input("API key", "fixture-key");
  await input("Model", "fixture-model");
  await wait('[...document.querySelectorAll("button")].some(b => b.textContent === "Save" && !b.disabled)');
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Save").click()');
  await wait('window.speechFixture.saves().length === 1');
  assert.deepEqual(await evaluate("window.speechFixture.saves()[0]"), { endpoint: "https://speech.example", apiKey: "fixture-key", protocol: "fish_audio", modelId: "fixture-model", voices: [] });
  await wait('document.querySelector(\'input[aria-label="API key"]\').value === ""');
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Discover voices").click()');
  await wait('[...document.querySelectorAll("article")].some(a => a.textContent.includes("Sarah"))');
  await evaluate('[...document.querySelectorAll("article button")].find(b => b.textContent === "Favorite").click()');
  await wait('window.speechFixture.saves().length === 2');
  await wait('[...document.querySelectorAll("article button")].some(b => b.textContent === "Set as default" && !b.disabled)');
  await evaluate('[...document.querySelectorAll("article button")].find(b => b.textContent === "Set as default").click()');
  await wait('window.speechFixture.saves().length === 3');
  assert.equal(await evaluate('window.speechFixture.saves()[2].voice'), '933563129e564b19a115bedd57b7406a');
  await evaluate("window.speechFixture.unmount(); window.speechFixture.render()");
  await wait('[...document.querySelectorAll("button")].some(b => b.textContent === "Edit audio service" && !b.disabled)');
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Edit audio service").click()');
  assert.equal(await evaluate('document.querySelector(\'input[aria-label="Endpoint"]\').value'), "https://speech.example");
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Remove voice reply").click()');
  await wait('window.speechFixture.saves().length === 4');
  assert.equal(await evaluate("window.speechFixture.saves()[3]"), null);
  console.log("Speech reply UI user paths passed: persisted voice, transcript menu, pause/resume, cancellation, plain text, independent Audio settings save/reload/disable");
  clearTimeout(watchdog); win.destroy(); app.exit(0);
}).catch((error) => { clearTimeout(watchdog); console.error(error); app.exit(1); });
