import { app, dialog, type BrowserWindow, type RenderProcessGoneDetails } from "electron";
import { catalogs, resolveLocale } from "@asterdesk/i18n";
import type { Logger } from "./logger";

const RETRY_DELAY_MS = 2_000;
const HEALTHY_RUNNING_MS = 60_000;
const MAX_AUTOMATIC_RELOADS = 4;

type RecoveryOptions = {
  window: BrowserWindow;
  isCurrent: () => boolean;
  isQuitting: () => boolean;
  isCloseAllowed: () => boolean;
  getLocale: () => string;
  logger: Pick<Logger, "app">;
};

/** One owner per main window; reloading never replays agent or outbox commands. */
export function installRendererRecovery({
  window, isCurrent, isQuitting, isCloseAllowed, getLocale, logger,
}: RecoveryOptions): { dispose: () => void } {
  const contents = window.webContents;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let crashes = 0;
  let stopped = false;
  let prompted = false;
  let healthySince: number | null = null;
  let lastAttempt = -Infinity;

  const cancelTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const safe = () => !disposed && isCurrent() && !isQuitting() && !isCloseAllowed()
    && !window.isDestroyed() && !contents.isDestroyed();
  const report = (message: string, error: unknown) => {
    logger.app("lifecycle", "error", message, {
      data: { error: error instanceof Error ? error.message : String(error) },
    });
  };

  const stop = async () => {
    stopped = true;
    cancelTimer();
    if (prompted || !safe()) return;
    prompted = true;
    const expected = generation;
    logger.app("lifecycle", "warn", "renderer automatic recovery stopped", { data: { crashes } });
    try {
      const labels = catalogs[resolveLocale(getLocale())];
      const { response } = await dialog.showMessageBox(window, {
        type: "error",
        title: labels.app.shellName,
        message: labels.app.uiCrashed,
        buttons: [labels.common.retry, labels.common.cancel],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      // One explicit retry, not a fresh automatic budget. A real healthy run
      // can re-arm recovery; dismissing this dialog leaves it stopped.
      if (response === 0 && generation === expected && safe()) schedule(true);
    } catch (error) {
      report("renderer recovery dialog failed", error);
    }
  };

  const schedule = (manual = false) => {
    cancelTimer();
    const expected = generation;
    timer = setTimeout(() => {
      timer = null;
      if (!safe()) { dispose(); return; }
      if (expected !== generation || (stopped && !manual)) return;
      lastAttempt = Date.now();
      logger.app("lifecycle", "info", "reloading main renderer", { data: { crashes, manual } });
      try {
        // Use the existing committed URL, including its route. Never replace
        // it with the startup URL or submit application commands here.
        contents.reload();
      } catch (error) {
        report("main renderer reload failed", error);
        void stop();
      }
    }, Math.max(RETRY_DELAY_MS, lastAttempt + RETRY_DELAY_MS - Date.now()));
  };

  const onGone = (_event: Electron.Event, details: RenderProcessGoneDetails) => {
    if (!safe()) { dispose(); return; }
    const healthy = healthySince !== null && Date.now() - healthySince >= HEALTHY_RUNNING_MS
      && !contents.isLoading();
    healthySince = null;
    generation++;
    cancelTimer();
    // Clean exits are normal. Intentional kills are excluded by safe() above;
    // an unexpected kill, abnormal exit, OOM, or launch failure can recover.
    if (details.reason === "clean-exit") return;
    if (healthy) { crashes = 0; stopped = false; prompted = false; }
    if (stopped) return;
    crashes++;
    logger.app("lifecycle", "warn", "main renderer exited unexpectedly", {
      data: { reason: details.reason, exitCode: details.exitCode, crashes },
    });
    if (crashes > MAX_AUTOMATIC_RELOADS) void stop();
    else schedule();
  };
  const onLoading = () => {
    healthySince = null;
    generation++;
    cancelTimer();
  };
  const onLoaded = () => {
    // Finishing load is only the start of probation, not proof of health.
    if (safe() && healthySince === null) healthySince = Date.now();
  };
  const onUnresponsive = () => { healthySince = null; };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation++;
    cancelTimer();
    contents.removeListener("render-process-gone", onGone);
    contents.removeListener("did-start-loading", onLoading);
    contents.removeListener("did-finish-load", onLoaded);
    contents.removeListener("unresponsive", onUnresponsive);
    contents.removeListener("destroyed", dispose);
    window.removeListener("closed", dispose);
    app.removeListener("will-quit", dispose);
  };
  contents.on("render-process-gone", onGone);
  contents.on("did-start-loading", onLoading);
  contents.on("did-finish-load", onLoaded);
  contents.on("unresponsive", onUnresponsive);
  contents.on("destroyed", dispose);
  window.on("closed", dispose);
  app.on("will-quit", dispose);
  return { dispose };
}
