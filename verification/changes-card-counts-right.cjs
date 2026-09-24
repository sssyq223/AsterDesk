/*
  Are the `+N` / `−N` digits in the file-changes cards right-aligned?

  `text-align` moves the glyphs, not the cell box, so measuring the cell rects
  (as changes-card-columns.cjs does) cannot see this change at all. This script
  measures the *text* rects with a Range instead, and reports the spread of the
  right edges across rows: 0 means the digits end on one x.

  Each variant is measured twice on the same page — once with the live
  stylesheet, once with `text-align: right` stripped back out of the two count
  rules — so the before/after pair differs only by the alignment declaration.

  Every inserted sheet is tracked in one list shared by the whole run, and each
  measurement clears the list before inserting its own sheet. That matters: the
  composer's sheet embeds a copy of `messages.css`, so a sheet left behind by an
  earlier card keeps its own copy of the transcript's rules in the document and
  wins the equal-specificity tie by being inserted later. That leak is exactly
  what made an earlier run of this script report "no difference" for the
  transcript while the stylesheet was in fact correct.

  The run self-checks: the before pass must compute `text-align: start` and the
  after pass `text-align: right` on the count cells. If a sheet ever leaks
  again, the run says INVALID instead of quietly printing a flat spread.

    apps/desktop/node_modules/electron/dist/electron.exe verification/changes-card-counts-right.cjs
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

const CARDS = {
  composer: {
    html: "after.html",
    sheet: "composer",
    card: ".composer-changes-summary",
    list: ".composer-changes-files",
    row: ".composer-changes-file",
  },
  transcript: {
    html: "transcript-after.html",
    sheet: "messages",
    card: ".transcript-completed-changes",
    list: ".transcript-completed-changes-files",
    row: ".transcript-completed-changes-file",
  },
};

const read = (file) => fs.readFileSync(file, "utf8");
const shell = ["tokens.css", "base.css"].map((f) => read(path.join(STYLES, f))).join("\n");
const sheet = (card) => {
  const name = CARDS[card].sheet;
  const shared = name === "messages" ? "" : read(path.join(STYLES, "messages.css"));
  return [shell, shared, read(path.join(STYLES, `${name}.css`))].filter(Boolean).join("\n");
};
/* Put the counts back to the state this change replaced: the columns keep their
 * shared tracks, only the alignment declaration goes. */
const leftAligned = (css) =>
  css.replace(/(\.diff-count-(?:add|del)\s*\{[^}]*?)text-align: right;\s*/g, "$1");

const MEASURE = ({ card, list, row }) => {
  const node = document.querySelector(card);
  const listBox = document.querySelector(list).getBoundingClientRect();
  const cardBox = node.getBoundingClientRect();
  const style = getComputedStyle(document.querySelector(list));
  const contentRight =
    listBox.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
  const textRect = (el) => {
    if (!el) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    return rect.width || rect.height ? rect : null;
  };
  return {
    cardWidth: Number(cardBox.width.toFixed(2)),
    cardRect: {
      left: Number(cardBox.left.toFixed(2)),
      top: Number(cardBox.top.toFixed(2)),
      right: Number(cardBox.right.toFixed(2)),
      bottom: Number(cardBox.bottom.toFixed(2)),
    },
    contentRight: Number(contentRight.toFixed(2)),
    rows: [...node.querySelectorAll(row)].map((line, index) => {
      const add = line.querySelector(".diff-count-add");
      const del = line.querySelector(".diff-count-del");
      const addText = textRect(add);
      const delText = textRect(del);
      return {
        index,
        addText: addText ? addText.right : null,
        delText: delText ? delText.right : null,
        addBox: add ? add.getBoundingClientRect().right : null,
        delBox: del ? del.getBoundingClientRect().right : null,
        addAlign: add ? getComputedStyle(add).textAlign : null,
        delAlign: del ? getComputedStyle(del).textAlign : null,
      };
    }),
  };
};

/* The computed alignment the cells actually resolve to. Read back from the
 * document rather than assumed from the sheet that was inserted, so a sheet
 * left over from a previous card shows up here as the wrong value. */
const aligns = (rows) => [
  ...new Set(rows.flatMap((r) => [r.addAlign, r.delAlign]).filter(Boolean)),
];

const spread = (values) => {
  const present = values.filter((v) => v !== null);
  if (present.length < 2) return 0;
  return Number((Math.max(...present) - Math.min(...present)).toFixed(2));
};

/* The fixtures' own counts differ in width, but only by a character or two, so
 * the spread a wrong alignment produces is small enough to argue about. Write
 * one-, two-, three- and four-character counts into the rows before measuring
 * so the two passes are unambiguous. Applied in both passes, so the only thing
 * that differs between them stays the alignment declaration. */
const VARY = (rowSelector) => {
  const pairs = [["+1", "−1"], ["+120", "−8"], ["+9", "−100"], ["+1234", "−5"]];
  [...document.querySelectorAll(rowSelector)].forEach((row, index) => {
    const add = row.querySelector(".diff-count-add");
    const del = row.querySelector(".diff-count-del");
    const pair = pairs[index % pairs.length];
    if (add) add.textContent = pair[0];
    if (del) del.textContent = pair[1];
  });
};

/* `keys` is owned by the caller and spans the whole run: every measurement
 * empties it first, so no sheet from an earlier card can still be in the
 * document while this card is measured. */
