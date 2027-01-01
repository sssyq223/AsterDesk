import { createRequire } from "node:module";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireRuntime = createRequire(join(root, "packages/agent-runtime/package.json"));
const requireDesktop = createRequire(join(root, "apps/desktop/package.json"));
const { build } = requireRuntime("esbuild");
const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "asterdesk-compaction-presentation-"));
console.log(`[compaction-probe] building renderer; artifacts: ${dir}`);
await build({
  entryPoints: [join(root, "scripts/e2e/compaction-presentation.tsx")],
  outfile: join(dir, "renderer.js"), bundle: true, platform: "browser", format: "iife", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' }, loader: { ".css": "empty" },
  alias: { "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"), react: join(root, "apps/desktop/node_modules/react"), "react-dom": join(root, "apps/desktop/node_modules/react-dom") },
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
console.log("[compaction-probe] building styles");
const { build: buildCss } = await import(pathToFileURL(requireDesktop.resolve("vite")).href);
const { default: tailwind } = await import(pathToFileURL(requireDesktop.resolve("@tailwindcss/vite")).href);
await buildCss({ configFile: false, root: join(root, "apps/desktop"), plugins: [tailwind()],
  build: { outDir: join(dir, "css"), emptyOutDir: false, rollupOptions: {
    input: join(root, "apps/desktop/src/styles/globals.css"), output: { assetFileNames: asset => asset.names?.some(name => name.endsWith(".css")) ? "styles.css" : "[name][extname]" }
  } } });
await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="css/styles.css"><script src="renderer.js"></script>');
await writeFile(join(dir, "main.cjs"), `
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs');
app.setPath('userData',${JSON.stringify(join(dir, "profile"))});
app.whenReady().then(async()=>{
  const startedAt = Date.now();
  const w=new BrowserWindow({show:false,width:1200,height:1000,webPreferences:{backgroundThrottling:false}});
  w.webContents.on('console-message', ({ message, level }) => {
    if (level === 'error' || message?.startsWith('[compaction-probe]')) console.log('[' + (Date.now() - startedAt) + 'ms] ' + message);
  });
  w.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer exited:', details.reason, details.exitCode);
    app.exit(1);
  });
  try {
    await w.loadFile(${JSON.stringify(join(dir, "index.html"))});
    const results=await w.webContents.executeJavaScript('document.fonts.ready.then(() => compactionPresentationProbe())');
    fs.writeFileSync(${JSON.stringify(join(dir, "results.json"))},JSON.stringify(results,null,2));
    console.log('[compaction-probe] completed in ' + (Date.now() - startedAt) + 'ms');
    app.quit();
  } catch(error) { console.error(error); app.exit(1); }
});`);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
console.log("[compaction-probe] launching isolated Electron");
const child = spawn(requireDesktop("electron"), [join(dir, "main.cjs")], { env, windowsHide: true, stdio: "inherit" });
// Hidden Electron windows can deliver rAF at about 1Hz. Budget the complete
// expanded scenario matrix while retaining the renderer's three-second per-frame guard.
const timeout = setTimeout(() => child.kill(), 300_000);
try {
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  if (code !== 0) throw new Error(`Compaction presentation probe exited ${code}; artifacts: ${dir}`);
  console.log(await readFile(join(dir, "results.json"), "utf8"));
  console.log(`Artifacts: ${dir}`);
} finally { clearTimeout(timeout); }
