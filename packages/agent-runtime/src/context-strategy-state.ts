import type { ContextStrategyContext } from "@asterdesk/plugin-sdk";
import type { RuntimeHost } from "./host-client.js";
import { estimateText } from "./context-plan.js";

type Snapshot = { history: string; revision: string; values: Record<string, string> };
export type StrategyLease = Readonly<{ sessionId: string; pluginId: string; strategyId: string; leaseId: string; leaseGeneration: number }>;
export type StrategyOperation = StrategyLease & Readonly<{ operationId: string; operationGeneration: number }>;

export function nextStrategyGeneration(current: number): number {
  if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Context strategy generation exhausted");
  }
  return current + 1;
}

/** Per-operation staging only. Rust owns the durable snapshot and history revision. */
export async function strategyContext(
  host: RuntimeHost, owner: StrategyOperation, signal: AbortSignal,
) {
  signal.throwIfAborted();
  owner = Object.freeze({ ...owner });
  const snapshot = structuredClone(await host.call<Snapshot>("contextStrategy.read", owner));
  signal.throwIfAborted();
  if (typeof snapshot?.history !== "string" || typeof snapshot.revision !== "string" ||
      !snapshot.values || Array.isArray(snapshot.values) || typeof snapshot.values !== "object") {
    throw new Error("Invalid context state snapshot");
  }
  let dirty = false;
  let pageCount = 0;
  let sealed = false;
  function check() {
    signal.throwIfAborted();
    if (sealed) throw new Error("Context strategy operation has ended");
  }
  function read(key: string) {
    check();
    if (typeof key !== "string" || !key || Buffer.byteLength(key) > 128) throw new Error("Invalid context state key");
    return snapshot.values;
  }
  const context: ContextStrategyContext = {
    signal, estimate: estimateText,
    state: {
      async get(key) {
        const values = read(key);
        return Object.hasOwn(values, key) ? values[key] : undefined;
      },
      async set(key, value) {
        const values = read(key);
        if (value !== undefined && (typeof value !== "string" || Buffer.byteLength(value) > 256 * 1024)) {
          throw new Error("Invalid context state value");
        }
        const next = { ...values };
        if (value === undefined) delete next[key];
        else Object.defineProperty(next, key, { value, writable: true, enumerable: true, configurable: true });
        if (Object.keys(next).length > 128 || Buffer.byteLength(JSON.stringify(next)) > 256 * 1024) {
          throw new Error("Context state quota exceeded");
        }
        snapshot.values = next;
        dirty = true;
      },
    },
    history: {
      async read(beforeItemId) {
        check();
        if (++pageCount > 8 || (beforeItemId !== undefined && typeof beforeItemId !== "string")) {
          throw new Error("Invalid context history page");
        }
        const page = await host.call<Awaited<ReturnType<ContextStrategyContext["history"]["read"]>>>(
          "contextStrategy.history", { ...owner, beforeItemId },
        );
        check();
        return structuredClone(page);
      },
    },
  };
  return {
    context,
    stage() {
      check();
      sealed = true;
      return { ...owner, history: snapshot.history, revision: snapshot.revision,
        ...(dirty ? { values: snapshot.values } : {}) };
    },
  };
}
