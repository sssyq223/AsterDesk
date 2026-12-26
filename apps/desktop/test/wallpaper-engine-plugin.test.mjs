import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { createWallpaperFileResponse, parseWallpaperByteRange } from "../electron/main/wallpaper-byte-range.ts";
import { sceneRuntimeAsset, sceneWallpaperRuntimeUrl } from "../electron/main/wallpaper-runtime.ts";
import { countWallpaperKinds, filterWallpapers, normalizeWallpaperFit } from "../resources/plugins/pi.wallpaper-engine/renderer/catalog.mjs";
import { dominantWallpaperEdgeColor } from "../src/lib/wallpaper-color.ts";

const require = createRequire(import.meta.url);
const scanner = require("../resources/plugins/pi.wallpaper-engine/scanner.cjs");
const wallpaperComponent = require("node:fs").readFileSync(new URL("../src/components/WallpaperBackground.tsx", import.meta.url), "utf8");
const baseStyles = require("node:fs").readFileSync(new URL("../src/styles/base.css", import.meta.url), "utf8");
const tokenStyles = require("node:fs").readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
const settingsStyles = require("node:fs").readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");
const chatReadabilityStyles = require("node:fs").readFileSync(new URL("../src/styles/chat-readability.css", import.meta.url), "utf8");
const messagesStyles = require("node:fs").readFileSync(new URL("../src/styles/messages.css", import.meta.url), "utf8");
const composerStyles = require("node:fs").readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");
const proseStyles = require("node:fs").readFileSync(new URL("../../../packages/chat-ui/src/prose.css", import.meta.url), "utf8");
const readabilityStyles = require("node:fs").readFileSync(new URL("../src/styles/chat-readability.css", import.meta.url), "utf8");
const wallpaperColorSource = require("node:fs").readFileSync(new URL("../src/lib/wallpaper-color.ts", import.meta.url), "utf8");
const webWallGlUpstream = JSON.parse(require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/webwallgl/.upstream.json", import.meta.url), "utf8"));
const webWallGlRuntime = require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/webwallgl/index.html", import.meta.url), "utf8");
const webWallGlRendererAsset = webWallGlUpstream.files.find((file) => /^assets\/renderer-.*\.js$/.test(file));
const webWallGlRenderer = require("node:fs").readFileSync(
  new URL(`../resources/plugins/pi.wallpaper-engine/webwallgl/${webWallGlRendererAsset}`, import.meta.url),
  "utf8",
);

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "asterdesk-wallpaper-"));
  const workshop = join(base, "steamapps", "workshop", "content", "431960");
  const image = join(workshop, "100");
  const video = join(workshop, "200");
  const broken = join(workshop, "300");
  const scene = join(workshop, "400");
  const web = join(workshop, "500");
  await mkdir(image, { recursive: true });
  await mkdir(video, { recursive: true });
  await mkdir(broken, { recursive: true });
  await mkdir(scene, { recursive: true });
  await mkdir(join(web, "page"), { recursive: true });
  await writeFile(join(image, "project.json"), JSON.stringify({ title: "Image" }));
  await writeFile(join(image, "preview.jpg"), "preview");
  await writeFile(join(image, "background.png"), "image");
  await writeFile(join(video, "project.json"), JSON.stringify({ title: "Video", type: "video", file: "main-loop.mp4" }));
  await writeFile(join(video, "preview.png"), "preview");
  await writeFile(join(video, "loop.mp4"), "video");
  await writeFile(join(video, "main-loop.mp4"), "declared video");
  await writeFile(join(broken, "project.json"), JSON.stringify({ title: "Broken" }));
  await writeFile(join(scene, "project.json"), JSON.stringify({ title: "Scene", type: "scene", preview: "Cover.GIF" }));
  await writeFile(join(scene, "Cover.GIF"), "preview");
  await writeFile(join(scene, "scene.pkg"), "scene");
  await writeFile(join(web, "project.json"), JSON.stringify({ title: "Web", type: "web", file: "page/index.html" }));
  await writeFile(join(web, "preview.webp"), "preview");
  await writeFile(join(web, "teaser.mp4"), "not the wallpaper entry");
  await writeFile(join(web, "page", "index.html"), "<main>web wallpaper</main>");
  return { base, workshop };
}

test("parses Steam libraryfolders.vdf without evaluating it", () => {
  const text = '"libraryfolders" { "0" { "path" "D:\\\\Steam" } "1" { "path" "E:\\\\Games" } }';
  assert.deepEqual(scanner.parseLibraries(text), ["D:\\Steam", "E:\\Games"]);
});

