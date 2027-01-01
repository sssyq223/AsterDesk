import { checkKey, copyJson, isRecord, trackJson } from "./expert-json.mjs";

const MAX_CHANGES = 64; // session_experts/state.rs

/** One queue and one cache per activation. The host derives scope from the port. */
export function createExpertState(request) {
  const records = new Map();
  const dirty = new Map();
  const replacing = new Map();
  let tail = Promise.resolve();
  let timer;
  let backgroundError;
  let closed = false;

  function enqueue(work) {
    const result = tail.then(work);
    // A failed operation rejects its caller without poisoning later work.
    tail = result.then(() => {}, () => {});
    return result;
  }

  function checkOpen() {
    if (closed) throw new Error("Expert state is closed");
  }

  function checkCall(actual, expected) {
    checkOpen();
    if (actual !== expected) throw new TypeError("Invalid expert state arguments");
  }

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  async function persist() {
    const entries = [...dirty];
    for (let i = 0; i < entries.length; i += MAX_CHANGES) {
      const group = entries.slice(i, i + MAX_CHANGES);
      const changes = group.map(([key]) => ({ key, value: copyJson(records.get(key).value) }));
      await request("batch", { changes });
      for (const [key, revision] of group) {
        if (dirty.get(key) === revision) dirty.delete(key);
      }
    }
  }

  function mark(key) {
    dirty.set(key, Symbol());
    if (timer !== undefined || backgroundError) return;
    timer = setTimeout(() => {
      timer = undefined;
      enqueue(async () => {
        if (backgroundError) return;
        try { await persist(); }
        catch (error) { backgroundError = error; }
      });
    }, 200);
  }

  function flush() {
    return enqueue(async () => {
      cancelTimer();
      if (backgroundError) {
        const error = backgroundError;
        backgroundError = undefined;
        throw error; // Leave dirty revisions available for an explicit retry.
      }
      while (dirty.size) {
        await persist();
        cancelTimer();
      }
    });
  }

  async function read(key) {
    const { value } = await request("read", { key });
    return copyJson(value);
  }

  function replace(change) {
    // Block writes through old references immediately, even before the queue
    // runs. Restore them on failure only if no later replacement is pending.
    const { key } = change;
    replacing.set(key, change);
    return enqueue(async () => {
      try {
        await request("batch", { changes: [change] });
        records.delete(key);
        dirty.delete(key);
        if (!dirty.size) cancelTimer();
      } finally {
        if (replacing.get(key) === change) replacing.delete(key);
      }
    });
  }

  const state = Object.freeze({
    async list() {
      checkCall(arguments.length, 0);
      return enqueue(async () => {
        const { keys } = await request("list", {});
        return [...new Set([...keys, ...dirty.keys()])].sort();
      });
    },
    async get(key) {
      checkCall(arguments.length, 1);
      checkKey(key);
      return enqueue(() => dirty.has(key) ? copyJson(records.get(key).value) : read(key));
    },
    async set(key, value) {
      checkCall(arguments.length, 2);
      checkKey(key);
      return replace({ key, value: copyJson(value) });
    },
    async delete(key) {
      checkCall(arguments.length, 1);
      checkKey(key);
      return replace({ key, delete: true });
    },
    async readFile(name) {
      checkCall(arguments.length, 1);
      if (typeof name !== "string") throw new TypeError("Invalid expert file name");
      return enqueue(async () => {
        const { content } = await request("readFile", { name });
        return content ?? undefined;
      });
    },
    async writeFile(name, content) {
      checkCall(arguments.length, 2);
      if (typeof name !== "string" || typeof content !== "string") throw new TypeError("Invalid expert file arguments");
      await enqueue(() => request("writeFile", { name, content }));
    },
    async deleteFile(name) {
      checkCall(arguments.length, 1);
      if (typeof name !== "string") throw new TypeError("Invalid expert file name");
      await enqueue(() => request("deleteFile", { name }));
    },
    async auto(key, defaultValue) {
      checkCall(arguments.length, 2);
      checkKey(key);
      if (!isRecord(defaultValue)) throw new TypeError("Expected an expert JSON object");
      const fallback = copyJson(defaultValue);
      return enqueue(async () => {
        if (records.has(key)) return records.get(key).proxy;
        const value = (await read(key)) ?? fallback;
        if (!isRecord(value)) throw new TypeError("Expected an expert JSON object");
        const record = { value };
        record.proxy = trackJson(value, () => {
          checkOpen();
          if (records.get(key) !== record || replacing.has(key)) throw new Error("Stale expert state reference");
        }, () => mark(key));
        records.set(key, record);
        return record.proxy;
      });
    },
    async flush() {
      checkCall(arguments.length, 0);
      return flush();
    },
  });

  return { state, flush, close() { closed = true; cancelTimer(); } };
}
