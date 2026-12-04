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
const browser =
  process.env.ASTERDESK_TEST_BROWSER ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (value) => JSON.stringify(value.replaceAll("\\", "/"));

/**
 * A missing worktree keeps a warn ring in front of its name, and that ring has
 * to sit on the label's optical centre rather than ride high over it.
 *
 * The row aligns its cells on the text baseline. An inline SVG is a replaced
 * element, so its baseline is its own bottom edge: the 13px glyph box rested
 * on the text baseline and its centre landed 3.2px above the label's ink
 * centre. That reads as a mark floating above the word instead of labelling
 * it.
 *
 * A source-scan assertion cannot catch this. Both `align-items: baseline` and
 * `align-self: center` parse identically and only the resolved geometry shows
 * where the ring landed, so this measures the shipped stylesheet in a browser.
 */

const NAMES = ["wallpaper-tint-floor", "fix/sidebar-marquee", "release-v0.17.1"];

const ENTRY = `
import ${modulePath(resolve(root, "src/styles/globals.css"))};

const NAMES = ${JSON.stringify(NAMES)};

const host = document.createElement("div");
host.className = "composer-worktree-popover";
host.style.cssText =
  "position:fixed;left:20px;top:20px;width:340px;display:block;" +
  "opacity:1;visibility:visible;transform:none;";
host.innerHTML =
  '<ul class="composer-worktree-list" style="max-height:none;overflow:visible">' +
  NAMES.map((name) =>
    '<li class="composer-worktree-row">' +
    '<span class="composer-worktree-row-name is-broken">' +
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="9"/><path d="M12 7.8v4.6"/>' +
    '<circle cx="12" cy="15.9" r=".75" fill="currentColor" stroke="none"/></svg>' +
    '<span class="composer-worktree-row-label">' + name + "</span></span>" +
    '<span class="diff-count-add">+259</span>' +
    '<span class="diff-count-del">\\u221237</span></li>',
  ).join("") +
  "</ul>";
document.body.appendChild(host);

const rows = [];
try {
  const canvas = document.createElement("canvas").getContext("2d");
  for (const row of host.querySelectorAll(".composer-worktree-row")) {
    const glyph = row.querySelector("svg");
    const label = row.querySelector(".composer-worktree-row-label");
    const style = getComputedStyle(label);
    canvas.font =
      style.fontStyle + " " + style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
    const metrics = canvas.measureText(label.textContent);

    // Baseline of the text run, from the half-leading model of the line box.
    const box = label.getBoundingClientRect();
    const lineHeight = Number.parseFloat(style.lineHeight);
    const baseline =
      box.top +
      (lineHeight - (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent)) / 2 +
      metrics.fontBoundingBoxAscent;
    // Centre of where the glyphs actually paint, not the centre of the box.
    const inkCentre = baseline - (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;

    const glyphBox = glyph.getBoundingClientRect();
    rows.push({
      name: label.textContent,
      inkCentre: Number(inkCentre.toFixed(2)),
      glyphCentre: Number(((glyphBox.top + glyphBox.bottom) / 2).toFixed(2)),
      delta: Number((((glyphBox.top + glyphBox.bottom) / 2) - inkCentre).toFixed(2)),
      glyphSize: [glyphBox.width, glyphBox.height].map((value) => Number(value.toFixed(2))),
    });
  }
} catch (error) {
  rows.push({ error: String(error) });
}
document.getElementById("results").textContent = JSON.stringify(rows);
`;

test(
  "a broken worktree's warn ring sits on the label's optical centre",
  {
    skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
    timeout: 90000,
  },
  async (t) => {
    const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
    const dir = mkdtempSync(join(scratch, "worktree-row-glyph-"));
    try {
      const entry = join(dir, "entry.js");
      writeFileSync(entry, ENTRY);

      const bundle = await build({
        configFile: false,
        root,
        logLevel: "silent",
        plugins: [tailwindcss()],
        build: { write: false, minify: false, lib: { entry, name: "WorktreeRowGlyph", formats: ["iife"] } },
      });
      const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
      const script = output.find((item) => item.type === "chunk").code;
      const styles = output.find(
        (item) => item.type === "asset" && item.fileName.endsWith(".css"),
      )?.source;
      assert.equal(typeof styles, "string", "production stylesheet bundle must be present");

      const page = join(dir, "test.html");
      writeFileSync(
        page,
        `<!doctype html><html><head><meta charset="utf-8">\n<style>${styles}</style></head><body><pre id="results"></pre>\n<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`,
      );

      const dom = execFileSync(
        browser,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--disable-background-networking",
          "--window-size=1200,900",
          `--user-data-dir=${join(dir, "profile")}`,
          "--virtual-time-budget=4000",
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        {
          encoding: "utf8",
          timeout: 60000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
      assert.ok(raw, `worktree row glyph results missing: ${dom.slice(-1200)}`);
      const measured = JSON.parse(
        raw
          .replaceAll("&quot;", '"')
          .replaceAll("&gt;", ">")
          .replaceAll("&lt;", "<")
          .replaceAll("&amp;", "&"),
      );
      assert.equal(measured.error, undefined, `render failed: ${measured.error}`);
      assert.equal(measured.length, NAMES.length, "every row must produce a measurement");
      t.diagnostic(`measured glyph offsets: ${JSON.stringify(measured)}`);

      for (const row of measured) {
        // The ring must not regress to hanging off its own bottom edge: that
        // was a 3.2px lift. Descenders move a name's ink centre by ~1px, so
        // the bound allows one pixel either way and nothing more.
        assert.ok(
          Math.abs(row.delta) <= 1.2,
          `${row.name}: warn ring is off the label's centre by ${row.delta}px`,
        );
        // The glyph keeps its full box; a squeezed icon reads as a clipped one.
        assert.deepEqual(row.glyphSize, [13, 13], `${row.name}: the warn ring must not compress`);
      }
    } finally {
      assert.ok(resolve(dir).startsWith(scratch + sep));
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);
