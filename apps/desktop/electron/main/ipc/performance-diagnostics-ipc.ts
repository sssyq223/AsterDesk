import { app, powerMonitor } from "electron";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { IPC } from "@asterdesk/shared";
import { createPerformanceWriter } from "../performance-diagnostics";
import type { BrowserWindow } from "electron";
import type { IpcRegistrar } from "./types";

export function registerPerformanceDiagnostics({ registrar, dataDir, getMainWindow }: {
  registrar: IpcRegistrar; dataDir: string; getMainWindow: () => BrowserWindow | null;
}): void {
  const enabled = app.commandLine.hasSwitch("performance-diagnostics");
  const runId = randomUUID();
  const build = app.getAppPath().match(/[\\/]release-(\d{8}-[a-z0-9.-]+)[\\/]/i)?.[1] ?? app.getVersion();
  const write = createPerformanceWriter(dataDir, runId, build);
  let heartbeat = 0;
  let lastBatch = -Infinity;
  registrar.handleWithEvent(IPC.invoke.performanceDiagnostics, async (event, payload?: unknown) => {
    registrar.assertMainWindowSender(event);
    if (payload === undefined) return { enabled, runId };
    if (!enabled || !Array.isArray(payload) || payload.length > 64 || performance.now() - lastBatch < 500) return false;
    lastBatch = performance.now();
    heartbeat = performance.now();
    return write("renderer", payload);
  });
  if (!enabled) return;
  const started = performance.now();
  const delay = monitorEventLoopDelay({ resolution: 100 });
  delay.enable();
  const record = (event: string) => { void write("main", [{ event, pid: process.pid, uptimeMs: performance.now() - started }]); };
  record("start");
  let watched: BrowserWindow | null = null;
  const unresponsive = () => record("unresponsive");
  const responsive = () => record("responsive");
  const suspend = () => { record("suspend"); delay.reset(); };
  const resume = () => { record("resume"); delay.reset(); heartbeat = 0; };
  powerMonitor.on("suspend", suspend);
  powerMonitor.on("resume", resume);
  const timer = setInterval(() => {
    try {
      const win = getMainWindow();
      if (win !== watched) {
        watched?.removeListener("unresponsive", unresponsive);
        watched?.removeListener("responsive", responsive);
        watched = win;
        win?.on("unresponsive", unresponsive);
        win?.on("responsive", responsive);
      }
      const memory = process.memoryUsage();
      const rows: unknown[] = [{ event: "sample", pid: process.pid, uptimeMs: performance.now() - started,
        heapBytes: memory.heapUsed, rssBytes: memory.rss, loopMaxMs: delay.max / 1e6,
        loopP99Ms: delay.percentile(99) / 1e6, heartbeatAgeMs: heartbeat ? performance.now() - heartbeat : performance.now() - started,
        visible: !!win && !win.isDestroyed() && win.isVisible(), focused: !!win && !win.isDestroyed() && win.isFocused() }];
      delay.reset();
      for (const metric of app.getAppMetrics().slice(0, 48)) rows.push({ event: "sample", pid: metric.pid,
        processType: ["Browser", "Tab", "GPU", "Utility"].includes(metric.type) ? metric.type : "other",
        cpuPercent: metric.cpu.percentCPUUsage, workingSetBytes: metric.memory.workingSetSize * 1024,
        privateBytes: (metric.memory.privateBytes ?? 0) * 1024 });
      void write("main", rows);
    } catch { /* Diagnostics never affect application lifecycle. */ }
  }, 15000);
  timer.unref();
  app.once("will-quit", () => {
    clearInterval(timer); delay.disable();
    powerMonitor.removeListener("suspend", suspend); powerMonitor.removeListener("resume", resume);
    watched?.removeListener("unresponsive", unresponsive); watched?.removeListener("responsive", responsive);
    record("stop");
  });
}
