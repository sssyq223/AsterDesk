/*
  Isolated column-alignment check for the composer file-changes card.

  Loads real ComposerChangesSummary markup (produced by
  apps/desktop/test/tools/changes-card-render.mjs from the real component) with
  the real source stylesheets in an offscreen Electron window, then measures
  where the right-hand cells sit in every row. Nothing here touches the user
  profile or any session data.

    apps/desktop/node_modules/electron/dist/electron.exe verification/changes-card-columns.cjs

  Variants are read from scratch/changes-card/: `before` (the markup as it was,
  measured against the composer.css snapshot taken before the change) and
  `after`, each in the collapsed (`-collapsed`, three rows plus "show more") and
  expanded (every row shape) list states.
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
/* Both file-changes cards share one row shape, so one measurement covers them.
 * The transcript card's `before` uses the current markup with the baseline
 * stylesheet: its whole block used to be nested inside `.message-error`, so the
 * card rendered unstyled and its row markup never got the flex layout at all.
 * The composer card's `before` is the baseline for the row shape both cards
 * share. */
const VARIANTS = [
  { name: "before", card: "composer", sheet: "before" },
  { name: "before-collapsed", card: "composer", sheet: "before" },
  { name: "after", card: "composer", sheet: "after" },
  { name: "after-collapsed", card: "composer", sheet: "after" },
  { name: "transcript-before", card: "transcript", sheet: "before" },
  { name: "transcript-after", card: "transcript", sheet: "after" },
  { name: "transcript-after-collapsed", card: "transcript", sheet: "after" },
];
const SELECTORS = {
  composer: {
    card: ".composer-changes-summary",
    list: ".composer-changes-files",
    row: ".composer-changes-file",
    path: ".composer-changes-path",
    scope: ".composer-changes-scope, .composer-changes-binary",
  },
  transcript: {
    card: ".transcript-completed-changes",
    list: ".transcript-completed-changes-files",
    row: ".transcript-completed-changes-file",
    path: ".transcript-completed-changes-path",
    scope: ".transcript-completed-changes-scope, .composer-changes-binary",
  },
};
const read = (file) => fs.readFileSync(file, "utf8");
const shell = ["tokens.css", "base.css"].map((file) => read(path.join(STYLES, file))).join("\n");
/* Each variant is measured against the stylesheet it shipped with: the baseline
 * snapshot for "before", the live source for "after". The transcript card lives
 * in messages.css, which the composer card also needs for the classes both cards
 * share, so the card's own sheet is appended last and wins on equal specificity. */
const sheet = (variant) => {
  const name = variant.card === "transcript" ? "messages" : "composer";
  const live = read(path.join(STYLES, `${name}.css`));
  const snapshot = path.join(SCRATCH, `${name}.before.css`);
  const active = variant.sheet === "before" && fs.existsSync(snapshot) ? read(snapshot) : live;
  const shared = name === "messages" ? "" : read(path.join(STYLES, "messages.css"));
  return [shell, shared, active].filter(Boolean).join("\n");
};

const MEASURE = (selectors) => {
  const card = document.querySelector(selectors.card);
  const cardRect = card.getBoundingClientRect();
  const rows = [...card.querySelectorAll(selectors.row)].map((row, index) => {
    const at = (selector) => {
      const node = row.querySelector(selector);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {
        left: Number((rect.left - cardRect.left).toFixed(2)),
        right: Number((rect.right - cardRect.left).toFixed(2)),
      };
    };
    // The scope cell wraps both labels; the baseline markup had them bare, so
    // the combined selector measures both variants.
    const path = at(selectors.path);
    const scope = at(selectors.scope);
    const add = at(".diff-count-add");
    const del = at(".diff-count-del");
    const dash = at(".composer-changes-incomplete");
    // `.diff-counts` has no padding of its own, so the add/delete pair spans it.
    const counts = add && del ? { left: add.left, right: del.right } : null;
    const cells = [path, scope, add, del].filter(Boolean);
    return {
      index,
      label: (row.querySelector(selectors.path)?.textContent ?? "").split("\\").at(-1),
      path,
      rowRight: cells.length ? Math.max(...cells.map((cell) => cell.right)) : null,
      scope,
      counts,
      add,
      del,
      dash,
    };
  });
  return {
    devicePixelRatio: window.devicePixelRatio,
    cardWidth: Number(cardRect.width.toFixed(2)),
    listDisplay: getComputedStyle(card.querySelector(selectors.list)).display,
    rowDisplay: getComputedStyle(rows.length ? card.querySelector(selectors.row) : card).display,
    rows,
  };
};