async function measure(win, card, css, keys) {
  for (const key of keys.splice(0)) await win.webContents.removeInsertedCSS(key);
  keys.push(await win.webContents.insertCSS(
    `html,body{margin:0;background:#fff}
     #host{width:960px;padding:24px 0 60px;font-family:"Segoe UI",sans-serif}
     .composer-stack{width:min(100%,768px)}` + "\n" + css,
    { cssOrigin: "author" },
  ));
  const html = read(path.join(SCRATCH, CARDS[card].html));
  await win.webContents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme","light");
     document.body.innerHTML = '<div id="host"><div class="composer-stack">' + ${JSON.stringify(html)} + '</div></div>';
     (${VARY.toString()})(${JSON.stringify(CARDS[card].row)});`,
  );
  await new Promise((r) => setTimeout(r, 350));
  const result = await win.webContents.executeJavaScript(
    `(${MEASURE.toString()})(${JSON.stringify({
      card: CARDS[card].card,
      list: CARDS[card].list,
      row: CARDS[card].row,
    })})`,
  );
  result.insertedSheets = keys.length;
  result.aligns = aligns(result.rows);
  result.spread = {
    addTextRight: spread(result.rows.map((r) => r.addText)),
    delTextRight: spread(result.rows.map((r) => r.delText)),
    addBoxRight: spread(result.rows.map((r) => r.addBox)),
    delBoxRight: spread(result.rows.map((r) => r.delBox)),
  };
  return result;
}

/* A hidden window can hand back the frame before the one just laid out, so
 * capture until two consecutive PNGs are byte-identical rather than trusting a
 * single shot or a sleep. */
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

/* The counts live in the last ~150px of the card, so crop there: the ragged
 * right edge of the digits (before) against the flush one (after) is the whole
 * point, and it is invisible at full-card scale. */
const strip = (rect) => ({
  x: Math.round(rect.right - 150),
  y: Math.round(rect.top),
  width: 150,
  height: Math.round(rect.bottom - rect.top),
});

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
  /* One list for the whole run, so each measurement clears the previous card's
   * sheets as well as its own. */
  const keys = [];
  for (const card of Object.keys(CARDS)) {
    const css = sheet(card);
    const before = await measure(win, card, leftAligned(css), keys);
    before.shot = await shoot(win, strip(before.cardRect), path.join(SCRATCH, `counts-${card}-before.png`));
    const after = await measure(win, card, css, keys);
    after.shot = await shoot(win, strip(after.cardRect), path.join(SCRATCH, `counts-${card}-after.png`));
    out[card] = { before, after };
    for (const [label, data] of [["before (left-aligned)", before], ["after (right-aligned)", after]]) {
      lines.push(
        `== ${card} ${label} (card ${data.cardWidth}px, content right ${data.contentRight},` +
          ` sheets ${data.insertedSheets}, text-align ${data.aligns.join("/")})`,
      );
      for (const r of data.rows) {
        lines.push(
          `   row${r.index} addText=${r.addText === null ? "—" : r.addText.toFixed(2)}` +
            ` delText=${r.delText === null ? "—" : r.delText.toFixed(2)}` +
            ` | addBox=${r.addBox === null ? "—" : r.addBox.toFixed(2)}` +
            ` delBox=${r.delBox === null ? "—" : r.delBox.toFixed(2)}` +
            ` | align=${r.addAlign}/${r.delAlign}`,
        );
      }
      lines.push(
        `   text-right spread: add=${data.spread.addTextRight} del=${data.spread.delTextRight}` +
          `   (box-right spread: add=${data.spread.addBoxRight} del=${data.spread.delBoxRight})`,
      );
      lines.push(`   crop: scratch/changes-card/counts-${card}-${label.startsWith("before") ? "before" : "after"}.png (${data.shot} bytes)`);
      lines.push("");
    }

    const right = (set) => set.length === 1 && set[0] === "right";
    const left = (set) => !set.includes("right");
    const expect = (ok, what) => {
      if (!ok) problems.push(`${card}: ${what}`);
    };
    expect(left(before.aligns), `before pass still computes text-align ${before.aligns.join("/")}`);
    expect(right(after.aligns), `after pass computes text-align ${after.aligns.join("/")}`);
    expect(before.spread.addTextRight > 0, "before pass add digits share a right edge");
    expect(before.spread.delTextRight > 0, "before pass del digits share a right edge");
    expect(after.spread.addTextRight === 0, `after pass add digits still ragged by ${after.spread.addTextRight}`);
    expect(after.spread.delTextRight === 0, `after pass del digits still ragged by ${after.spread.delTextRight}`);
    expect(after.spread.addBoxRight === 0, "after pass add cells left their column");
    expect(after.spread.delBoxRight === 0, "after pass del cells left their column");
    expect(after.insertedSheets === 1, `${after.insertedSheets} sheets in the document during measurement`);
  }

  const verdict = problems.length
    ? `INVALID — the harness, not the stylesheet, is suspect:\n  - ${problems.join("\n  - ")}`
    : "OK — every card: digits end on one x when right-aligned, and do not when not.";
  out.verdict = verdict;
  lines.push(verdict, "");
  fs.writeFileSync(path.join(__dirname, "changes-card-counts-right.json"), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(__dirname, "changes-card-counts-right.log"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  app.quit();
});
