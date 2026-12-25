/** Local presentation state, never a draft or a transcript. One line per session. */
const PREFIX = "pi.desktop.tabPrediction.v1:";
export const PREDICTOR_ID = "pi.tab-prediction";

type SavedLine = { turnId: string; text: string; modelKey?: string };

export class TabPredictionCache {
  private readonly storage?: Storage;

  constructor(storage?: Storage) {
    this.storage = storage;
  }

  private use<T>(action: (store: Storage) => T): T | undefined {
    try {
      const store = this.storage ?? (typeof window === "undefined" ? undefined : window.localStorage);
      if (store) return action(store);
    } catch {
      console.warn("Tab prediction storage unavailable");
    }
  }

  read(sessionId: string): SavedLine | undefined {
    return this.use(store => {
      const key = PREFIX + sessionId;
      const raw = store.getItem(key);
      if (raw === null) return;
      try {
        const row = raw.length <= 8192 && JSON.parse(raw);
        if (row && typeof row.turnId === "string" && row.turnId.trim() && row.turnId.length <= 128 &&
            (row.modelKey === undefined || (typeof row.modelKey === "string" && row.modelKey.length <= 512)) &&
            typeof row.text === "string" && row.text.trim() && Array.from(row.text).length <= 120 &&
            !/[\p{Cc}\p{Zl}\p{Zp}\uFFFC]/u.test(row.text)) {
          return { text: row.text, turnId: row.turnId, modelKey: row.modelKey };
        }
      } catch {
        // Drop corrupt or partial records, never print private text.
      }
      store.removeItem(key);
    });
  }

  save(sessionId: string, line: SavedLine): void {
    this.use(store => store.setItem(PREFIX + sessionId, JSON.stringify(line)));
  }

  clear(sessionId?: string): void {
    this.use(store => {
      if (sessionId !== undefined) return store.removeItem(PREFIX + sessionId);
      for (let i = store.length - 1; i >= 0; i--) {
        const key = store.key(i);
        if (key?.startsWith(PREFIX)) store.removeItem(key);
      }
    });
  }
}

export const tabPredictionCache = new TabPredictionCache();
