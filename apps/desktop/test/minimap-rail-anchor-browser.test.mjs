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
 * The conversation minimap rail marks where you are in the transcript, and it
 * has to read as belonging to the divider between the sidebar and the
 * conversation.
 *
 * It used to hang off the capped, centred text column instead. At any pane
 * wider than the cap the column starts far in from the divider, so the dashes
 * ended up immediately beside the first character of the prose: the stack
 * looked like a decoration of the text and the long empty gutter next to the
 * divider read as broken layout.
 *
 * This measures real geometry, because a source-scan assertion cannot tell the
 * difference between a rule that parses and a rule that lands where a reader
 * expects it.
 */
test("minimap rail hangs off the pane edge and never covers the prose", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async (t) => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "minimap-rail-"));
  try {
    const entry = join(dir, "entry.js");
    writeFileSync(
      entry,
      `
import ${modulePath(join(root, "src/styles/globals.css"))};

const CAP = 710;

function mount(paneWidth, id) {
  const surface = document.createElement("div");
  surface.className = "chat-surface";
  surface.id = id;
  surface.style.cssText =
    "position:relative;display:flex;flex-direction:column;width:" + paneWidth + "px";
  surface.style.setProperty("--chat-content-max-width", CAP + "px");
  surface.innerHTML = [
    '<div class="session-panes"><div class="session-pane"><div class="thread-wrap">',
    '<div class="minimap-rail">',
    '<span class="minimap-marker user"></span>',
    '<span class="minimap-marker assistant"></span>',
    '<span class="minimap-marker history"></span>',
    "</div>",
    '<div class="thread-scroll"><div class="thread-content">',
    '<p class="probe-text">探针文字用于测量正文列的第一列字符位置</p>',
    "</div></div>",
    "</div></div></div>",
  ].join("");
  document.getElementById("root").appendChild(surface);
  return surface;
}

function measure(id) {
  const surface = document.getElementById(id);
  const wrap = surface.querySelector(".thread-wrap");
  const rail = surface.querySelector(".minimap-rail");
  const marker = surface.querySelector(".minimap-marker");
  const text = surface.querySelector(".probe-text");

  const wrapRect = wrap.getBoundingClientRect();
  const railRect = rail.getBoundingClientRect();
  const markerRect = marker.getBoundingClientRect();
  const textRect = text.getBoundingClientRect();
  // The marker is a flex row with a start-aligned ::before, so the dash begins
  // at the marker's own left edge and is as wide as the computed pseudo width.
  const dashWidth = Number.parseFloat(getComputedStyle(marker, "::before").width) || 0;

  return {
    paneLeft: wrapRect.left,
    paneWidth: wrapRect.width,
    railLeft: railRect.left,
    railWidth: railRect.width,
    dashLeft: markerRect.left,
    dashRight: markerRect.left + dashWidth,
    dashWidth,
    textLeft: textRect.left,
    contentLeft: surface.querySelector(".thread-content").getBoundingClientRect().left,
  };
}

try {
  mount(992, "wide");
  mount(450, "narrow");
  document.getElementById("results").textContent = JSON.stringify({
    wide: measure("wide"),
    narrow: measure("narrow"),
  });
} catch (error) {
  document.getElementById("results").textContent = JSON.stringify({ error: String(error) });
}
`,
    );

    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [tailwindcss()],
      build: { write: false, minify: false, lib: { entry, name: "MinimapRail", formats: ["iife"] } },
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
      `<!doctype html><html><head><meta charset="utf-8">
<style>${styles}</style></head><body><div id="root"></div><pre id="results"></pre>
<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`,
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
    assert.ok(raw, `minimap rail results missing: ${dom.slice(-1200)}`);
    const measured = JSON.parse(
      raw
        .replaceAll("&quot;", '"')
        .replaceAll("&gt;", ">")
        .replaceAll("&lt;", "<")
        .replaceAll("&amp;", "&"),
    );
    assert.equal(measured.error, undefined, JSON.stringify(measured));
    t.diagnostic(`measured geometry: ${JSON.stringify(measured)}`);

    const near = (a, b, tolerance = 0.6) => Math.abs(a - b) <= tolerance;

    for (const [label, row] of Object.entries(measured)) {
      // The rail belongs to the pane edge, whatever the pane width is.
      assert.ok(
        near(row.railLeft, row.paneLeft),
        `${label}: rail must sit on the pane edge, was ${row.railLeft} against pane ${row.paneLeft}`,
      );
      // A marker must actually exist and be a real dash, not a zero-width ghost.
      assert.ok(row.dashWidth > 0, `${label}: the marker dash must have width`);
      // ... and it must stop short of the first character of prose.
      assert.ok(
        row.dashRight < row.textLeft,
        `${label}: the dash must not reach the prose (dash ends ${row.dashRight}, text starts ${row.textLeft})`,
      );
    }

    // The wide pane is the case that regressed: the text column is centred 710px
    // inside a 992px pane, so it starts 141px in from the divider. The rail must
    // stay at the divider rather than follow the column in.
    const wide = measured.wide;
    assert.ok(
      wide.textLeft - wide.paneLeft > 120,
      `fixture must reproduce the wide-pane gap, column starts at +${wide.textLeft - wide.paneLeft}`,
    );
    assert.ok(
      Math.abs(wide.railLeft - wide.contentLeft) > 100,
      "the rail must not be parked on the capped column edge",
    );
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
