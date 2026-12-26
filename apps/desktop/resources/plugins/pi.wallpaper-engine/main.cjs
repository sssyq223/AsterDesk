const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { scanWorkshop } = require("./scanner.cjs");

let selectedPath = null;
let selectedWallpaperId = null;
let dataPath = null;
const glassDefaults = Object.freeze({
  "--wp-sidebar-transparency": 76,
  "--wp-sidebar-blur": 0,
  "--wp-composer-transparency": 76,
  "--wp-composer-blur": 0
});
let glass = glassDefaults;

function glassValues(input, strict = false) {
  const result = { ...glassDefaults };
  for (const key of Object.keys(result)) {
    const value = input?.[key];
    if (Number.isInteger(value) && value >= 0 && value <= (key.endsWith('-blur') ? 30 : 100)) {
      result[key] = value;
    } else if (strict) {
      throw new Error('Invalid glass value: ' + key);
    }
  }
  return result;
}

// Plugin settings are the durable source; host theme variables are private.
let pendingSettings = Promise.resolve();
function saveSettings(patch) {
  const write = async () => {
    await pi.plugin.setSettings(patch);
    if (patch.glass) glass = patch.glass;
    if (glass !== glassDefaults) await pi.themes.setVariables('glass', glass);
  };
  pendingSettings = pendingSettings.then(write, write);
  return pendingSettings;
}
let wallpaperFit = "contain";
let currentResult = { entries: [], diagnostics: [] };
const WALLPAPER_FITS = new Set(["cover", "contain", "center", "stretch"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const MAX_IMPORT_BYTES = 40 * 1024 * 1024;
const MAX_IMPORT_FILES = 500;

function importedWorkshopRoot() {
  if (!dataPath) return null;
  return path.join(dataPath, "imported", "steamapps", "workshop", "content", "431960");
}

function scanAll(root = selectedPath) {
  const parts = [root ? scanWorkshop([root]) : scanWorkshop()];
  const imported = importedWorkshopRoot();
  if (imported && fs.existsSync(imported)) parts.push(scanWorkshop([imported]));
  const entries = [];
  const seen = new Set();
  for (const part of parts) {
    for (const entry of part.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
  }
  return { entries, diagnostics: parts.flatMap((part) => part.diagnostics) };
}

function looksLikeImage(buffer, ext) {
  if (ext === ".png") return buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (ext === ".jpg" || ext === ".jpeg") return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (ext === ".gif") return buffer.length > 6 && buffer.subarray(0, 4).toString("ascii") === "GIF8";
  if (ext === ".webp") return buffer.length > 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  if (ext === ".bmp") return buffer.length > 2 && buffer[0] === 0x42 && buffer[1] === 0x4d;
  return false;
}

function writeImportedImage(id, buffer, ext, title) {
  const root = importedWorkshopRoot();
  if (!root) throw new Error("plugin data directory unavailable");
  const dir = path.join(root, id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const media = "wallpaper" + ext;
  fs.writeFileSync(path.join(dir, media), buffer);
  const project = { title, type: "image", file: media, preview: media };
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(project));
  return id;
}

function importImageBuffer(name, buffer) {
  const ext = path.extname(String(name || "")).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) throw new Error("unsupported image type");
  if (!buffer || buffer.length === 0) throw new Error("image data is empty");
  if (buffer.length > MAX_IMPORT_BYTES) throw new Error("image is too large");
  if (!looksLikeImage(buffer, ext)) throw new Error("invalid image data");
  const id = "import-" + crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 12);
  const title = path.basename(String(name), path.extname(String(name))).trim() || "Imported image";
  writeImportedImage(id, buffer, ext, title);
  return { id, title };
}

async function importFolder() {
  const picked = await pi.fs.requestDirectory();
  if (!picked?.path) return { cancelled: true, count: 0, skipped: 0 };
  const images = [];
  const walk = (dir, depth, prefix) => {
    if (images.length >= MAX_IMPORT_FILES || depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (images.length >= MAX_IMPORT_FILES) return;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(full, depth + 1, path.join(prefix, entry.name));
      } else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        images.push({ full, title: path.join(prefix, entry.name) });
      }
    }
  };
  walk(picked.path, 0, "");
  let count = 0;
  let skipped = 0;
  for (const image of images) {
    try {
      const stat = fs.statSync(image.full);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMPORT_BYTES) { skipped++; continue; }
      const buffer = fs.readFileSync(image.full);
      const ext = path.extname(image.full).toLowerCase();
      if (!looksLikeImage(buffer, ext)) { skipped++; continue; }
      const id = "import-" + crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 12);
      const title = image.title.replace(/\.[^.]+$/, "") || "Imported image";
      writeImportedImage(id, buffer, ext, title);
      count++;
    } catch { skipped++; }
  }
  await refresh();
  return { cancelled: false, path: picked.path, count, skipped };
}

