const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const APP_ID = "431960";
const IMAGE = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const VIDEO = new Set([".mp4", ".webm", ".mov", ".m4v", ".avi"]);
const PREVIEWS = ["preview.jpg", "preview.png", "preview.jpeg", "preview.webp", "preview.gif", "preview.bmp"];

function declaredFile(root, names, project) {
  if (typeof project.file !== "string" || !project.file.trim() || project.file.includes("\0")) return undefined;
  const candidate = project.file.trim();
  if (path.isAbsolute(candidate)) return undefined;
  const normalized = path.normalize(candidate);
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) return undefined;
  const files = new Map(names.map((name) => [name.toLowerCase(), name]));
  const topLevel = files.get(normalized.toLowerCase());
  if (topLevel) return topLevel;
  const absolute = path.resolve(root, normalized);
  const relative = path.relative(root, absolute);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`)) return undefined;
  try {
    return fs.statSync(absolute).isFile() ? normalized : undefined;
  } catch {
    return undefined;
  }
}

function previewFile(root, names, project) {
  const files = new Map(names.map((name) => [name.toLowerCase(), name]));
  const candidates = [
    typeof project.preview === "string" ? project.preview.trim() : "",
    ...PREVIEWS,
  ];
  for (const candidate of candidates) {
    if (!candidate || path.isAbsolute(candidate) || candidate.includes("\0")) continue;
    const normalized = path.normalize(candidate);
    if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) continue;
    const topLevel = files.get(normalized.toLowerCase());
    if (topLevel && IMAGE.has(path.extname(topLevel).toLowerCase())) return topLevel;
    const absolute = path.resolve(root, normalized);
    const relative = path.relative(root, absolute);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`)) continue;
    try {
      if (IMAGE.has(path.extname(absolute).toLowerCase()) && fs.statSync(absolute).isFile()) return normalized;
    } catch {}
  }
  return names.find((name) => /^preview\./i.test(name) && IMAGE.has(path.extname(name).toLowerCase()));
}

function parseLibraries(text) {
  return [...text.matchAll(/"path"\s+"((?:\\.|[^"\\])*)"/gi)].map((match) => match[1].replaceAll("\\\\", "\\").replaceAll('\\"', '"'));
}

function pushUniqueRoot(roots, value) {
  if (typeof value !== "string" || !value.trim()) return;
  const normalized = path.normalize(value.trim());
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  if (!roots.some((root) => (process.platform === "win32" ? root.toLowerCase() : root) === key)) roots.push(normalized);
}

function steamRoots() {
  const env = process.env;
  const roots = [];
  for (const value of [
    env.STEAM_PATH,
    env.ProgramFiles && path.join(env.ProgramFiles, "Steam"),
    env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Steam"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Steam"),
  ]) pushUniqueRoot(roots, value);
  if (process.platform === "win32") {
    for (const key of ["HKCU\\Software\\Valve\\Steam", "HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam"]) {
      try {
        const out = cp.execFileSync("reg", ["query", key, "/v", "SteamPath"], { encoding: "utf8", windowsHide: true });
        const match = out.match(/SteamPath\s+REG_SZ\s+(.+)$/im);
        if (match) pushUniqueRoot(roots, match[1]);
      } catch {}
    }
  }
  return roots;
}

function selectedWorkshopRoot(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = path.normalize(value.trim());
  const lower = normalized.toLowerCase();
  const marker = `${path.sep}steamapps${path.sep}workshop${path.sep}content${path.sep}${APP_ID}`;
  const markerIndex = lower.lastIndexOf(marker.toLowerCase());
  if (markerIndex < 0) return null;
  const tail = normalized.slice(markerIndex + marker.length);
  if (tail !== "" && !/^\\\d+$/.test(tail)) return null;
  return path.join(normalized.slice(0, markerIndex), marker.slice(1));
}

function libraryRoots(roots = steamRoots()) {
  const result = [];
  for (const root of roots) {
    const file = path.join(root, "steamapps", "libraryfolders.vdf");
    try {
      if (fs.existsSync(file)) {
        for (const library of parseLibraries(fs.readFileSync(file, "utf8"))) pushUniqueRoot(result, library);
      }
    } catch {}
    pushUniqueRoot(result, root);
  }
  return result;
}

function scanWorkshop(roots = steamRoots()) {
  const entries = [];
  const diagnostics = [];
  const normalizedRoots = roots.map((root) => {
    const value = path.normalize(root);
    return value.toLowerCase().endsWith(`${path.sep}steamapps${path.sep}common${path.sep}wallpaper_engine`)
      ? path.resolve(value, "..", "..", "..")
      : value;
  });
  const selectedWorkshops = normalizedRoots.map(selectedWorkshopRoot).filter(Boolean);
  const workshops = selectedWorkshops.length > 0
    ? [...new Set(selectedWorkshops)]
    : libraryRoots(normalizedRoots).map((library) => path.join(library, "steamapps", "workshop", "content", APP_ID));
  for (const workshop of workshops) {
    let ids;
    try { ids = fs.readdirSync(workshop, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { continue; }
    for (const id of ids) {
      const root = path.join(workshop, id);
      let project = {};
      try { project = JSON.parse(fs.readFileSync(path.join(root, "project.json"), "utf8")); } catch { diagnostics.push(`${id}: project.json unavailable`); }
      let names = [];
      try { names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name); } catch { diagnostics.push(`${id}: project directory unavailable`); continue; }
      const ext = (name) => path.extname(name).toLowerCase();
      const projectType = String(project.type || "").trim().toLowerCase();
      const projectFile = declaredFile(root, names, project);
      const projectExtension = projectFile ? ext(projectFile) : "";
      const declaredKind = ["scene", "video", "web", "image"].includes(projectType) ? projectType : null;
      const kind = declaredKind
        || (fs.existsSync(path.join(root, "scene.pkg")) ? "scene"
          : VIDEO.has(projectExtension) || names.some((name) => VIDEO.has(ext(name))) ? "video"
            : projectExtension === ".html" || projectExtension === ".htm" || fs.existsSync(path.join(root, "index.html")) ? "web"
              : IMAGE.has(projectExtension) || names.some((name) => IMAGE.has(ext(name))) ? "image"
                : null);
      if (!kind) { diagnostics.push(`${id}: unsupported project`); continue; }
      const preview = previewFile(root, names, project);
      const media = kind === "video"
        ? (projectFile && VIDEO.has(projectExtension) ? projectFile : names.find((name) => VIDEO.has(ext(name))))
        : kind === "image"
          ? (projectFile && IMAGE.has(projectExtension) ? projectFile : names.find((name) => IMAGE.has(ext(name))))
          : kind === "scene"
            ? (projectFile && projectExtension === ".pkg" ? projectFile : "scene.pkg")
            : (projectFile && (projectExtension === ".html" || projectExtension === ".htm") ? projectFile : "index.html");
      entries.push({ id, title: String(project.title || project.name || id), kind, root, preview, media: kind === "video" || kind === "image" ? media : undefined, entry: media, diagnostics: preview ? [] : ["preview image not found"] });
    }
  }
  return { entries, diagnostics };
}

module.exports = { APP_ID, parseLibraries, libraryRoots, scanWorkshop, steamRoots, selectedWorkshopRoot };
