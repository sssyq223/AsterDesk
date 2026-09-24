/*
  Isolated geometry check for the composer queue's block scrolling.

  Renders the real ComposerStatus queue markup with the real source stylesheets
  in an offscreen Electron window, then measures the scrollport in the real
  Chromium engine. The `before` variant reproduces the previous declarations
  (170px scrollport, no snapping) so the half-row defect is demonstrated rather
  than asserted. Nothing here touches the user profile, the Host, or the queue
  data; the window is never shown.

  Run from the repository root:
    apps/desktop/node_modules/electron/dist/electron.exe verification/queue-block-scroll.cjs
*/

const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..");
const STYLES = path.join(REPO, "apps", "desktop", "src", "styles");
// Display scaling is what decides how Chromium rounds the card edge, so the
// matrix can be replayed at a forced scale factor: PI_QUEUE_SCALE=1.25 etc.
const SCALE = process.env.PI_QUEUE_SCALE || "auto";
const SUFFIX = SCALE === "auto" ? "" : `@${SCALE}x`;
const OUT = path.join(__dirname, `queue-block-scroll-results${SUFFIX}.json`);
const LOG = path.join(__dirname, `queue-block-scroll${SUFFIX}.log`);

const read = (file) => fs.readFileSync(path.join(STYLES, file), "utf8");
const baseCss = ["tokens.css", "base.css"].map(read).join("\n");
const composerCss = read("composer.css");

// Rebuild the pre-change declarations from the current source so the comparison
// stays honest even if the row geometry moves later.
function previousComposerCss() {
  const reverted = composerCss
    .replace(/[ \t]*scroll-snap-type: y mandatory;\r?\n/, "")
    .replace(/[ \t]*\/\* Snap target[\s\S]*?\*\/\r?\n[ \t]*scroll-snap-align: start;\r?\n/, "")
    .replace(
      /[ \t]*border: 0;\r?\n[ \t]*box-shadow: inset 0 0 0 1px color-mix\(in oklab, var\(--ds-text-primary\) 9%, transparent\);\r?\n/,
      "  border: 1px solid color-mix(in oklab, var(--ds-text-primary) 9%, transparent);\n",
    );
  const checks = [
    [/max-height: 170px;/.test(reverted), "before variant keeps the old 170px scrollport"],
    [/border: 1px solid/.test(reverted), "before variant restores the layout border"],
    [!/box-shadow: inset 0 0 0 1px/.test(reverted), "before variant has no inset ring"],
    [!/scroll-snap-type/.test(reverted), "before variant has no scroll-snap-type"],
    [!/scroll-snap-align/.test(reverted), "before variant has no scroll-snap-align"],
  ];
  for (const [ok, label] of checks) if (!ok) throw new Error(`before variant is not faithful: ${label}`);
  return reverted;
}

const VARIANTS = { before: baseCss + "\n" + previousComposerCss(), after: baseCss + "\n" + composerCss };

const ROW = (index) => `
      <div class="composer-queued-prompt" role="listitem" data-testid="queued-prompt" data-priority="false">
        <button type="button" class="composer-queued-prompt-action composer-queued-prompt-drag" draggable="true"><span aria-hidden="true">&#10495;</span></button>
        <span class="composer-queued-prompt-text" title="Queued message ${index}">Queued message ${index} \u2014 a long enough label to exercise ellipsis</span>
        <button type="button" class="composer-queued-prompt-action composer-queued-prompt-send-now"><svg width="14" height="14"></svg></button>
        <button type="button" class="composer-queued-prompt-action composer-queued-prompt-remove"><svg width="14" height="14"></svg></button>
        <div class="composer-queued-prompt-menu-anchor"><button type="button" class="composer-queued-prompt-action composer-queued-prompt-more"><svg width="14" height="14"></svg></button></div>
      </div>`;

// The host width is pinned so the case does not depend on the window's content
// size, which cannot be requested in this environment (`useContentSize` fails).
const shellCss = (width) => `html,body{margin:0;background:#ffffff}
#host{width:${width}px;padding:20px 0 60px;font-family:"Segoe UI",sans-serif;color:#111}
.composer-stack{width:min(100%,768px)}`;

