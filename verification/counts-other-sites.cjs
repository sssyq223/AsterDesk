/*
  Do the *other* places that print `+N −N` line their digits up across rows, the
  way the two file-changes cards now do?

  The changes cards pin the two counts into their own grid columns and
  right-align them. Three other surfaces print the same pair through the base
  `.diff-counts` (an `inline-flex` pair) with `margin-left: auto`, so the whole
  pair is right-anchored as one block. That aligns the *delete* digits (they sit
  at the block's right edge) but leaves the *add* digits wherever the delete's
  width puts them — and the JSX renders each count conditionally, so a row with
  only `+N` puts `+N` flush right while a `+N −N` row pushes it left.

  This measures the glyph right edges with a Range (a box cannot see where its
  own text sits), so the answer is a spread across rows rather than an opinion.

  Each site is measured twice: once with the two-column refinement stripped back
  out — so the pair falls back to the base `inline-flex` — and once live. The
  only difference between the passes is that refinement. A shared sheet-handle
  list is cleared before every measurement, and the run self-checks its own
  computed alignment, because a leaked sheet silently makes the two passes
  identical (see verification/changes-card-counts-right.cjs).

  The markup is written by hand because each row is three spans, copied from the
  JSX at the line noted per site; the stylesheets are the real ones.

    apps/desktop/node_modules/electron/dist/electron.exe verification/counts-other-sites.cjs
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
const css = ["tokens.css", "base.css", "messages.css", "work-panel.css"]
  .map((f) => read(path.join(STYLES, f)))
  .join("\n");

/* Put the two sites back to a plain right-anchored pair: drop the grid so they
 * fall through to `.diff-counts { display: inline-flex }`, and drop the column
 * pinning and the alignment declaration. Nothing else differs between the two
 * passes. */
const SITE = "(?:review-change-card-counts|tool-row-diff-counts)";
const inlinePair = (sheet) =>
  sheet
    .replace(new RegExp(`(\\.${SITE}\\.diff-counts\\s*\\{[^}]*?)display: grid;\\s*`, "g"), "$1")
    .replace(
      new RegExp(`(\\.${SITE}\\.diff-counts\\s*\\{[^}]*?)grid-template-columns:[^;]*;\\s*`, "g"),
      "$1",
    )
    .replace(
      new RegExp(
        `(\\.${SITE}\\.diff-counts\\s*>\\s*\\.diff-count-(?:add|del)\\s*\\{[^}]*?)grid-column: \\d;\\s*`,
        "g",
      ),
      "$1",
    )
    .replace(
      new RegExp(
        `(\\.${SITE}\\.diff-counts\\s*>\\s*\\.diff-count-(?:add|del)\\s*\\{[^}]*?)text-align: right;\\s*`,
        "g",
      ),
      "$1",
    );

/* The same five shapes in every list: three two-count rows of widening digits,
 * then the two single-count rows the JSX's conditional children produce. */
const COUNTS = [
  ["+1", "−1"],
  ["+120", "−8"],
  ["+9", "−100"],
  ["+1234", null],
  [null, "−5"],
];

const counts = (pair, extra) => {
  const [add, del] = pair;
  return (
    `<span class="${extra} diff-counts">` +
    (add ? `<span class="diff-count-add">${add}</span>` : "") +
    (del ? `<span class="diff-count-del">${del}</span>` : "") +
    "</span>"
  );
};

const SITES = {
  /* ReviewChangeCard.tsx:192-229 — `section.review-change-card` wrapping
   * `button.review-change-card-header`; the counts are its last child. */
  "review-change-card": {
    row: ".review-change-card",
    counts: ".review-change-card-counts",
    html: COUNTS.map(
      (pair, i) =>
        `<section class="review-change-card" data-status="modified">` +
        `<button type="button" class="review-change-card-header">` +
        `<span class="review-change-card-caret">›</span>` +
        `<span class="review-change-card-mark is-modified">M</span>` +
        `<span class="review-change-card-path">apps/desktop/src/file-${i}.tsx</span>` +
        counts(pair, "review-change-card-counts") +
        "</button></section>",
    ).join(""),
  },
  /* ToolRow.tsx:404-503 — the counts render in the branch whose head is wrapped
   * in `div.tool-row-head` (the `runHead` branch renders no counts). For a
   * result head that wrapper is `display: block; width: 100%` and the button
   * inside it is `width: calc(100% + 8px)`, so the wrapper is layout-neutral
   * here — but it is in the fixture so the measurement runs on the real shape. */
  "tool-row": {
    row: ".tool-row",
    counts: ".tool-row-diff-counts",
    html: COUNTS.map(
      (pair, i) =>
        `<div class="tool-row">` +
        `<div class="tool-row-head is-result">` +
        `<button type="button" class="tool-row-header">` +
        `<span class="tool-row-icon">•</span>` +
        `<span class="tool-row-name">Edit</span>` +
        `<span class="tool-row-summary">src/file-${i}.tsx</span>` +
        counts(pair, "tool-row-diff-counts") +
        "</button></div></div>",
    ).join(""),
  },
  /* ReviewTab.tsx:30-33 — one toolbar total, so there is no second row for it
   * to line up against; measured only to record where it lands and that it is
   * left untouched by this change. */
  "review-toolbar": {
    row: ".review-toolbar-counts",
    counts: ".review-toolbar-counts",
    single: true,
    html:
      `<div class="review-toolbar">` +
      counts(["+171", "−22"], "review-toolbar-counts") +
      "</div>",
  },
};

