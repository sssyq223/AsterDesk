import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (path) => JSON.stringify(path.replaceAll("\\", "/"));

// Use the real draft renderer and shipped cascade: source scans cannot detect
// the baseline synthesized by an inline flexbox with an icon as its first child.
const entrySource = `
import ${modulePath(resolve(root, "src/styles/globals.css"))};
import { paintEditorValue, readEditorValue } from ${modulePath(resolve(root, "src/features/chat/composer/editor.ts"))};

const results = { rows: [] };
try {
  for (const size of [14, 20, 24]) {
    for (const title of ["在", "Plan gy"]) {
      for (const multiline of [false, true]) {
        const editor = document.createElement("div");
        editor.className = "composer-input";
        editor.contentEditable = "true";
        editor.style.cssText = "width:300px;max-height:none;font-size:" + size + "px";
        document.body.append(editor);
        const link = "[" + title + "](asterdesk://session/alignment-fixture)";
        const prefix = multiline ? "Previous line\\n" : "";
        const value = prefix + link + "，过3分钟，给这个会话发个你好。More text to wrap.";
        const removed = [];
        const paint = (draft) => paintEditorValue(editor, draft, new Map(),
          name => "Remove " + name, (source, index) => removed.push({ source, index }), () => {});
        paint(value);
        const chip = editor.querySelector(".composer-session-reference");
        const label = chip.querySelector(".composer-chip-name");
        const labelRange = document.createRange();
        labelRange.selectNodeContents(label);
        const textRange = document.createRange();
        textRange.setStart(chip.nextSibling, 0);
        textRange.setEnd(chip.nextSibling, 1);
        const labelBox = labelRange.getBoundingClientRect();
        const textBox = textRange.getBoundingClientRect();
        const box = chip.getBoundingClientRect();
        const icon = chip.querySelector(".composer-chip-icon").getBoundingClientRect();
        const remove = chip.querySelector(".composer-chip-remove");
        const removeBox = remove.getBoundingClientRect();
        const centre = bounds => (bounds.top + bounds.bottom) / 2;
        const style = getComputedStyle(label);
        const row = {
          size, title, multiline,
          textOffset: labelBox.top - textBox.top,
          iconOffset: centre(icon) - centre(box),
          removeOffset: centre(removeBox) - centre(box),
          fontSize: style.fontSize,
          lineHeight: style.lineHeight,
          editorLineHeight: getComputedStyle(editor).lineHeight,
          canonical: readEditorValue(editor) === value,
          atomic: chip.contentEditable === "false",
          wrapped: editor.getBoundingClientRect().height > parseFloat(style.lineHeight),
        };
        remove.click();
        row.removed = removed.length === 1 && removed[0].source === link && removed[0].index === prefix.length;
        paint(value);
        row.restored = readEditorValue(editor) === value;
        results.rows.push(row);
        editor.remove();
      }
    }
  }
  const attachment = document.createElement("span");
  attachment.className = "composer-chip";
  attachment.textContent = "file.txt";
  document.body.append(attachment);
  const style = getComputedStyle(attachment);
  results.attachment = { height: style.height, align: style.alignItems, vertical: style.verticalAlign };
} catch (error) {
  results.error = String(error);
}
document.getElementById("results").textContent = JSON.stringify(results);
`;

test("pasted session titles share the draft text baseline without changing attachments", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "session-reference-align-"));
  try {
    const entry = join(dir, "entry.js");
    writeFileSync(entry, entrySource);
    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [tailwindcss()],
      build: { write: false, minify: false, lib: { entry, name: "SessionReferenceAlign", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const styles = output.find(item => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof styles, "string");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>${styles}</style></head><body><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--window-size=1200,900", `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=4000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, `Missing browser measurements: ${dom.slice(-1000)}`);
    const measured = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(measured.error, undefined);
    assert.equal(measured.rows.length, 12);
    t.diagnostic(`Title offsets: ${JSON.stringify(measured.rows.map(({ size, title, multiline, textOffset }) => ({ size, title, multiline, textOffset })))}`);
    for (const row of measured.rows) {
      const label = JSON.stringify({ size: row.size, title: row.title, multiline: row.multiline });
      assert.ok(Math.abs(row.textOffset) <= 0.5, `${label}: title differs from adjacent text by ${row.textOffset}px`);
      assert.ok(Math.abs(row.iconOffset) <= 0.5, `${label}: icon must remain centred`);
      assert.ok(Math.abs(row.removeOffset) <= 0.5, `${label}: remove action must remain centred`);
      assert.equal(row.fontSize, `${row.size}px`);
      assert.equal(row.lineHeight, row.editorLineHeight);
      assert.ok(row.canonical && row.atomic && row.removed && row.restored, `${label}: draft identity and removal must survive`);
      assert.ok(row.wrapped, `${label}: fixture must exercise multiple lines`);
    }
    assert.deepEqual(measured.attachment, { height: "20px", align: "center", vertical: "middle" });
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
