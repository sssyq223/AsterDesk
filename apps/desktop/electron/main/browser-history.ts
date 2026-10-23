import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export type BrowserHistoryEntry = { url: string; title: string; visits: number; lastVisited: number };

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

export class BrowserHistory {
  private entries: BrowserHistoryEntry[] | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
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
          visits: Math.max(1, Math.min(1000000, Number(item.visits) || 1)), lastVisited: item.lastVisited });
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

  record(rawUrl: string, title: string, now = Date.now()) {
    return this.run(async () => {
      const url = historyUrl(rawUrl);
      if (!url) return;
      const previous = this.entries!.find((entry) => entry.url === url);
      // Reloads/duplicate completion events should not inflate recommendations.
      const visits = previous ? previous.visits + (now - previous.lastVisited >= 30000 ? 1 : 0) : 1;
      this.entries = [{ url, title: (title.trim() || new URL(url).hostname).slice(0, 200),
        visits: Math.min(visits, 1000000), lastVisited: now }, ...this.entries!.filter((entry) => entry.url !== url)]
        .sort((a, b) => b.lastVisited - a.lastVisited).slice(0, 100);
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
