import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

/*
  The renderer-drawn window controls sit at z-index 1100 so Electron's drag
  regions cannot steal their clicks. That band also paints its own opaque plate,
  which is what keeps scrolled page content from showing through the three
  buttons. While a dialog is open the veil (z-dialog, 40) dims every other pixel
  of the window but cannot reach that plate, so the top-right corner stayed a
  bright rectangle — one white block in an otherwise dimmed window. These
  contracts pin the fix: the plate yields to a mounted veil, the hit band and
  stacking order do not.
*/

/** Veil classes the renderer mounts while a dialog owns the window. */
const VEILS = [
  "overlay",
  "plugins-modal-backdrop",
  "plugins-sheet-layer",
  "transcript-compaction-dialog-backdrop",
];

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");

async function collectSources(dir) {
  const chunks = [];
  for (const entry of await readdir(new URL(dir, import.meta.url), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) chunks.push(await collectSources(path));
    else if (/\.(tsx|ts)$/.test(entry.name)) chunks.push(await read(path));
  }
  return chunks.join("\n");
}

test("the window-control plate yields to a mounted modal veil", async () => {
  const styles = await loadStyles();

  // The plate is a variable resolved on the band itself, so the yield rule
  // cannot lose a specificity race against the rules that re-tone the band.
  const band = styles.match(/(?:^|\n)\.window-controls \{[^}]*\}/);
  assert.ok(band, "missing the .window-controls rule");
  assert.match(
    band[0],
    /background:\s*var\(--window-controls-plate, var\(--ds-bg-primary\)\)/,
    "the band's plate must resolve through --window-controls-plate",
  );

  const dockOpen = styles.match(
    /\.app-shell:has\(> \.work-panel:not\(\.is-exiting\)\) > \.window-controls \{[^}]*\}/,
  );
  assert.ok(dockOpen, "missing the dock-open band tone");
  assert.match(
    dockOpen[0],
    /background:\s*var\(--window-controls-plate, var\(--ds-bg-dock-raised\)\)/,
    "the dock tone must keep the same yield point as the pane tone",
  );

  const yields = styles.match(/:root:has\([^{}]*\)\s*\.window-controls \{([^}]*)\}/);
  assert.ok(yields, "missing the modal-veil yield rule");
  assert.match(yields[1], /--window-controls-plate:\s*transparent/);
  for (const veil of VEILS) {
    assert.match(yields[0], new RegExp(`\\.${veil}\\b`), `yield rule must name .${veil}`);
  }
});

test("the controls stay clickable above the veil", async () => {
  const styles = await loadStyles();

  const band = styles.match(/(?:^|\n)\.window-controls \{[^}]*\}/);
  assert.match(band[0], /pointer-events:\s*auto/);

  const shellBand = styles.match(/(?:^|\n)\.app-shell > \.window-controls \{[^}]*\}/);
  assert.ok(shellBand, "missing the shell-level band layer");
  assert.match(shellBand[0], /z-index:\s*1100/, "the band must out-rank every veil");

  // The yield rule may only drop paint. Dropping the layer or the hit band
  // would either put the controls under the scrim or leave a dead corner.
  const yields = styles.match(/:root:has\([^{}]*\)\s*\.window-controls \{([^}]*)\}/);
  for (const property of ["pointer-events", "display", "visibility", "z-index", "background"]) {
    assert.doesNotMatch(
      yields[1],
      new RegExp(`${property}\\s*:`),
      `the yield rule must not restate ${property}`,
    );
  }
});

test("every veil the yield rule names is still mounted by the renderer", async () => {
  const sources = [
    await collectSources("../src"),
    // The compaction dialog lives in the shared transcript styles.
    await read("../../../packages/chat-ui/src/messages.css"),
  ].join("\n");

  for (const veil of VEILS) {
    assert.match(sources, new RegExp(`\\b${veil}\\b`), `${veil} is no longer used`);
  }
});
