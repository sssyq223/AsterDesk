import type { WebContents } from "electron";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

const PREFIX = "[mobile-diagnostics]";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PENDING = 512;
const numeric = new Set(["at", "durationMs", "startedAt", "previousStartedAt", "endedAt", "count", "selection", "elapsedMs"]);
const identity = new Set(["sessionId", "previousSessionId", "turnId", "previousTurnId", "view", "previousView", "phase", "outcome"]);
let installed = false;
let enabled = false;
let directory = "";
let pending = 0;
let bytes = 0;
let writes = Promise.resolve();

/** Only identity and numeric timing fields cross the diagnostic boundary. */
export function sanitizeMobilePerformance(value: unknown): Record<string, string | number | null> | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  if (typeof source.event !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(source.event)) return null;
  const row: Record<string, string | number | null> = { event: source.event, at: Date.now() };
  for (const [key, item] of Object.entries(source)) {
    if (numeric.has(key) && typeof item === "number" && Number.isFinite(item)) row[key] = item;
    else if (identity.has(key) && (typeof item === "string" || item === null)) row[key] = typeof item === "string" ? item.slice(0, 128) : null;
  }
  return row;
}

export function recordMobilePerformance(value: unknown): void {
  if (!enabled || pending >= MAX_PENDING) return;
  const row = sanitizeMobilePerformance(value);
  if (!row) return;
  const line = JSON.stringify(row) + "\n";
  pending++;
  writes = writes.then(async () => {
    const file = join(directory, "mobile-performance.jsonl");
    if (bytes + Buffer.byteLength(line) > MAX_BYTES) {
      await rename(file, file + ".1").catch(() => undefined);
      bytes = 0;
    }
    await appendFile(file, line, "utf8");
    bytes += Buffer.byteLength(line);
  }).catch(() => undefined).finally(() => { pending--; });
}

const rendererProbe = String.raw`(() => {
 if (globalThis.__asterdeskDesktopTiming) return;globalThis.__asterdeskDesktopTiming=true;
 const emit=(event,durationMs)=>console.info('[mobile-diagnostics]'+JSON.stringify({event,at:Date.now(),durationMs}));
 document.addEventListener('keydown',event=>{if(event.target instanceof HTMLElement && (event.target.isContentEditable || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement))emit('desktop-input-dispatch',Math.max(0,performance.now()-event.timeStamp))},true);
 document.addEventListener('input',()=>{const begin=performance.now();requestAnimationFrame(()=>emit('desktop-input-frame',performance.now()-begin))},true);
 try{new PerformanceObserver(list=>{for(const entry of list.getEntries())emit('desktop-longtask',entry.duration)}).observe({type:'longtask',buffered:true})}catch{}
 let previous=performance.now();setInterval(()=>{const now=performance.now(),delay=Math.max(0,now-previous-250);previous=now;if(delay>50)emit('desktop-event-loop-delay',delay)},250);
})();`;

/** Opt-in diagnostic runs keep their trace within their own data directory. */
export async function installMobilePerformanceDiagnostics(): Promise<void> {
  if (installed) return;
  installed = true;
  if (!process.argv.includes("--mobile-diagnostics") && process.env.ASTERDESK_MOBILE_DIAGNOSTICS !== "1") return;
  const dataDir = process.env.ASTERDESK_DATA_DIR;
  if (!dataDir) return;
  directory = join(dataDir, "logs");
  writes = mkdir(directory, { recursive: true }).then(async () => { bytes = (await stat(join(directory, "mobile-performance.jsonl")).catch(() => null))?.size ?? 0; });
  enabled = true;
  const { app, webContents } = await import("electron");
  const attach = (contents: WebContents) => {
    contents.on("console-message", (_event, _level, message) => {
      if (!message.startsWith(PREFIX) || message.length > 4096) return;
      try { recordMobilePerformance(JSON.parse(message.slice(PREFIX.length))); } catch { /* Ignore unrelated console output. */ }
    });
    if (contents.getType() !== "window") return;
    const probe = () => { if (!contents.isDestroyed()) void contents.executeJavaScript(rendererProbe).catch(() => undefined); };
    contents.on("dom-ready", probe);
    if (contents.getURL()) probe();
  };
  app.on("web-contents-created", (_event, contents) => attach(contents));
  for (const contents of webContents.getAllWebContents()) attach(contents);
  let previous = performance.now();
  const monitor = setInterval(() => {
    const now = performance.now(), durationMs = Math.max(0, now - previous - 100); previous = now;
    if (durationMs > 20) recordMobilePerformance({event: "main-event-loop-delay", durationMs});
  }, 100);
  monitor.unref();
  recordMobilePerformance({event: "enabled"});
}

export async function measureMobileOperation<T>(phase: string, operation: () => Promise<T>, sessionId?: string): Promise<T> {
  if (!enabled) return operation();
  const begin = performance.now();
  recordMobilePerformance({event: "host-operation-start", phase, sessionId});
  let outcome = "error";
  try { const result = await operation(); outcome = "ok"; return result; }
  finally { recordMobilePerformance({event: "host-operation-end", phase, sessionId, durationMs: performance.now() - begin, outcome}); }
}
