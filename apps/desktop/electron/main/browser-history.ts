import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { faviconOrigin, isRemoteFavicon } from "./favicon-data";

export type BrowserHistoryEntry = { url: string; title: string; visits: number; lastVisited: number; favicon?: string };

export function historyUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    // Do not persist OAuth/login callbacks or URLs carrying credentials.
    if ([...url.searchParams.keys()].some((key) => /token|password|secret|authorization|^code$|^state$/i.test(key))) return null;
    if (/token|password|secret|authorization|(?:^|[&#])code=/i.test(url.hash)) return null;
    return url.href;
  } catch { return null; }
}

export function historyFavicon(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw.length <= 65536 && /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i.test(raw)) return raw;
  return historyUrl(raw) ?? undefined;
}

export class BrowserHistory {
  private entries: BrowserHistoryEntry[] | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  /** Origins already asked for a fallback icon, whether or not one was found. */
  private readonly iconProbes = new Map<string, boolean>();

  constructor(file: string) { this.file = file; }

  private async load() {
    if (this.entries) return;
    this.entries = [];
    try {
      const data: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (!Array.isArray(data)) return;
      const seen = new Set<string>();
      for (const item of data.slice(0, 100)) {
        const url = historyUrl(item?.url);
        if (!url || seen.has(url) || !Number.isFinite(item?.lastVisited)) continue;
        seen.add(url);
        this.entries.push({ url, title: String(item.title || new URL(url).hostname).slice(0, 200),
          visits: Math.max(1, Math.min(1000000, Number(item.visits) || 1)), lastVisited: item.lastVisited,
          ...(historyFavicon(item.favicon) ? { favicon: historyFavicon(item.favicon) } : {}) });
      }
    } catch { /* Missing or malformed history must not prevent browsing. */ }
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => { await this.load(); return fn(); });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async save() {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(`${this.file}.tmp`, JSON.stringify(this.entries), "utf8");
    await rename(`${this.file}.tmp`, this.file);
  }

  private ranked() {
    return [...this.entries!].sort((a, b) => b.visits - a.visits || b.lastVisited - a.lastVisited)
      .slice(0, 8).map((entry) => ({ ...entry }));
  }

  list() { return this.run(async () => this.ranked()); }

  /**
   * The icon to show for an entry, inlined so the plugin view can render it.
   *
   * Returns `undefined` when there is nothing to upgrade. `fetchIcon` reads the
   * bytes; it is injected so this module stays free of `electron` and of the
   * network policy. Origins are probed at most once per process: the fallback
   * guesses a well-known path, and a run of links to the same host must not
   * become a run of identical requests.
   */
  async ensureFavicon(
    entry: BrowserHistoryEntry,
    fetchIcon: (url: string) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    if (entry.favicon) {
      if (!isRemoteFavicon(entry.favicon)) return undefined;
      const inlined = await fetchIcon(entry.favicon);
      if (inlined) await this.updateFavicon(entry.url, inlined).catch(() => undefined);
      return inlined;
    }
    const origin = faviconOrigin(entry.url);
    if (!origin || this.iconProbes.has(origin)) return undefined;
    this.iconProbes.set(origin, true);
    const inlined = await fetchIcon(`${origin}/favicon.ico`);
    if (inlined) await this.updateFavicon(entry.url, inlined).catch(() => undefined);
    return inlined;
  }

  record(rawUrl: string, title: string, now = Date.now(), rawFavicon?: string) {
    return this.run(async () => {
      const url = historyUrl(rawUrl);
      if (!url) return;
      const previous = this.entries!.find((entry) => entry.url === url);
      const favicon = historyFavicon(rawFavicon) ?? previous?.favicon;
      // Reloads/duplicate completion events should not inflate recommendations.
      const visits = previous ? previous.visits + (now - previous.lastVisited >= 30000 ? 1 : 0) : 1;
      this.entries = [{ url, title: (title.trim() || new URL(url).hostname).slice(0, 200),
        visits: Math.min(visits, 1000000), lastVisited: now, ...(favicon ? { favicon } : {}) }, ...this.entries!.filter((entry) => entry.url !== url)]
        .sort((a, b) => b.lastVisited - a.lastVisited).slice(0, 100);
      await this.save();
    });
  }

  updateFavicon(rawUrl: string, rawFavicon: string) {
    return this.run(async () => {
      const url = historyUrl(rawUrl);
      const favicon = historyFavicon(rawFavicon);
      const entry = this.entries!.find((item) => item.url === url);
      // Icon events can arrive after finish-load or after clear/remove. They
      // update existing metadata only, never visits or deleted history.
      if (!entry || !favicon || entry.favicon === favicon) return;
      entry.favicon = favicon;
      await this.save();
    });
  }

  remove(rawUrl: unknown) {
    return this.run(async () => {
      const url = historyUrl(rawUrl);
      this.entries = this.entries!.filter((entry) => entry.url !== url);
      await this.save();
      return this.ranked();
    });
  }

  clear() {
    return this.run(async () => { this.entries = []; await this.save(); return this.ranked(); });
  }
}
