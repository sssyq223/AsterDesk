import { watch as fsWatch, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

/**
 * Debounce window for a source edit. Editors write several files in a burst
 * (save-all, formatter, bundler), and a plugin reload kills a process — one
 * reload per burst, not one per file.
 */
export const RELOAD_DEBOUNCE_MS = 300;

/**
 * Recursive watches are not free (one FSEvents stream or inotify tree each),
 * and nobody develops sixteen plugins at once. Past the cap we log and stop.
 */
export const MAX_WATCHED_PLUGINS = 16;

/** Directories a plugin's own build output and tooling live in. */
export const IGNORED_WATCH_DIRS = ["node_modules", ".git", "dist", "target", ".native-cache"];

export type WatchHandle = { close: () => void };

export type WatchFactory = (
  dir: string,
  onEvent: (relative: string) => void,
) => WatchHandle;

export type DevPluginWatcherDeps = {
  /** Re-runs the plugin from disk. Never rejects: it reports through audit. */
  reload: (pluginId: string) => Promise<void>;
  /** Diagnostics: watcher could not start, or the cap was reached. */
  onProblem?: (pluginId: string, message: string) => void;
  /** Injected in tests; defaults to a recursive `fs.watch`. */
  watch?: WatchFactory;
  debounceMs?: number;
  max?: number;
  /** Active turns and plugin RPCs must settle before an automatic source reload. */
  isBusy?: (pluginId: string) => boolean;
  /** The source event that led to a content-changing automatic reload. */
  onChange?: (pluginId: string, relative: string) => void;
};

/**
 * Build output and VCS noise must not trigger a reload: a plugin that writes
 * into its own `dist/` while loading would otherwise reload forever.
 */
export function isIgnoredWatchPath(relative: string): boolean {
  if (!relative) return true;
  const segments = relative.split(/[\\/]/);
  if (segments.some((segment) => IGNORED_WATCH_DIRS.includes(segment))) return true;
  const file = segments[segments.length - 1] ?? "";
  // Editor scratch files: JetBrains `___jb_tmp___`, vim `4913`, macOS metadata.
  return file === ".DS_Store" || file.endsWith("~") || file.includes("___jb_") || file.endsWith(".log");
}

/** Compare content, not filesystem notifications (which can be metadata-only). */
function sourceDigest(dir: string): string {
  const hash = createHash("sha256");
  const visit = (relative: string) => {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (isIgnoredWatchPath(name)) continue;
      // Do not traverse symlinks outside the approved development directory.
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) {
        hash.update(name).update("\0");
        hash.update(createHash("sha256").update(readFileSync(join(dir, name))).digest());
      }
    }
  };
  visit("");
  return hash.digest("hex");
}

/** Recursive where the platform allows it, flat where it does not. */
const defaultWatch: WatchFactory = (dir, onEvent) => {
  const listener = (_event: string, filename: string | Buffer | null) => {
    onEvent(typeof filename === "string" ? filename : (filename?.toString() ?? ""));
  };
  try {
    return fsWatch(dir, { recursive: true }, listener);
  } catch {
    // Older Linux kernels reject recursive watches; the plugin root still
    // covers manifest.json and the entry point, which is most of the loop.
    return fsWatch(dir, listener);
  }
};

/**
 * Watches development plugin directories and asks for a reload when their
 * sources change, so editing a plugin never means re-picking its folder.
 */
export class DevPluginWatcher {
  private watches = new Map<string, WatchHandle>();
  private timers = new Map<string, NodeJS.Timeout>();
  private sources = new Map<string, { dir: string; digest: string }>();
  private reloading = new Set<string>();
  private readonly watch: WatchFactory;
  private readonly debounceMs: number;
  private readonly max: number;
  private readonly deps: DevPluginWatcherDeps;

  // Plain field assignment, not a parameter property: the desktop tests import
  // this module through Node's strip-only TypeScript support, which rejects
  // `constructor(private deps: …)`.
  constructor(deps: DevPluginWatcherDeps) {
    this.deps = deps;
    this.watch = deps.watch ?? defaultWatch;
    this.debounceMs = deps.debounceMs ?? RELOAD_DEBOUNCE_MS;
    this.max = deps.max ?? MAX_WATCHED_PLUGINS;
  }

  get size(): number {
    return this.watches.size;
  }

  isWatching(pluginId: string): boolean {
    return this.watches.has(pluginId);
  }

  /** Idempotent: re-watching a plugin replaces its previous watch. */
  add(pluginId: string, dir: string): void {
    this.remove(pluginId);
    if (this.watches.size >= this.max) {
      this.deps.onProblem?.(
        pluginId,
        `watcher limit reached (${this.max}); edits will need a manual reload`,
      );
      return;
    }
    try {
      const digest = sourceDigest(dir);
      const handle = this.watch(dir, (relative) => this.onEvent(pluginId, relative));
      this.sources.set(pluginId, { dir, digest });
      this.watches.set(pluginId, handle);
    } catch (error) {
      this.deps.onProblem?.(pluginId, `watch failed: ${(error as Error).message}`);
    }
  }

  remove(pluginId: string): void {
    this.sources.delete(pluginId);
    const timer = this.timers.get(pluginId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(pluginId);
    }
    const handle = this.watches.get(pluginId);
    if (!handle) return;
    this.watches.delete(pluginId);
    try {
      handle.close();
    } catch {
      // Already closed by the platform.
    }
  }

  disposeAll(): void {
    for (const pluginId of [...this.watches.keys()]) this.remove(pluginId);
  }

  private onEvent(pluginId: string, relative: string): void {
    if (isIgnoredWatchPath(relative)) return;
    const existing = this.timers.get(pluginId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(pluginId);
      const source = this.sources.get(pluginId);
      if (!source || !this.watches.has(pluginId)) return;
      if (this.deps.isBusy?.(pluginId) || this.reloading.has(pluginId)) {
        this.onEvent(pluginId, relative);
        return;
      }
      let digest: string;
      try {
        digest = sourceDigest(source.dir);
      } catch (error) {
        this.deps.onProblem?.(pluginId, `source scan failed: ${(error as Error).message}`);
        return;
      }
      if (digest === source.digest) return;
      source.digest = digest;
      this.reloading.add(pluginId);
      this.deps.onChange?.(pluginId, relative);
      void this.deps.reload(pluginId).catch((error) => {
        this.deps.onProblem?.(pluginId, `reload failed: ${(error as Error).message}`);
      }).finally(() => this.reloading.delete(pluginId));
    }, this.debounceMs);
    // A pending reload must not hold the app open at quit.
    timer.unref?.();
    this.timers.set(pluginId, timer);
  }
}