async function registerResult(result) {
  const catalog = await pi.wallpapers.register(result.entries.map((entry) => ({ ...entry, fit: wallpaperFit })));
  // The host prefixes catalog IDs but the plugin API takes the Workshop ID.
  if (!selectedWallpaperId) return;
  const saved = catalog.find((item) => item.id === 'pi.wallpaper-engine:' + selectedWallpaperId);
  if (saved && !saved.selected) await pi.wallpapers.select(selectedWallpaperId);
}

async function refresh(root = selectedPath) {
  const result = scanAll(root);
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
  await saveSettings({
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
  glass = settings?.glass ? glassValues(settings.glass) : glassDefaults;
  selectedWallpaperId = typeof settings?.selectedWallpaperId === "string" ? settings.selectedWallpaperId : null;
  selectedPath = typeof settings?.steamPath === "string" && settings.steamPath ? settings.steamPath : null;
  wallpaperFit = WALLPAPER_FITS.has(settings?.wallpaperFit) ? settings.wallpaperFit : "contain";
  try { dataPath = typeof pi.plugin.getDataPath === "function" ? await pi.plugin.getDataPath() : null; } catch { dataPath = null; }
  await refresh();
  await pi.commands.register({
    id: "pi.wallpaper-engine.open",
    title: "Wallpaper Engine: Choose wallpaper",
    keywords: ["wallpaper", "background", "壁纸"],
    run: () => pi.ui.openPanel({ title: "Wallpaper Engine" }),
  });
}

async function onPanelInvoke(channel, payload) {
  if (channel === 'wallpapers.getGlass') return { glass, defaults: glassDefaults };
  if (channel === 'wallpapers.setGlass') {
    await saveSettings({ glass: glassValues(payload, true) });
    return glass;
  }
  if (channel === "wallpapers.chooseItem") {
    const entry = currentResult.entries.find((item) => 'pi.wallpaper-engine:' + item.id === payload?.id);
    if (!entry) throw new Error("wallpaper not found");
    await pi.wallpapers.select(entry.id);
    selectedWallpaperId = entry.id;
    await saveSettings({ selectedWallpaperId });
    return { id: payload.id };
  }
  if (channel === "wallpapers.choosePath") return choosePath();
  if (channel === "wallpapers.importImage") {
    const data = typeof payload?.data === "string" ? payload.data.replace(/^data:[^;]+;base64,/, "") : "";
    if (!data) throw new Error("image data is empty");
    const imported = importImageBuffer(payload?.name, Buffer.from(data, "base64"));
    await refresh();
    await pi.wallpapers.select(imported.id);
    selectedWallpaperId = imported.id;
    await saveSettings({ selectedWallpaperId });
    return imported;
  }
  if (channel === "wallpapers.importFolder") return importFolder();
  if (channel === "wallpapers.refresh") {
    const result = await refresh();
    return { path: selectedPath, count: result.entries.length };
  }
  if (channel === "wallpapers.setFit") {
    const nextFit = String(payload?.fit || "");
    if (!WALLPAPER_FITS.has(nextFit)) throw new Error("unsupported wallpaper fit");
    wallpaperFit = nextFit;
    await registerResult(currentResult);
    await saveSettings({ wallpaperFit });
    return { fit: wallpaperFit };
  }
  throw new Error(`unsupported panel channel: ${channel}`);
}

async function onUnload() {
  await pi.wallpapers.clear();
  await pi.commands.unregister("pi.wallpaper-engine.open");
}

module.exports = { onLoad, onUnload, onPanelInvoke };
