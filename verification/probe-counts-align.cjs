/*
  Why does the transcript card's `+N −N` measurement not move when the
  alignment declaration is stripped? Dump the computed styles and the text
  content at each step so the cause is a reading, not a guess.

    apps/desktop/node_modules/electron/dist/electron.exe verification/probe-counts-align.cjs
*/
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.commandLine.appendSwitch("in-process-gpu");

const REPO = path.resolve(__dirname, "..");
const STYLES = path.join(REPO, "apps", "desktop", "src", "styles");
const SCRATCH = "C:/Users/LENOVO/WorkBuddy AI/2026-09-22-14-41-27/scratch/changes-card";

const read = (file) => fs.readFileSync(file, "utf8");
const shell = ["tokens.css", "base.css"].map((f) => read(path.join(STYLES, f))).join("\n");

const leftAligned = (css) =>
  css.replace(/(\.diff-count-(?:add|del)\s*\{[^}]*?)text-align: right;\s*/g, "$1");

const DUMP = (rowSelector) => {
  const pairs = [["+1", "−1"], ["+120", "−8"], ["+9", "−100"], ["+1234", "−5"]];
  const rows = [...document.querySelectorAll(rowSelector)];
  const info = (el, label) => {
    if (!el) return { label, missing: true };
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    return {
      label,
      text: JSON.stringify(el.textContent),
      display: cs.display,
      textAlign: cs.textAlign,
      justifySelf: cs.justifySelf,
      fontVariantNumeric: cs.fontVariantNumeric,
      boxLeft: Number(rect.left.toFixed(2)),
      boxRight: Number(rect.right.toFixed(2)),
      boxWidth: Number(rect.width.toFixed(2)),
      textLeft: Number(text.left.toFixed(2)),
      textRight: Number(text.right.toFixed(2)),
      textWidth: Number(text.width.toFixed(2)),
    };
  };
  const before = rows.slice(0, 2).map((row) => ({
    row: info(row, "row").boxWidth,
    counts: info(row.querySelector(".diff-counts"), "counts"),
    add: info(row.querySelector(".diff-count-add"), "add"),
  }));
  rows.forEach((row, index) => {
    const pair = pairs[index % pairs.length];
    const add = row.querySelector(".diff-count-add");
    const del = row.querySelector(".diff-count-del");
    if (add) add.textContent = pair[0];
    if (del) del.textContent = pair[1];
  });
  const after = rows.slice(0, 4).map((row) => ({
    add: info(row.querySelector(".diff-count-add"), "add"),
    del: info(row.querySelector(".diff-count-del"), "del"),
  }));
  return { rowCount: rows.length, before, after };
};

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { backgroundThrottling: false, offscreen: false },
  });
  await win.loadURL("about:blank");

  const html = read(path.join(SCRATCH, "transcript-after.html"));
  const css = shell + "\n" + read(path.join(STYLES, "messages.css"));

  for (const [label, sheet] of [["BEFORE (stripped)", leftAligned(css)], ["AFTER (live)", css]]) {
    const key = await win.webContents.insertCSS(
      `html,body{margin:0;background:#fff}
       #host{width:960px;padding:24px 0 60px;font-family:"Segoe UI",sans-serif}
       .composer-stack{width:min(100%,768px)}` + "\n" + sheet,
      { cssOrigin: "author" },
    );
    await win.webContents.executeJavaScript(
      `document.documentElement.setAttribute("data-theme","light");
       document.body.innerHTML = '<div id="host"><div class="composer-stack">' + ${JSON.stringify(html)} + '</div></div>';`,
    );
    await new Promise((r) => setTimeout(r, 250));
    const dump = await win.webContents.executeJavaScript(
      `(${DUMP.toString()})(${JSON.stringify(".transcript-completed-changes-file")})`,
    );
    console.log(`\n===== transcript ${label} =====`);
    console.log("rows:", dump.rowCount);
    console.log("-- state as rendered --");
    for (const row of dump.before) {
      console.log("  counts:", JSON.stringify(row.counts));
      console.log("  add   :", JSON.stringify(row.add));
    }
    console.log("-- after VARY writes --");
    for (const row of dump.after) {
      console.log("  add:", JSON.stringify(row.add));
      console.log("  del:", JSON.stringify(row.del));
    }
    await win.webContents.removeInsertedCSS(key);
  }

  app.quit();
});