function spread(values) {
  const present = values.filter((value) => value !== null);
  if (present.length < 2) return 0;
  return Number((Math.max(...present) - Math.min(...present)).toFixed(2));
}

async function run(win, variant, keys) {
  const html = fs.readFileSync(path.join(SCRATCH, `${variant.name}.html`), "utf8");
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(
    `html,body{margin:0;background:#fff}
     #host{width:960px;padding:24px 0 60px;font-family:"Segoe UI",sans-serif}
     .composer-stack{width:min(100%,768px)}` + "\n" + sheet(variant),
    { cssOrigin: "author" },
  ));
  await win.webContents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme","light");
     document.body.innerHTML = '<div id="host"><div class="composer-stack">' + ${JSON.stringify(html)} + '</div></div>';`,
  );
  await new Promise((r) => setTimeout(r, 400));
  const measured = await win.webContents.executeJavaScript(
    `(${MEASURE.toString()})(${JSON.stringify(SELECTORS[variant.card])})`,
  );

  const shot = async (suffix) => {
    const rect = await win.webContents.executeJavaScript(
      `(() => { const r = document.querySelector(${JSON.stringify(variant.card === "transcript"
        ? ".transcript-completed-changes" : ".composer-changes-summary")}).getBoundingClientRect();
        return { x: r.left - 4, y: r.top - 4, width: r.width + 8, height: r.height + 8 }; })()`,
    );
    const image = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(SCRATCH, `${variant.name}${suffix}.png`), image.toPNG());
  };
  await shot("");
  /* The list caps its height, so a shot of the real card can hide its last row.
   * Measurements above are taken before this, on the untouched stylesheet. */
  await win.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(SELECTORS[variant.card].list)}).style.maxHeight = "none";`,
  );
  await new Promise((r) => setTimeout(r, 150));
  await shot("-full");

  measured.dashRows = measured.rows.filter((row) => row.dash).map((row) => row.index);
  measured.spread = {
    scopeLeft: spread(measured.rows.map((row) => row.scope?.left ?? null)),
    scopeRight: spread(measured.rows.map((row) => row.scope?.right ?? null)),
    countsLeft: spread(measured.rows.map((row) => row.counts?.left ?? null)),
    addLeft: spread(measured.rows.map((row) => row.add?.left ?? null)),
    addRight: spread(measured.rows.map((row) => row.add?.right ?? null)),
    delLeft: spread(measured.rows.map((row) => row.del?.left ?? null)),
    delRight: spread(measured.rows.map((row) => row.del?.right ?? null)),
  };
  /* Columns are lined up when every cell that shares a column also shares its
   * leading edge. The scope column's trailing edge may legitimately differ: a
   * row can carry two scope labels. */
  measured.columnsAligned =
    measured.spread.scopeLeft === 0 &&
    measured.spread.addLeft === 0 &&
    measured.spread.delLeft === 0 &&
    measured.spread.delRight === 0 &&
    measured.dashRows.length === 0;
  return measured;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1280, height: 900, show: false });
  const keys = [];
  await win.loadURL("about:blank");
  const results = {};
  for (const variant of VARIANTS) {
    if (!fs.existsSync(path.join(SCRATCH, `${variant.name}.html`))) continue;
    results[variant.name] = await run(win, variant, keys);
  }
  win.destroy();
  const out = path.join(__dirname, "changes-card-columns.json");
  fs.writeFileSync(out, JSON.stringify(results, null, 2));

  const lines = [];
  for (const [variant, data] of Object.entries(results)) {
    lines.push(`== ${variant} (card ${data.cardWidth}px, list display ${data.listDisplay}, row display ${data.rowDisplay})`);
    for (const row of data.rows) {
      lines.push(
        `  ${String(row.index).padStart(2)} ${String(row.label).padEnd(22)} ` +
        `scope[${row.scope ? `${row.scope.left}..${row.scope.right}` : "-"}] ` +
        `counts[${row.counts ? row.counts.left : "-"}] ` +
        `add[${row.add ? `${row.add.left}..${row.add.right}` : "-"}] ` +
        `del[${row.del ? `${row.del.left}..${row.del.right}` : "-"}] ` +
        `dash=${row.dash ? "yes" : "no"}`,
      );
    }
    lines.push(`  column spread (max-min across rows): ${JSON.stringify(data.spread)}`);
    lines.push(`  rows showing the trailing dash: ${JSON.stringify(data.dashRows)}`);
    lines.push(`  columns aligned: ${data.columnsAligned ? "yes" : "no"}`);
    lines.push("");
  }
  fs.writeFileSync(path.join(__dirname, "changes-card-columns.log"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  app.exit(0);
});
