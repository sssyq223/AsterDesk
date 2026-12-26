import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const browser =
  process.env.ASTERDESK_TEST_BROWSER ??
  [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find(existsSync);

/**
 * Wallpaper mode has to keep reading as frosted glass over the picture.
 *
 * The sampled colour is the artwork's perimeter, which is frequently its
 * darkest band. A near-black sample used to be mixed straight into the two
 * glass formulas, so the sidebar settled at OKLCH L 0.18 and the composer at
 * L 0.23 — solid black panes. Their blur never stopped working; there was just
 * no light underneath it, and the panels lost the material look users expect
 * from a wallpaper.
 *
 * A source-scan assertion cannot catch this: the formula parses either way and
 * only the resolved colour shows the difference. So this measures the real
 * computed background of both surfaces against the shipped stylesheet.
 */

const modulePath = (value) => JSON.stringify(value.replaceAll("\\", "/"));

const pluginRoot = resolve(root, 'resources/plugins/pi.wallpaper-engine');
const manifest = JSON.parse(readFileSync(join(pluginRoot, 'manifest.json'), 'utf8'));
const theme = manifest.contributes.themes.find(item => item.id === 'glass');
assert.ok(manifest.permissions.includes('ui.theme') && theme.base === 'dark');
const wallpaperSheet = readFileSync(join(pluginRoot, theme.path), 'utf8');
const ENTRY = `
import ${modulePath(resolve(root, "src/styles/globals.css"))};

const SAMPLES = [
  { label: "near-black edge", value: "rgb(12 15 20)" },
  { label: "deep green edge", value: "rgb(16 34 24)" },
  { label: "mid grey edge", value: "rgb(96 96 96)" },
  { label: "bright edge", value: "rgb(238 242 246)" },
];

function oklchLightness(color) {
  const probe = document.createElement("div");
  probe.style.color = color;
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  // Computed colour resolves to oklab()/rgb(); read L back through color().
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = resolved;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [lr, lg, lb] = [lin(r), lin(g), lin(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

const rows = [];
try {
  const shell = document.createElement("div");
  shell.className = "app-shell";
  shell.innerHTML =
    '<div class="app-scenic-backdrop" data-active="true"></div>' +
    '<aside class="sidebar"></aside>' +
    '<div class="main-pane"><div class="chat-surface"><div class="composer-dock"><div class="composer-shell"></div></div></div></div>';
  document.body.appendChild(shell);

  const sidebar = shell.querySelector(".sidebar");
  const composer = shell.querySelector(".composer-shell");

  for (const sample of SAMPLES) {
    document.documentElement.style.setProperty("--wallpaper-dominant-color", sample.value);
    // Force a style recalculation before reading the resolved backgrounds.
    void sidebar.offsetWidth;
    rows.push({
      label: sample.label,
      nav: getComputedStyle(sidebar).backgroundColor,
      navL: oklchLightness(getComputedStyle(sidebar).backgroundColor),
      composer: getComputedStyle(composer).backgroundColor,
      composerL: oklchLightness(getComputedStyle(composer).backgroundColor),
    });
  }
  const backdrop = shell.querySelector('.app-scenic-backdrop');
  const colors = () => [sidebar, composer].map(node => getComputedStyle(node).backgroundColor);
  const alpha = color => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
  };
  const stock = colors().join();
  backdrop.dataset.active = 'false';
  const inactive = colors().join();
  document.documentElement.dataset.pluginTheme = 'plugin:${manifest.id}:${theme.id}';
  if (colors().join() !== inactive) throw new Error('Inactive wallpaper changed the UI');
  backdrop.dataset.active = 'true';
  const [nav, input] = colors().map(alpha);
  if (Math.abs(nav - 0.24) > 0.01 || nav !== input || colors()[0] !== colors()[1]) {
    throw new Error('Unexpected Wallpaper Glass opacity: ' + [nav, input]);
  }
  for (const node of [sidebar, composer]) {
    const style = getComputedStyle(node);
    if (style.backdropFilter !== 'blur(0px)' || style.backgroundImage !== 'none') {
      throw new Error('Wallpaper details must remain sharp');
    }
  }
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--wp-sidebar-transparency', '100');
  rootStyle.setProperty('--wp-sidebar-blur', '6px');
  rootStyle.setProperty('--wp-composer-transparency', '20');
  rootStyle.setProperty('--wp-composer-blur', '15px');
  const [nextNav, nextInput] = colors().map(alpha);
  if (nextNav !== 0 || Math.abs(nextInput - 0.8) > 0.01 ||
      getComputedStyle(sidebar).backdropFilter !== 'blur(6px)' ||
      getComputedStyle(composer).backdropFilter !== 'blur(15px)') {
    throw new Error('Independent live glass adjustments failed');
  }
  delete document.documentElement.dataset.pluginTheme;
  if (colors().join() !== stock) throw new Error('Stock wallpaper colors did not return');
} catch (error) {
  rows.push({ error: String(error) });
}
document.getElementById("results").textContent = JSON.stringify(rows);
`;

test("wallpaper glass keeps its material look over a near-black artwork", async () => {
  assert.ok(browser && existsSync(browser), "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser");
  const dir = mkdtempSync(join(tmpdir(), "asterdesk-wallpaper-tint-"));
  try {
    const entry = join(dir, "entry.js");
    writeFileSync(entry, ENTRY);

    const bundle = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [tailwindcss()],
      build: { write: false, minify: false, lib: { entry, name: "WallpaperTint", formats: ["iife"] } },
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
      `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">\n<style>${styles}\n${wallpaperSheet}</style></head><body><div id="results"></div>\n<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`,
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

    const raw = dom.match(/<div id="results">([^<]+)<\/div>/)?.[1];
    assert.ok(raw, `wallpaper tint results missing: ${dom.slice(-1200)}`);
    const measured = JSON.parse(
      raw
        .replaceAll("&quot;", '"')
        .replaceAll("&gt;", ">")
        .replaceAll("&lt;", "<")
        .replaceAll("&amp;", "&"),
    );
    assert.equal(measured.find(row => row.error)?.error, undefined);
    assert.equal(measured.length, 4, "every sample must produce a measurement");

    for (const row of measured) {
      // The glass must stay visibly lifted off black so the blur has something
      // to reveal. Below ~0.25 the pane reads as a solid dark plate.
      assert.ok(
        row.navL > 0.25,
        `${row.label}: sidebar glass went solid black (L ${row.navL.toFixed(3)}, ${row.nav})`,
      );
      assert.ok(
        row.composerL > 0.25,
        `${row.label}: composer glass went solid black (L ${row.composerL.toFixed(3)}, ${row.composer})`,
      );
      // It still has to be translucent glass, not an opaque plate.
      assert.match(row.nav, /\/\s*0?\.\d+\)$|rgba\(.*0\.\d+\)$/, `${row.label}: sidebar must stay translucent`);
      assert.match(
        row.composer,
        /\/\s*0?\.\d+\)$|rgba\(.*0\.\d+\)$/,
        `${row.label}: composer must stay translucent`,
      );
    }

    // A bright artwork must not be dragged down by the floor: the sampler is a
    // lower bound only, so light wallpapers keep their own lightness.
    const bright = measured.find((row) => row.label === "bright edge");
    assert.ok(
      bright.navL > 0.5,
      `bright artwork must stay light, was L ${bright.navL.toFixed(3)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

// Resolve the stylesheet path once so a moved file fails loudly instead of
// silently testing nothing.
test("the wallpaper stylesheet under test exists", () => {
  const globals = resolve(root, "src/styles/globals.css");
  assert.ok(existsSync(globals), `expected ${globals.split(sep).join("/")} to exist`);
});


test('panel sliders coalesce edits and reset independent glass values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wallpaper-panel-'));
  try {
    const page = join(dir, 'panel.html');
    const defaults = Object.fromEntries(theme.variables.map(v => [v.name, v.default]));
    const catalog = readFileSync(join(pluginRoot, 'renderer/catalog.mjs')).toString('base64');
    const panel = readFileSync(join(pluginRoot, 'renderer/index.html'), 'utf8')
      .replace('./catalog.mjs', 'data:text/javascript;base64,' + catalog)
      .replace('<script type="module">', `<script>
        const defaults = ${JSON.stringify(defaults)};
        const saves = [];
        window.pluginBridge = { on() {}, async invoke(key, value) {
          if (key === 'wallpapers.getGlass') return { glass: defaults, defaults };
          if (key === 'wallpapers.setGlass') saves.push(Object.values(value).join(','));
          return key === 'wallpapers.list' ? [] : {};
        }};
        window.addEventListener('load', () => {
          document.querySelector('#glass summary').click();
          const sliders = [...document.querySelectorAll('#glass input')];
          sliders.forEach((el, i) => {
            el.value = [55,7,82,12][i];
            el.dispatchEvent(new Event('input'));
          });
          sliders[3].dispatchEvent(new Event('change'));
          document.querySelector('#glass-reset').click();
          queueMicrotask(() => document.body.dataset.saves = saves.join('|'));
        });
      </script><script type="module">`);
    writeFileSync(page, panel);
    const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run',
      '--disable-background-networking', '--user-data-dir=' + join(dir, 'profile'),
      '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(page).href],
      { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(dom.match(/<body[^>]*data-saves="([^"]+)"/)?.[1], '55,7,82,12|76,0,76,0');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
