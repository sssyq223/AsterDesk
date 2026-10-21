import { watch, type FSWatcher } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Watches one repository so the Git panel can react to commits, pushes,
 * checkouts and edits without polling for them.
 *
 * `.git` is the interesting half: `index`, `HEAD`, `refs/**` and the packed refs
 * files all move when the host or another tool commits, fetches or switches
 * branches. The working tree is watched too, but shallowly on purpose - a
 * recursive watch over a large checkout is expensive, and a stale dirty-file
 * list is corrected by the next event anyway.
 */

export type GitWatchListener = (root: string) => void;

type Entry = {
  closers: Array<() => void>;
  timer: NodeJS.Timeout | undefined;
};

const COALESCE_MS = 250;

/** Repo-local paths whose churn is noise (lock files, temp objects, logs). */
function isNoise(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (!base) return true;
  if (base.endsWith(".lock")) return true;
  // `fs.watch` reports paths relative to the watched directory, so watching
  // `.git` yields `objects/ab/cdef` and the directory events `objects/ab` and
  // `objects` alongside it. Every one of those is object churn.
  if (segments.includes("objects")) return true;
  if (segments[0] === "logs") return true;
  return false;
}

export class GitProjectWatcher {
  private readonly entries = new Map<string, Entry>();
  private readonly onChanged: GitWatchListener;

  constructor(onChanged: GitWatchListener) {
    this.onChanged = onChanged;
  }

  /** Start watching a repository root, replacing any other root.
   *
   * Only the panel's current project needs live updates, so keeping every
   * visited repository watched would leak one recursive watcher per project
   * switch for no benefit.
   */
  watch(root: string): void {
    const key = normalize(root);
    if (!key) return;
    for (const other of Array.from(this.entries.keys())) {
      if (other !== key) this.unwatch(other);
    }
    if (this.entries.has(key)) return;
    const entry: Entry = { closers: [], timer: undefined };

    const emit = (relativePath: string) => {
      if (isNoise(relativePath)) return;
      if (entry.timer) clearTimeout(entry.timer);
      // A commit touches HEAD, index and refs within a few milliseconds; one
      // notification per burst keeps the renderer from thrashing a full
      // `git status` per event.
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        this.onChanged(key);
      }, COALESCE_MS);
    };

    const attach = (path: string, recursive: boolean, skip: (relativePath: string) => boolean) => {
      if (!existsSync(path)) return;
      try {
        const watcher: FSWatcher = watch(path, { recursive }, (_event, filename) => {
          const relative = filename ? String(filename) : "";
          if (skip(relative)) return;
          emit(relative);
        });
        watcher.on("error", () => {
          /* A failing watch must never break the panel; polling still runs. */
        });
        entry.closers.push(() => watcher.close());
      } catch {
        /* Watching is best-effort: the slow poll remains as a fallback. */
      }
    };

    attach(join(key, ".git"), true, () => false);
    // Only the top level of the working tree: enough to notice edits, cheap
    // enough not to walk a whole checkout. `.git` is skipped here because the
    // recursive watch above already covers it, and the top-level watch would
    // otherwise report every object write a second time as `change .git`.
    attach(key, false, (relative) => {
      const first = relative.split(/[\\/]/).filter(Boolean)[0] ?? "";
      return first === ".git";
    });

    if (entry.closers.length === 0) return;
    this.entries.set(key, entry);
  }

  /** Stop watching a root, e.g. when the active project changes. */
  unwatch(root: string): void {
    const key = normalize(root);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    for (const close of entry.closers) close();
    this.entries.delete(key);
  }

  dispose(): void {
    for (const root of Array.from(this.entries.keys())) this.unwatch(root);
  }
}

function normalize(root: string): string {
  return root.replace(/\\/g, "/").replace(/\/+$/, "");
}
