const path = require("node:path");
const { scanWorkshop } = require("./scanner.cjs");

let selectedPath = null;
let wallpaperFit = "contain";
let currentResult = { entries: [], diagnostics: [] };
const WALLPAPER_FITS = new Set(["cover", "contain", "center", "stretch"]);

async function registerResult(result) {
  await pi.wallpapers.register(result.entries.map((entry) => ({ ...entry, fit: wallpaperFit })));
}

async function refresh(root = selectedPath) {
  const result = scanWorkshop(root ? [root] : undefined);
  const { inspectScenePkg } = await import("./scene-probe.mjs");
  for (const entry of result.entries.filter((item) => item.kind === "scene")) {
    try {
      entry.scene = await inspectScenePkg(path.join(entry.root, "scene.pkg"));
    } catch (error) {
      entry.diagnostics = [...(entry.diagnostics || []), `scene.pkg probe failed: ${String(error)}`];
    }
  }
  currentResult = result;
  await registerResult(result);
  await pi.plugin.setSettings({
    steamPath: selectedPath,
    diagnostics: result.diagnostics,
    itemCount: result.entries.length,
    scannedAt: new Date().toISOString(),
    wallpaperFit,
  });
  return result;
}

async function choosePath() {
  const picked = await pi.fs.requestDirectory();
  if (!picked?.path) return { cancelled: true };
  selectedPath = picked.path;
  const result = await refresh(selectedPath);
  return { cancelled: false, path: selectedPath, count: result.entries.length };
}

async function onLoad() {
  const settings = await pi.plugin.getSettings();
  selectedPath = typeof settings?.steamPath === "string" && settings.steamPath ? settings.steamPath : null;
  wallpaperFit = WALLPAPER_FITS.has(settings?.wallpaperFit) ? settings.wallpaperFit : "contain";
  await refresh();
  await pi.commands.register({
    id: "pi.wallpaper-engine.open",
    title: "Wallpaper Engine: Choose wallpaper",
    keywords: ["wallpaper", "background", "壁纸"],
    run: () => pi.ui.openPanel({ title: "Wallpaper Engine" }),
  });
}

async function onPanelInvoke(channel, payload) {
  if (channel === "wallpapers.choosePath") return choosePath();
  if (channel === "wallpapers.refresh") {
    const result = await refresh();
    return { path: selectedPath, count: result.entries.length };
  }
  if (channel === "wallpapers.setFit") {
    const nextFit = String(payload?.fit || "");
    if (!WALLPAPER_FITS.has(nextFit)) throw new Error("unsupported wallpaper fit");
    wallpaperFit = nextFit;
    await registerResult(currentResult);
    await pi.plugin.setSettings({ wallpaperFit });
    return { fit: wallpaperFit };
  }
  throw new Error(`unsupported panel channel: ${channel}`);
}

async function onUnload() {
  await pi.wallpapers.clear();
  await pi.commands.unregister("pi.wallpaper-engine.open");
}

module.exports = { onLoad, onUnload, onPanelInvoke };