const MEASURE = ({ row, counts: countsSel }) => {
  const textRect = (el) => {
    if (!el) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    return rect.width || rect.height ? rect : null;
  };
  const rows = [...document.querySelectorAll(row)];
  const boxes = rows.map((line) => line.getBoundingClientRect());
  return {
    rows: rows.map((line, index) => {
      const add = line.querySelector(".diff-count-add");
      const del = line.querySelector(".diff-count-del");
      const block = line.querySelector(countsSel) || line;
      const addText = textRect(add);
      const delText = textRect(del);
      const blockBox = block ? block.getBoundingClientRect() : null;
      const blockStyle = block ? getComputedStyle(block) : null;
      return {
        index,
        add: add ? add.textContent : null,
        del: del ? del.textContent : null,
        addText: addText ? Number(addText.right.toFixed(2)) : null,
        delText: delText ? Number(delText.right.toFixed(2)) : null,
        addBox: add ? Number(add.getBoundingClientRect().right.toFixed(2)) : null,
        blockRight: blockBox ? Number(blockBox.right.toFixed(2)) : null,
        blockWidth: blockBox ? Number(blockBox.width.toFixed(2)) : null,
        blockDisplay: blockStyle ? blockStyle.display : null,
        addAlign: add ? getComputedStyle(add).textAlign : null,
        delAlign: del ? getComputedStyle(del).textAlign : null,
      };
    }),
    band: {
      x: Math.round(Math.min(...boxes.map((b) => b.left))),
      y: Math.round(Math.min(...boxes.map((b) => b.top))),
      right: Math.round(Math.max(...boxes.map((b) => b.right))),
      bottom: Math.round(Math.max(...boxes.map((b) => b.bottom))),
    },
  };
};

const spread = (values) => {
  const present = values.filter((v) => v !== null);
  if (present.length < 2) return 0;
  return Number((Math.max(...present) - Math.min(...present)).toFixed(2));
};

const summarise = (data) => {
  const displays = [...new Set(data.rows.map((r) => r.blockDisplay))];
  return {
    rows: data.rows,
    band: data.band,
    insertedSheets: data.insertedSheets,
    displays,
    aligns: [...new Set(data.rows.flatMap((r) => [r.addAlign, r.delAlign]).filter(Boolean))],
    spread: {
      addText: spread(data.rows.map((r) => r.addText)),
      delText: spread(data.rows.map((r) => r.delText)),
      blockRight: spread(data.rows.map((r) => r.blockRight)),
      blockWidth: spread(data.rows.map((r) => r.blockWidth)),
    },
  };
};

/* A hidden window can hand back the frame before the one just laid out, so
 * capture until two consecutive PNGs are byte-identical. */
const shoot = async (win, rect, file) => {
  let previous = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const buffer = (await win.webContents.capturePage(rect)).toPNG();
    if (previous && buffer.equals(previous)) {
      fs.writeFileSync(file, buffer);
      return buffer.length;
    }
    previous = buffer;
    await new Promise((r) => setTimeout(r, 120));
  }
  fs.writeFileSync(file, previous);
  return previous.length;
};

/* The counts live at the right edge of each row, so crop the last stretch of the
 * row band: the drift is between rows and invisible at full width. A result head
 * bleeds 8px past its container (`width: calc(100% + 8px)`), so the crop runs a
 * little past the band rather than ending flush on the last digit. */