function queueMarkup(rows) {
  return `<div id="host"><div class="composer-stack">
    <div class="composer-queued-prompts" role="list" aria-label="queued">${Array.from({ length: rows }, (_, i) => ROW(i + 1)).join("")}
      <div class="composer-queued-prompts-drop-end" data-testid="queued-prompt-drop-end" aria-hidden="true"></div>
    </div>
</div></div>`;
}

const MEASURE = () => {
  const el = document.querySelector(".composer-queued-prompts");
  const rows = [...el.querySelectorAll(".composer-queued-prompt")];
  const card = el.getBoundingClientRect();
  const cardStyle = getComputedStyle(el);
  const border = Number.parseFloat(cardStyle.borderTopWidth);
  const rowHeight = rows[0].getBoundingClientRect().height;
  const scrollTop = el.scrollTop;
  const viewport = el.clientHeight;
  const scrollHeight = el.scrollHeight;
  const maxScroll = scrollHeight - viewport;
  const top = card.top + border;
  const bottom = card.bottom - border;
  // Chromium rounds scroll offsets to whole device pixels, so at display
  // scalings where rowHeight * dpr is fractional a snap offset can sit half a
  // device pixel off a row boundary. That is the rounding limit and cannot
  // render as a visible clipped row; anything larger can.
  // The epsilon absorbs the 1/64px LayoutUnit rounding in getBoundingClientRect
  // so a cut of exactly half a device pixel is not reported as a clipped row.
  const tolerance = 0.5 / window.devicePixelRatio + 0.01;
  const visible = rows.map((row, index) => {
    const rect = row.getBoundingClientRect();
    const shown = Math.max(0, Math.min(rect.bottom, bottom) - Math.max(rect.top, top));
    return {
      index,
      height: Number(rect.height.toFixed(3)),
      visible: Number(shown.toFixed(3)),
      clipped: shown > tolerance && shown < rect.height - tolerance,
    };
  });
  const partial = visible.filter((row) => row.clipped);
  const pitch = rows.length > 1
    ? rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top
    : rowHeight;
  const remainder = scrollTop % rowHeight;
  const offsetDeviation = Math.min(remainder, rowHeight - remainder);
  return {
    rowHeight: Number(rowHeight.toFixed(3)),
    rowPitch: Number(pitch.toFixed(4)),
    offsetDeviationDevicePx: Number((offsetDeviation * window.devicePixelRatio).toFixed(4)),
    devicePixelRatio: window.devicePixelRatio,
    zoom: Math.round((window.outerWidth / window.innerWidth) * 1000) / 1000,
    cssMaxHeight: cardStyle.maxHeight,
    cssHeight: cardStyle.height,
    cssBoxSizing: cardStyle.boxSizing,
    cssBorderTop: cardStyle.borderTopWidth,
    cssBorderBottom: cardStyle.borderBottomWidth,
    offsetHeight: el.offsetHeight,
    viewport,
    scrollHeight,
    maxScroll,
    scrollTop: Number(scrollTop.toFixed(3)),
    offsetIsRowMultiple: Math.abs(scrollTop % rowHeight) < 0.01,
    scrollSnapType: cardStyle.scrollSnapType,
    scrollSnapAlign: getComputedStyle(rows[0]).scrollSnapAlign,
    rowCount: rows.length,
    clippedRows: partial.map((row) => ({ index: row.index, visible: row.visible, height: row.height })),
    clippedCount: partial.length,
    firstVisibleIndex: visible.find((row) => row.visible > 0.5)?.index ?? null,
    lastRowFullyVisible: visible.at(-1).visible >= visible.at(-1).height - tolerance,
    center: { x: card.left + card.width / 2, y: card.top + card.height / 2 },
    cardRect: { x: card.left, y: card.top, width: card.width, height: card.height },
  };
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openWindow() {
  return new BrowserWindow({ width: 1280, height: 900, show: false });
}

// This environment only tolerates one renderer, so every case reuses one
// window: swap the injected stylesheet and rebuild the markup instead of
// navigating. The stylesheets are also far past Chromium's data-URL limit.
async function scenario(win, css, width, rows, steps, keys) {
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(shellCss(width) + "\n" + css, { cssOrigin: "author" }));
  await win.webContents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme", "light");
     document.body.innerHTML = ${JSON.stringify(queueMarkup(rows))};`,
  );
  await wait(250);
  const measure = () => win.webContents.executeJavaScript(`(${MEASURE.toString()})()`);
  const out = { rows, steps: [] };
  const rest = await measure();
  out.steps.push({ step: "rest", ...rest });
  for (const step of steps) {
    // Synthetic wheel events are not delivered in this headless environment
    // (a -120 delta moves the list by 1.3px, then nothing), so snapping is
    // driven through programmatic scrolls. Chromium applies mandatory snapping
    // to any scroll operation, wheel and programmatic alike; the settled offset
    // is what this checks.
    if (step.scrollBy !== undefined) {
      await win.webContents.executeJavaScript(
        `(() => { const el = document.querySelector(".composer-queued-prompts"); el.scrollBy(0, ${step.scrollBy}); return el.scrollTop; })()`,
      );
      await wait(600);
    }
    if (step.setScrollTop !== undefined) {
      await win.webContents.executeJavaScript(
        `(() => { const el = document.querySelector(".composer-queued-prompts"); el.scrollTop = ${step.setScrollTop}; return el.scrollTop; })()`,
      );
      await wait(600);
    }
    if (step.scrollToEnd) {
      await win.webContents.executeJavaScript(
        `(() => { const el = document.querySelector(".composer-queued-prompts"); el.scrollTop = el.scrollHeight - el.clientHeight; return el.scrollTop; })()`,
      );
      await wait(600);
    }
    out.steps.push({ step: step.name, ...(await measure()) });
  }
  return out;
}

async function capture(win, variant, width, rows, keys) {
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(shellCss(width) + "\n" + VARIANTS[variant], { cssOrigin: "author" }));
  await win.webContents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme", "light");
     document.body.innerHTML = ${JSON.stringify(queueMarkup(rows))};`,
  );
  await wait(300);
  const shots = [];
  for (const [suffix, scroll] of [["rest", "el.scrollTop = 0"], ["end", "el.scrollTop = el.scrollHeight"]]) {
    await win.webContents.executeJavaScript(
      `(() => { const el = document.querySelector(".composer-queued-prompts"); ${scroll}; return el.scrollTop; })()`,
    );
    await wait(700);
    const rect = await win.webContents.executeJavaScript(
      `(() => { const r = document.querySelector(".composer-queued-prompts").getBoundingClientRect();
        return { x: r.left - 4, y: r.top - 4, width: r.width + 8, height: r.height + 8 }; })()`,
    );
    const image = await win.webContents.capturePage(rect);
    const file = path.join(__dirname, `queue-block-scroll-${variant}-${suffix}${SUFFIX}.png`);
    const png = image.toPNG();
    fs.writeFileSync(file, png);
    shots.push({ file: path.basename(file), bytes: png.length, size: image.getSize() });
  }
  return shots;
}