test("scans all four wallpaper types and reports unsupported projects", async () => {
  const { base } = await fixture();
  try {
    const result = scanner.scanWorkshop([base]);
    assert.deepEqual(result.entries.map((entry) => entry.kind).sort(), ["image", "scene", "video", "web"]);
    assert.equal(result.entries.find((entry) => entry.id === "100").preview, "preview.jpg");
    assert.equal(result.entries.find((entry) => entry.id === "200").media, "main-loop.mp4");
    assert.equal(result.entries.find((entry) => entry.id === "400").preview, "Cover.GIF");
    assert.equal(result.entries.find((entry) => entry.id === "500").entry, join("page", "index.html"));
    assert.match(result.diagnostics.join("\n"), /300: unsupported project/);
    const direct = scanner.scanWorkshop([dirname(result.entries[0].root)]);
    assert.deepEqual(direct.entries.map((entry) => entry.kind).sort(), ["image", "scene", "video", "web"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("parses the single byte ranges Chromium uses for video playback", () => {
  assert.deepEqual(parseWallpaperByteRange("bytes=0-99", 1_000), { start: 0, end: 99 });
  assert.deepEqual(parseWallpaperByteRange("bytes=900-", 1_000), { start: 900, end: 999 });
  assert.deepEqual(parseWallpaperByteRange("bytes=-100", 1_000), { start: 900, end: 999 });
  assert.deepEqual(parseWallpaperByteRange("bytes=900-1200", 1_000), { start: 900, end: 999 });
  assert.equal(parseWallpaperByteRange("bytes=1000-", 1_000), null);
  assert.equal(parseWallpaperByteRange("bytes=0-1,4-5", 1_000), null);
});

test("streams partial wallpaper video responses with Chromium range headers", async () => {
  const base = await mkdtemp(join(tmpdir(), "asterdesk-wallpaper-range-"));
  const video = join(base, "clip.mp4");
  try {
    await writeFile(video, Buffer.from("0123456789"));
    const partial = createWallpaperFileResponse(
      new Request("https://wallpaper.test/clip.mp4", { headers: { range: "bytes=2-5" } }),
      video,
      "video/mp4",
    );
    assert.ok(partial);
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("accept-ranges"), "bytes");
    assert.equal(partial.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(partial.headers.get("content-length"), "4");
    assert.equal(await partial.text(), "2345");

    const invalid = createWallpaperFileResponse(
      new Request("https://wallpaper.test/clip.mp4", { headers: { range: "bytes=20-" } }),
      video,
      "video/mp4",
    );
    assert.equal(invalid?.status, 416);
    assert.equal(invalid?.headers.get("content-range"), "bytes */10");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("filters all four wallpaper categories and preserves their counts", () => {
  const entries = [
    { kind: "scene" },
    { kind: "scene" },
    { kind: "video" },
    { kind: "image" },
    { kind: "web" },
  ];
  assert.deepEqual(countWallpaperKinds(entries), { scene: 2, video: 1, image: 1, web: 1 });
  assert.equal(filterWallpapers(entries, "all").length, 5);
  assert.deepEqual(filterWallpapers(entries, "video"), [{ kind: "video" }]);
});

test("normalizes wallpaper fit modes to the non-destructive contain default", () => {
  for (const fit of ["cover", "contain", "center", "stretch"]) {
    assert.equal(normalizeWallpaperFit(fit), fit);
  }
  assert.equal(normalizeWallpaperFit("unknown"), "contain");
  assert.equal(normalizeWallpaperFit(null), "contain");
});

test("accepts a selected Workshop content folder as the scan root", async () => {
  const { workshop, base } = await fixture();
  try {
    const result = scanner.scanWorkshop([workshop]);
    assert.equal(result.entries.length, 4);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("does not use D:\\steam as the only discovery path", () => {
  const source = require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/scanner.cjs", import.meta.url), "utf8");
  assert.equal(source.includes('"D:\\\\steam"'), false);
  assert.match(source, /libraryfolders\.vdf/);
  assert.match(source, /SteamPath/);
});

test("allows the host-owned wallpaper scheme for renderer image and video resources", () => {
  const html = require("node:fs").readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const policy = html.match(/Content-Security-Policy[\s\S]*?content="([^"]+)"/)?.[1] ?? "";
  assert.match(policy, /img-src[^;]*asterdesk-wallpaper:/);
  assert.match(policy, /media-src[^;]*asterdesk-wallpaper:/);
  assert.match(policy, /frame-src[^;]*asterdesk-wallpaper:/);
});

test("routes scene wallpapers through the isolated WebWallGL runtime", () => {
  const url = new URL(sceneWallpaperRuntimeUrl("pi.wallpaper-engine", "400", "contain"));
  assert.equal(url.protocol, "asterdesk-wallpaper:");
  assert.equal(url.hostname, "runtime");
  assert.equal(url.pathname, "/wallpaper-engine/scene-live/index.html");
  assert.equal(url.searchParams.get("type"), "scene");
  assert.equal(url.searchParams.get("mediaBase"), "asterdesk-wallpaper://pi.wallpaper-engine");
  assert.equal(url.searchParams.get("src"), "400");
  assert.equal(url.searchParams.get("fit"), "contain");
  assert.equal(url.searchParams.get("resources"), "native");
  assert.equal(sceneRuntimeAsset(url.pathname), "index.html");
  const rendererAsset = webWallGlUpstream.files.find((file) => file.startsWith("assets/renderer-"));
  assert.ok(rendererAsset);
  assert.equal(sceneRuntimeAsset(`/wallpaper-engine/scene-live/${rendererAsset}`), rendererAsset);
  assert.equal(sceneRuntimeAsset("/wallpaper-engine/scene-live/%2e%2e/project.json"), null);
});

test("keeps wallpaper cards inside a larger standards-compliant plugin panel", () => {
  const manifest = JSON.parse(require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/manifest.json", import.meta.url), "utf8"));
  const panel = require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/renderer/index.html", import.meta.url), "utf8");
  assert.equal(manifest.ui.width, 760);
  assert.equal(manifest.ui.height, 700);
  assert.match(panel, /meta name="pi-plugin-chrome" content="v3"/);
  assert.match(panel, /body\s*\{[^}]*padding:\s*12px 20px 20px;/s);
  assert.match(panel, /<h1>Wallpaper Engine<\/h1>/);
  assert.match(panel, /\.wallpaper\s*\{[^}]*box-sizing:\s*border-box;[^}]*width:\s*100%;/s);
  assert.match(panel, /#items\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill, minmax\(220px, 1fr\)\);/s);
  assert.match(panel, /\.wallpaper-title\s*\{[^}]*display:\s*-webkit-box;[^}]*overflow:\s*hidden;[^}]*-webkit-line-clamp:\s*2;/s);
  assert.match(panel, /\.wallpaper-title\s*\{[^}]*min-height:\s*2\.7em;/s);
  assert.match(panel, /bridge\.invoke\("app\.getAppearance"\)\.then\(applyAppearance\)/);
  assert.match(panel, /:root\[data-theme="light"\]/);
  assert.match(panel, /id="filters"[^>]*role="toolbar"/);
  assert.match(panel, /for \(const kind of \["all", \.\.\.wallpaperKinds\]\)/);
  assert.match(panel, /id="fit-controls"[^>]*role="group"/);
  assert.match(panel, /bridge\.invoke\("wallpapers\.setFit", \{ fit \}\)/);
});

test("serves wallpaper video resources with byte-range responses", () => {
  const source = require("node:fs").readFileSync(new URL("../electron/main/wallpaper-engine.ts", import.meta.url), "utf8");
  assert.match(source, /createWallpaperFileResponse\(request, absolute,/);
  assert.match(source, /sceneWallpaperRuntimeUrl\(pluginId, input\.id, fit\)/);
  assert.match(source, /url\.hostname === WALLPAPER_RUNTIME_HOST/);
});

test("places the wallpaper kind on the preview and lets short cards keep their content height", () => {
  const panel = require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/renderer/index.html", import.meta.url), "utf8");
  assert.match(panel, /#items\s*\{[^}]*align-items:\s*start;/s);
  assert.match(panel, /\.wallpaper\s*\{[^}]*align-self:\s*start;/s);
  assert.match(panel, /\.preview-frame\s*\{[^}]*position:\s*relative;/s);
  assert.match(panel, /\.kind\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*7px;[^}]*left:\s*7px;/s);
  assert.match(panel, /\.wallpaper-title\s*\{[^}]*-webkit-line-clamp:\s*2;/s);
  assert.match(panel, /preview\.append\(image, kind\);/);
});

test("offers proportional wallpaper fits and keeps navigation glass scoped", () => {
  assert.doesNotMatch(wallpaperComponent, /app-wallpaper-media-fill/);
  assert.doesNotMatch(wallpaperComponent, /app-wallpaper-media-fit/);
  assert.match(wallpaperComponent, /data-fit=\{fit\}/);
  assert.match(baseStyles, /\.app-wallpaper-media\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*contain;/s);
  assert.match(baseStyles, /data-fit="cover"[^}]*\.app-wallpaper-media\s*\{[^}]*object-fit:\s*cover;/s);
  assert.match(baseStyles, /data-fit="center"[^}]*\.app-wallpaper-media\s*\{[^}]*object-fit:\s*none;/s);
  assert.match(baseStyles, /data-fit="stretch"[^}]*\.app-wallpaper-media\s*\{[^}]*object-fit:\s*fill;/s);
  assert.match(baseStyles, /background:\s*var\(--wallpaper-letterbox-color, var\(--ds-bg-primary\)\);/);
  assert.match(wallpaperComponent, /dominantWallpaperEdgeColor\(pixels, canvas\.width, canvas\.height\)/);
  assert.doesNotMatch(baseStyles, /--wallpaper-letterbox-color[^;}]*black/);
  assert.match(baseStyles, /\.sidebar\s*\{[^}]*background:\s*var\(--wallpaper-nav-background\);[^}]*backdrop-filter:\s*blur\(8px\) saturate\(108%\);/s);
  assert.match(baseStyles, /:is\(\.main-titlebar, \.conversation-topbar, \.settings-titlebar, \.window-controls\)/);
  // The source colour lives beside the floors that read it: custom properties
  // substitute on the element where they are declared, so a floor on :root
  // referencing a colour declared on .app-shell substituted against nothing and
  // the whole color-mix computed to transparent.
  assert.match(tokenStyles, /--wallpaper-source-color:\s*var\(--wallpaper-dominant-color, var\(--ds-bg-primary\)\);/);
  assert.doesNotMatch(baseStyles, /--wallpaper-source-color:/);
  assert.match(baseStyles, /\.main-pane\s*\{\s*background:\s*transparent;/s);
  assert.doesNotMatch(wallpaperComponent, /app-wallpaper-scrim/);
  assert.match(wallpaperComponent, /selected\?\.kind === "scene" \? selected\.runtimeUrl : null/);
  assert.match(wallpaperComponent, /className="app-wallpaper-runtime"/);
  assert.match(wallpaperComponent, /data-ready=\{sceneStatus === "ready"/);
  assert.match(wallpaperComponent, /scenePreviewUrl && sceneStatus !== "ready"/);
  assert.match(wallpaperComponent, /setProperty\("--wallpaper-dominant-color", letterboxColor\)/);
  assert.match(baseStyles, /\.app-wallpaper-runtime\[data-ready="true"\]\s*\{\s*opacity:\s*1;/s);
});

test("keeps wallpaper content clear while painting interactive surfaces", () => {
  assert.match(baseStyles, /--wallpaper-surface-floor:\s*var\(--ds-wallpaper-surface-floor\);/);
  assert.match(baseStyles, /--wallpaper-nav-tint:\s*var\(--ds-wallpaper-nav-tint\);/);
  assert.match(tokenStyles, /--ds-wallpaper-surface-floor-raw:[^;]*#f7f7f7 88%[^;]*var\(--wallpaper-source-color\)/);
  assert.match(tokenStyles, /--ds-wallpaper-nav-tint-raw:[^;]*#f1f1f1 55%[^;]*var\(--wallpaper-source-color\)/);
  assert.match(baseStyles, /--wallpaper-nav-background:[^;]*var\(--wallpaper-nav-tint\) 72%[^;]*transparent/);
  assert.match(baseStyles, /--wallpaper-solid-surface:\s*var\(--wallpaper-surface-floor\);/);
  assert.match(baseStyles, /\.main-pane\s*\{\s*background:\s*transparent;/s);
  // Only the desktop-icon shadow survives. The two-layer title shadow this
  // token pair used to carry made headings read as blurred text over a busy
  // scene, so page titles take plain ink and no shadow at all.
  assert.match(tokenStyles, /--ds-wallpaper-icon-shadow:[^;]*rgb\(0 0 0 \/ 92%\)/);
  assert.doesNotMatch(tokenStyles, /--ds-wallpaper-desktop-shadow/);
  assert.match(composerStyles, /\.composer-dock-docked\s*\{\s*background:\s*transparent;/s);
  assert.match(composerStyles, /\.composer-shell\s*\{[^}]*background:\s*var\(--wallpaper-composer-surface\);[^}]*backdrop-filter:\s*blur\(12px\) saturate\(112%\);/s);
  assert.match(proseStyles, /\.code-block\s*\{\s*background:\s*var\(--code-block-bg\);/s);
  assert.match(readabilityStyles, /\.assistant-turn-fragment[^}]*\{[^}]*padding:\s*0;[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*none;/s);
  assert.match(readabilityStyles, /\.turn-process[^}]*> \.tool-activity-header\s*\{[^}]*padding-inline:\s*0;[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*none;/s);
  assert.match(readabilityStyles, /> \.message-meta\s*\{[^}]*padding:\s*0;[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*none;/s);
  assert.doesNotMatch(readabilityStyles, /\.message-row\.assistant\s*>\s*\.message-col\s*\{[^}]*background:/s);
  assert.match(readabilityStyles, /\.message-row\.assistant[^}]*\.prose-chat:not\(\.thinking-prose\)[^{]*\{[^}]*color:\s*var\(--ds-text-primary\);[^}]*text-shadow:\s*none;/s);
  assert.doesNotMatch(proseStyles, /\.code-block\s*\{[^}]*backdrop-filter:/s);
});

test("uses wallpaper-tinted theme floors for settings and extension tiles", () => {
  assert.match(settingsStyles, /:is\(\.settings-row, \.settings-panel:not\(:has\(> \.settings-row\)\)\)\s*\{[^}]*background:\s*var\(--wallpaper-solid-surface\);/s);
  assert.match(settingsStyles, /\.plugins-page\s*\{[^}]*--plugins-tile:\s*var\(--wallpaper-solid-surface\);[^}]*--plugins-tile-hover:\s*var\(--ds-raised\);/s);
  assert.match(settingsStyles, /\.plugins-alert\s*\{[^}]*background:\s*var\(--wallpaper-solid-surface\);[^}]*var\(--ds-success\)/s);
  assert.doesNotMatch(settingsStyles, /\.settings-panel\s*\{[^}]*backdrop-filter:/s);
});

test("derives contain-mode letterboxing from the wallpaper perimeter", () => {
  assert.match(wallpaperColorSource, /const edgeDepth = Math\.max\(1, Math\.floor\(Math\.min\(width, height\) \/ 8\)\)/);
  assert.match(wallpaperColorSource, /bucket\.count > dominant\.count/);
  assert.match(wallpaperColorSource, /return `rgb\(\$\{Math\.round\(dominant\.red/);

  const pixels = new Uint8ClampedArray(4 * 4 * 4);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const offset = (y * 4 + x) * 4;
      const edge = x === 0 || x === 3 || y === 0 || y === 3;
      pixels.set(edge ? [240, 224, 208, 255] : [160, 16, 16, 255], offset);
    }
  }

  assert.equal(dominantWallpaperEdgeColor(pixels, 4, 4), "rgb(240 224 208)");
  assert.equal(dominantWallpaperEdgeColor(new Uint8ClampedArray(0), 0, 0), null);
});

test("persists fit choices and applies them to the registered catalog", () => {
  const main = require("node:fs").readFileSync(new URL("../resources/plugins/pi.wallpaper-engine/main.cjs", import.meta.url), "utf8");
  const service = require("node:fs").readFileSync(new URL("../electron/main/wallpaper-engine.ts", import.meta.url), "utf8");
  assert.match(main, /WALLPAPER_FITS = new Set\(\["cover", "contain", "center", "stretch"\]\)/);
  assert.match(main, /register\(result\.entries\.map\(\(entry\) => \(\{ \.\.\.entry, fit: wallpaperFit \}\)\)\)/);
  assert.match(service, /const fit = input\.fit \?\? "contain"/);
  assert.match(service, /kind:\s*input\.kind,[\s\S]*?fit,/);
});

test("uses independently tuned DSH-style readability layers in wallpaper mode", () => {
  assert.match(baseStyles, /--wallpaper-composer-surface:/);
  assert.match(baseStyles, /--wallpaper-glass-shadow:/);
  assert.doesNotMatch(chatReadabilityStyles, /backdrop-filter:\s*blur\(12px\) saturate\(112%\);/);
  assert.match(composerStyles, /backdrop-filter:\s*blur\(12px\) saturate\(112%\);/);
  assert.doesNotMatch(wallpaperComponent, /data-wallpaper-tone/);
  assert.doesNotMatch(baseStyles, /\.main-pane\s*\{[^}]*backdrop-filter:/s);
});

test("lets wallpaper color dominate the sidebar glass without losing night-theme contrast", () => {
  // The sample is floored, not used raw: a near-black perimeter used to drag the
  // nav to L 0.18 and the composer to L 0.23, which reads as a solid black pane
  // rather than frosted glass over the artwork.
  assert.match(tokenStyles, /--wallpaper-glass-source-color:\s*oklch\(from var\(--wallpaper-source-color\) max\(0\.40, l\) c h\);/);
  assert.match(tokenStyles, /--ds-wallpaper-nav-tint-raw:[^;]*#181818 30%[^;]*var\(--wallpaper-glass-source-color\)/);
  assert.match(tokenStyles, /--ds-wallpaper-composer-tint-raw:[^;]*#212121 76%[^;]*var\(--wallpaper-glass-source-color\)/);
  // Solid plates stay keyed to the raw sample so they keep matching the artwork.
  assert.match(tokenStyles, /--ds-wallpaper-surface-floor-raw:[^;]*#181818 78%[^;]*var\(--wallpaper-source-color\)/);
  assert.match(tokenStyles, /--ds-wallpaper-ink-primary:\s*var\(--ds-wallpaper-ink-light-primary\);/);
  assert.match(tokenStyles, /--ds-wallpaper-active:\s*rgb\(255 255 255 \/ 16%\);/);
  assert.match(settingsStyles, /settings-nav\.sidebar-surface\s*\{[^}]*backdrop-filter:\s*blur\(10px\) saturate\(110%\);/s);
});

test("switches all wallpaper text and surfaces from the user's day or night theme", () => {
  assert.match(tokenStyles, /:root\[data-theme="light"\][^}]*--ds-wallpaper-ink-dark-primary:\s*#202124;/s);
  assert.match(tokenStyles, /--ds-wallpaper-surface-floor-raw:[^;]*#181818 78%[^}]*--ds-wallpaper-ink-primary:\s*var\(--ds-wallpaper-ink-light-primary\);/s);
  assert.doesNotMatch(baseStyles, /data-wallpaper-tone/);
  assert.match(baseStyles, /:is\(\.main-pane, \.sidebar, \.settings-shell-full, \.settings-nav\.sidebar-surface\)\s*\{[^}]*--ds-text-primary:\s*var\(--wallpaper-text-primary\);[^}]*--ds-text-muted:\s*var\(--wallpaper-text-muted\);[^}]*--ds-placeholder-ink:\s*var\(--wallpaper-text-muted\);[^}]*--ds-activity-ink:\s*var\(--wallpaper-text-secondary\);[^}]*--ds-activity-heading:\s*var\(--wallpaper-text-primary\);/s);
  assert.match(baseStyles, /\.sidebar\s*\{[^}]*--ds-text-secondary:\s*var\(--wallpaper-text-primary\);[^}]*--ds-text-muted:\s*var\(--wallpaper-text-primary\);[^}]*--ds-activity-ink:\s*var\(--wallpaper-text-primary\);[^}]*--ds-sidebar-icon:\s*var\(--wallpaper-text-primary\);/s);
  assert.match(chatReadabilityStyles, /\.thread-content\s*\{[^}]*--chat-tool-ink:\s*var\(--wallpaper-text-primary\);[^}]*--chat-tool-heading:\s*var\(--wallpaper-text-primary\);/s);
  assert.match(chatReadabilityStyles, /:is\(\s*\.transcript-compaction-row,[^)]*\.transcript-compaction-icon,[^)]*\)\s*\{[^}]*color:\s*var\(--wallpaper-text-primary\);/s);
  assert.doesNotMatch(messagesStyles, /\.transcript-compaction-row\s*\{[^}]*background:/s);
});

test("pins the scene renderer release with the current WebWallGL fidelity fixes", () => {
  assert.equal(webWallGlUpstream.name, "webwallgl");
  assert.equal(webWallGlUpstream.version, "2.1.0");
  assert.equal(webWallGlUpstream.commit, "040675b60b9fc9f2ba87d03c04ae0fa02edfe685");
  assert.match(webWallGlRuntime, /window\.__wpStats\?\.frame\?\.\(\)\.running/);
  assert.match(webWallGlRuntime, /type:\s*"asterdesk-wallpaper-runtime"/);
});

test("forwards the host pointer into interactive scene wallpapers", () => {
  assert.match(wallpaperComponent, /window\.addEventListener\("pointermove", handlePointerMove/);
  assert.match(wallpaperComponent, /type:\s*"asterdesk-wallpaper-pointer"/);
  assert.match(wallpaperComponent, /action:\s*"move"/);
  assert.match(wallpaperComponent, /window\.removeEventListener\("pointermove", handlePointerMove/);
  assert.match(webWallGlRuntime, /data\?\.type !== "asterdesk-wallpaper-pointer"/);
  assert.match(webWallGlRuntime, /window\.__wp\?\.pushPointer\?\./);
  assert.match(webWallGlRuntime, /window\.__wp\?\.pointerLeave\?\./);
});

test("samples RG88 normal maps for lit Wallpaper Engine scene layers", () => {
  assert.match(webWallGlRenderer, /u_NormalTex/);
  assert.match(webWallGlRenderer, /u_HasNormal/);
  assert.match(webWallGlRenderer, /lightNormalTexture/);
});

test("does not double ambient or cursor light for duplicate Add31 lit layers", () => {
  assert.match(webWallGlRenderer, /uniform float u_LightGain/);
  assert.match(webWallGlRenderer, /light \*= u_LightGain/);
  assert.match(webWallGlRenderer, /ambient \*= u_LightGain/);
  assert.ok(webWallGlUpstream.patches.some((patch) =>
    patch.includes("duplicate normal and Add31 LIGHTING stacks")));
});

test("keeps wallpaper transcripts clear of both translucent chrome bands", () => {
  assert.match(baseStyles, /\.chat-surface\s*> \.session-panes\s*\{\s*padding-top:\s*var\(--ds-toolbar-height\);[^}]*padding-bottom:\s*var\(--composer-dock-height,/s);
  assert.match(baseStyles, /\.chat-surface\s*> \.session-panes\s*\.thread-content\s*\{\s*padding-top:\s*20px;[^}]*padding-bottom:\s*calc\(8px \+ var\(--submitted-turn-runway, 0px\)\);/s);
  // The dock's own plate stays transparent in wallpaper mode, so the reserved
  // band is the only thing hiding scrolled rows. Reinstating an opaque plate
  // would defeat the wallpaper; dropping the band is what let text leak.
  assert.match(composerStyles, /\.app-shell:has\(\.app-scenic-backdrop\[data-active="true"\]\)[\s\S]*?\.composer-dock-docked\s*\{\s*background:\s*transparent;/s);
});

test("probes the local scene.pkg index and confirms the bundled WebWallGL payload", async (t) => {
  const sample = "D:\\steam\\steamapps\\workshop\\content\\431960\\1899480067\\scene.pkg";
  if (!require("node:fs").existsSync(sample)) {
    t.skip("local Wallpaper Engine sample is not installed");
    return;
  }
  const { inspectScenePkg } = await import("../resources/plugins/pi.wallpaper-engine/scene-probe.mjs");
  const result = await inspectScenePkg(sample);
  assert.ok(result.bytes > 0);
  assert.ok(result.entryCount > 0);
  assert.equal(result.hasManifest, true);
  assert.equal(result.webWallGl, true);
});

test("ships disabled so a wallpaper cannot turn itself on at first launch", () => {
  // The registry enables a bundled plugin on first registration unless the
  // manifest says otherwise (`enabled_by_default.unwrap_or(true)`), and this
  // plugin also declares `onStartup`, so omitting the field meant every install
  // opened with a wallpaper already rendering. A wallpaper repaints the entire
  // shell, so it has to be opt-in. A user who already enabled it keeps that
  // choice — the registry prefers the stored value over this default.
  const manifest = JSON.parse(
    require("node:fs").readFileSync(
      new URL("../resources/plugins/pi.wallpaper-engine/manifest.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(manifest.enabledByDefault, false);
});

test('panel selection survives plugin restart and temporary removal', async (t) => {
  const { base, workshop } = await fixture();
  const entry = require.resolve('../resources/plugins/pi.wallpaper-engine/main.cjs');
  const settings = { steamPath: base };
  let applied;
  let active;
  t.after(async () => {
    delete globalThis.pi;
    delete require.cache[entry];
    await rm(base, { recursive: true, force: true });
  });
  globalThis.pi = {
    plugin: { getSettings: () => settings, setSettings: patch => {
      applied = undefined;
      Object.assign(settings, patch);
    }, getDataPath: async () => join(base, 'plugin-data') },
    themes: { setVariables(name, values) {
      assert.equal(name, 'glass');
      applied = { ...values };
    } },
    commands: { register() {}, unregister() {} },
    wallpapers: {
      register(items) {
        if (!items.some(item => item.id === active)) active = items[0]?.id;
        return items.map(item => ({ id: 'pi.wallpaper-engine:' + item.id, selected: item.id === active }));
      },
      select(id) { active = id; },
      clear() { active = undefined; },
    },
  };
  const plugin = require(entry);
  await plugin.onLoad();
  const { defaults } = await plugin.onPanelInvoke('wallpapers.getGlass');
  const custom = { ...defaults, '--wp-sidebar-transparency': 100, '--wp-composer-blur': 14 };
  await plugin.onPanelInvoke('wallpapers.setGlass', custom);
  assert.deepEqual(applied, custom);
  await assert.rejects(plugin.onPanelInvoke('wallpapers.setGlass', { ...custom, '--wp-sidebar-blur': 31 }));
  assert.deepEqual(settings.glass, custom);
  const save = pi.plugin.setSettings;
  pi.plugin.setSettings = () => { throw new Error('write failed'); };
  await assert.rejects(plugin.onPanelInvoke('wallpapers.setGlass', defaults), /write failed/);
  pi.plugin.setSettings = save;
  assert.deepEqual((await plugin.onPanelInvoke('wallpapers.getGlass')).glass, custom);
  const id = active === '200' ? '100' : '200';
  await plugin.onPanelInvoke('wallpapers.chooseItem', { id: 'pi.wallpaper-engine:' + id });
  assert.equal(active, id);
  await assert.rejects(plugin.onPanelInvoke('wallpapers.chooseItem', { id: 'other:' + id }));
  await plugin.onPanelInvoke('wallpapers.setFit', { fit: 'center' });
  assert.equal(settings.wallpaperFit, 'center');
  assert.deepEqual(applied, custom);
  await plugin.onUnload();
  delete require.cache[entry];
  const reopened = require(entry);
  applied = undefined;
  await reopened.onLoad();
  assert.deepEqual(applied, custom);
  await reopened.onPanelInvoke('wallpapers.setGlass', defaults);
  assert.deepEqual(applied, defaults);
  assert.equal(active, id);
  assert.equal(settings.wallpaperFit, 'center');
  await rm(join(workshop, id), { recursive: true });
  await reopened.onPanelInvoke('wallpapers.refresh');
  assert.ok(active && active !== id);
  assert.equal(settings.selectedWallpaperId, id);
  await reopened.onUnload();
});

test('imports uploaded images and image folders without changing host wallpaper roots', async (t) => {
  const { base } = await fixture();
  const entry = require.resolve('../resources/plugins/pi.wallpaper-engine/main.cjs');
  const dataDir = join(base, 'plugin-data');
  const pictures = join(base, 'pictures');
  await mkdir(pictures, { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const png2 = Buffer.concat([png, Buffer.from([1])]);
  const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
  await writeFile(join(pictures, 'landscape.png'), png2);
  await writeFile(join(pictures, 'portrait.jpg'), jpeg);
  await writeFile(join(pictures, 'notes.txt'), 'ignore me');
  const settings = { steamPath: base };
  let active;
  let registered = [];
  t.after(async () => {
    delete globalThis.pi;
    delete require.cache[entry];
    await rm(base, { recursive: true, force: true });
  });
  globalThis.pi = {
    plugin: {
      getSettings: () => settings,
      setSettings: patch => { Object.assign(settings, patch); },
      getDataPath: async () => dataDir,
    },
    themes: { setVariables() {} },
    commands: { register() {}, unregister() {} },
    fs: { requestDirectory: async () => ({ path: pictures, name: 'pictures' }) },
    wallpapers: {
      register(items) {
        registered = items;
        if (!items.some(item => item.id === active)) active = items[0]?.id;
        return items.map(item => ({ id: 'pi.wallpaper-engine:' + item.id, selected: item.id === active }));
      },
      select(id) { active = id; },
      clear() { active = undefined; },
    },
  };
  const plugin = require(entry);
  await plugin.onLoad();
  const uploaded = await plugin.onPanelInvoke('wallpapers.importImage', {
    name: 'My Photo.png',
    data: 'data:image/png;base64,' + png.toString('base64'),
  });
  assert.match(uploaded.id, /^import-[0-9a-f]{12}$/);
  assert.equal(active, uploaded.id);
  assert.equal(settings.selectedWallpaperId, uploaded.id);
  const importedRoot = join(dataDir, 'imported', 'steamapps', 'workshop', 'content', '431960');
  const project = JSON.parse(require('node:fs').readFileSync(join(importedRoot, uploaded.id, 'project.json'), 'utf8'));
  assert.equal(project.title, 'My Photo');
  assert.equal(project.type, 'image');
  assert.ok(require('node:fs').existsSync(join(importedRoot, uploaded.id, project.file)));
  assert.match(importedRoot.replaceAll('\\', '/'), /\/steamapps\/workshop\/content\/431960$/);

  const folder = await plugin.onPanelInvoke('wallpapers.importFolder');
  assert.equal(folder.count, 2);
  assert.equal(folder.skipped, 0);
  assert.equal(registered.filter(item => item.id.startsWith('import-')).length, 3);
  await assert.rejects(
    plugin.onPanelInvoke('wallpapers.importImage', { name: 'bad.png', data: Buffer.from('not image').toString('base64') }),
    /invalid image data/,
  );
  await plugin.onUnload();
  delete require.cache[entry];
  const reopened = require(entry);
  await reopened.onLoad();
  assert.equal(active, uploaded.id);
  assert.ok(registered.some(item => item.id === uploaded.id));
  await reopened.onUnload();
});