const strip = (band) => ({
  x: band.right - 180,
  y: band.y - 4,
  width: 190,
  height: band.bottom - band.y + 8,
});

async function measure(win, name, sheet, keys) {
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(
    `html,body{margin:0;background:#fff}
     #host{width:768px;padding:24px 0 60px;font-family:"Segoe UI",sans-serif}` + "\n" + sheet,
    { cssOrigin: "author" },
  ));
  await win.webContents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme","light");
     document.body.innerHTML = '<div id="host">' + ${JSON.stringify(SITES[name].html)} + '</div>';`,
  );
  await new Promise((r) => setTimeout(r, 300));
  const data = await win.webContents.executeJavaScript(
    `(${MEASURE.toString()})(${JSON.stringify({ row: SITES[name].row, counts: SITES[name].counts })})`,
  );
  data.insertedSheets = keys.length;
  return summarise(data);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { backgroundThrottling: false, offscreen: false },
  });
  await win.loadURL("about:blank");

  const out = {};
  const lines = [];
  const problems = [];
  /* One list for the whole run, so each measurement clears the previous site's
   * sheet as well as its own. */
  const keys = [];
  for (const name of Object.keys(SITES)) {
    const before = await measure(win, name, inlinePair(css), keys);
    before.shot = await shoot(win, strip(before.band), path.join(SCRATCH, `counts-${name}-before.png`));
    const after = await measure(win, name, css, keys);
    after.shot = await shoot(win, strip(after.band), path.join(SCRATCH, `counts-${name}-after.png`));
    out[name] = { before, after };

    for (const [label, data] of [["before (one right-anchored pair)", before], ["after (two columns)", after]]) {
      lines.push(
        `== ${name} ${label} (${data.rows.length} rows, display ${data.displays.join("/")},` +
          ` text-align ${data.aligns.join("/") || "—"}, sheets ${data.insertedSheets})`,
      );
      for (const r of data.rows) {
        lines.push(
          `   row${r.index} add=${String(r.add).padStart(6)} del=${String(r.del).padStart(6)}` +
            ` | addText right=${r.addText === null ? "   —  " : r.addText.toFixed(2)}` +
            ` delText right=${r.delText === null ? "   —  " : r.delText.toFixed(2)}` +
            ` | block right=${r.blockRight === null ? "—" : r.blockRight.toFixed(2)}` +
            ` width=${r.blockWidth === null ? "—" : r.blockWidth.toFixed(2)}`,
        );
      }
      lines.push(
        `   spread: addText=${data.spread.addText} delText=${data.spread.delText}` +
          `  (block right=${data.spread.blockRight} width=${data.spread.blockWidth})`,
      );
      lines.push(
        `   crop: scratch/changes-card/counts-${name}-${label.startsWith("before") ? "before" : "after"}.png (${data.shot} bytes)`,
      );
      lines.push("");
    }

    const expect = (ok, what) => {
      if (!ok) problems.push(`${name}: ${what}`);
    };
    expect(after.insertedSheets === 1, `${after.insertedSheets} sheets in the document during measurement`);
    if (SITES[name].single) {
      /* A lone total has no second row to line up against, so this change leaves
       * it on the base pair on purpose. */
      expect(after.displays.includes("flex"), `${name} should be left on the base pair`);
      lines.push(`${name}: single instance — no cross-row alignment to test, left on the base pair on purpose.`);
      lines.push("");
      continue;
    }
    /* As a flex item the block is blockified, so the base pair reports `flex`
     * even though `.diff-counts` says `inline-flex`. */
    expect(before.displays.includes("flex"), `before pass is not the plain pair (${before.displays.join("/")})`);
    expect(after.displays.includes("grid"), `after pass did not become a grid (${after.displays.join("/")})`);
    expect(after.spread.delText === 0, `after pass delete digits still ragged by ${after.spread.delText}`);
    expect(before.spread.addText > 0, "before pass add digits already aligned — the fixture cannot show the defect");
    expect(after.spread.addText === 0, `after pass add digits still ragged by ${after.spread.addText}`);
  }

  const verdict = problems.length
    ? `INVALID — the harness, not the stylesheet, is suspect:\n  - ${problems.join("\n  - ")}`
    : "OK — both list surfaces: the add digits drift when the pair is one right-anchored block, and end on one x once the pair has two columns.";
  out.verdict = verdict;
  lines.push(verdict, "");
  fs.writeFileSync(path.join(__dirname, "counts-other-sites.json"), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(__dirname, "counts-other-sites.log"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  app.quit();
});