async function main() {
  const results = { generatedAt: new Date().toISOString(), electron: process.versions.electron, chromium: process.versions.chrome, cases: [] };
  const cases = [];
  for (const variant of ["before", "after"]) {
    for (const width of [960, 420]) {
      for (const rows of [1, 4, 5, 6, 8, 11, 25]) {
        cases.push({ variant, width, rows });
      }
    }
  }
  const win = openWindow();
  const keys = [];
  await win.loadURL("about:blank");
  for (const c of cases) {
    const run = await scenario(win, VARIANTS[c.variant], c.width, c.rows, [
      { name: "scroll-by-90", scrollBy: 90 },
      { name: "scroll-by-minus-50", scrollBy: -50 },
      { name: "scroll-by-51", scrollBy: 51 },
      { name: "programmatic-mid-row", setScrollTop: 50 },
      { name: "end", scrollToEnd: true },
    ], keys);
    results.cases.push({ ...c, ...run });
  }
  try {
    results.screenshots = [
      ...(await capture(win, "before", 960, 11, keys)),
      ...(await capture(win, "after", 960, 11, keys)),
    ];
  } catch (error) {
    results.screenshots = [{ error: String(error && error.message) }];
  }
  win.destroy();

  // Assertions: the after variant must never park on a clipped row; the before
  // variant is expected to fail them, which is what makes the fix meaningful.
  const findings = [];
  for (const c of results.cases) {
    const scrolls = c.rows > 5;
    for (const step of c.steps) {
      const label = `${c.variant} w${c.width} rows=${c.rows} ${step.step}`;
      const bad = [];
      if (Math.abs(step.rowHeight - 34) > 0.01) bad.push(`row height ${step.rowHeight}`);
      if (Math.abs(step.rowPitch - 34) > 0.01) bad.push(`row pitch ${step.rowPitch}`);
      if (step.clippedCount > 0) bad.push(`clipped rows ${JSON.stringify(step.clippedRows)}`);
      // Offsets must sit on the row grid to within half a device pixel.
      if (scrolls && step.offsetDeviationDevicePx > 0.5 + 1e-6) {
        bad.push(`offset ${step.scrollTop} is ${step.offsetDeviationDevicePx} device px off the row grid`);
      }
      if (step.step === "end" && scrolls && !step.lastRowFullyVisible) bad.push("last row not fully visible at end");
      if (c.variant === "after") {
        if (step.scrollSnapType !== "y mandatory") bad.push(`snap type ${step.scrollSnapType}`);
        const expectedViewport = Math.min(c.rows, 5) * step.rowHeight;
        if (Math.abs(step.viewport - expectedViewport) > 0.01) bad.push(`scrollport ${step.viewport} is not ${expectedViewport}`);
        if (Math.abs(step.scrollHeight % step.rowHeight) > 0.01) bad.push(`content ${step.scrollHeight} is not a row multiple`);
      }
      findings.push({ label, ok: bad.length === 0, issues: bad });
    }
  }
  results.findings = findings;

  const after = findings.filter((f) => f.label.startsWith("after"));
  const before = findings.filter((f) => f.label.startsWith("before"));
  results.summary = {
    afterTotal: after.length,
    afterPassed: after.filter((f) => f.ok).length,
    beforeTotal: before.length,
    beforePassed: before.filter((f) => f.ok).length,
  };

  const deviations = results.cases
    .filter((c) => c.variant === "after")
    .flatMap((c) => c.steps.map((s) => s.offsetDeviationDevicePx));
  results.maxOffsetDeviationDevicePx = Math.max(...deviations);
  results.devicePixelRatio = results.cases[0].steps[0].devicePixelRatio;

  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  const lines = [
    `electron ${results.electron} / chromium ${results.chromium} / devicePixelRatio ${results.devicePixelRatio}`,
    `max snap deviation: ${results.maxOffsetDeviationDevicePx} device px (row grid)` ,
    `after : ${results.summary.afterPassed}/${results.summary.afterTotal} checks clean`,
    `before: ${results.summary.beforePassed}/${results.summary.beforeTotal} checks clean`,
    "",
    "after failures:",
    ...(after.filter((f) => !f.ok).map((f) => `  ${f.label} -> ${f.issues.join("; ")}`)),
    "before failures (expected: reproduces the defect):",
    ...(before.filter((f) => !f.ok).slice(0, 12).map((f) => `  ${f.label} -> ${f.issues.join("; ")}`)),
  ];
  fs.writeFileSync(LOG, lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  app.exit(results.summary.afterPassed === results.summary.afterTotal ? 0 : 1);
}

// Headless geometry only: no GPU, no sandbox. This environment's GPU process
// exits on startup, which otherwise takes the renderer down with it.
app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.commandLine.appendSwitch("in-process-gpu");
if (SCALE !== "auto") app.commandLine.appendSwitch("force-device-scale-factor", SCALE);
app.whenReady().then(() =>
  main().catch((error) => {
    console.error(error);
    app.exit(2);
  }),
);
