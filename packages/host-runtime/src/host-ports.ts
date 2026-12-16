import { basename } from "node:path";

import type {
  PendingToolRequest,
  QueueStore,
  QueuedTurnRecord,
  SessionPort,
  SessionSummary,
} from "@asterdesk/agent-host";
import { RacpError } from "@asterdesk/agent-host";
import type { RacpItemSummary, RacpPermissionMode, UiMessage } from "@asterdesk/shared";

/** Rust host-core over stdio JSON-RPC, as the ports below need it. */
export type HostRpc = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

export type HostSessionRecord = {
  id: string;
  title?: string;
  personalAssistant?: boolean;
  projectId?: string;
  projectPath?: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  mode?: string;
  permissionMode?: string;
  planningState?: string;
  createdAt?: string;
  updatedAt?: string;
  messages?: UiMessage[];
  messageCount?: number;
  messageStart?: number;
  messageEnd?: number;
  hasMoreBefore?: boolean;
  hasMoreAfter?: boolean;
  compaction?: { throughMessageId: string };
  compactions?: { throughMessageId: string }[];
  historyTurns?: { turnId: string; request?: UiMessage; partialBefore: boolean; partialAfter: boolean; steps?: number; durationMs?: number }[];
};

export function requireHostRpc(getHost: () => HostRpc | null): HostRpc {
  const host = getHost();
  if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
  return host;
}

export function toSessionSummary(record: HostSessionRecord): SessionSummary {
  const mode = record.mode === "plan" || record.mode === "goal" ? record.mode : "agent";
  const permissionMode: RacpPermissionMode =
    record.permissionMode === "accept-edits" || record.permissionMode === "auto" ? record.permissionMode : "ask";
  const planningState =
    record.planningState === "planning" || record.planningState === "awaiting_approval"
      ? record.planningState
      : "inactive";
  return {
    id: record.id,
    ...(record.personalAssistant === true ? { personalAssistant: true } : {}),
    title: record.title ?? "",
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.projectPath ? { workspaceLabel: basename(record.projectPath) } : {}),
    ...(record.providerId ? { providerId: record.providerId } : {}),
    ...(record.modelId ? { modelId: record.modelId } : {}),
    ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
    mode,
    permissionMode,
    planningState,
    createdAt: record.createdAt ?? new Date(0).toISOString(),
    updatedAt: record.updatedAt ?? record.createdAt ?? new Date(0).toISOString(),
  };
}

export function toRacpItem(message: UiMessage): RacpItemSummary {
  const turnId = (message as { turnId?: string }).turnId ?? "";
  return {
    id: message.id,
    turnId,
    itemType: "message",
    status: message.status === "streaming" ? "streaming" : "completed",
    createdAt: message.createdAt,
    ...(message.parentToolCallId ? { parentToolCallId: message.parentToolCallId } : {}),
    ...(message.agentName ? { agentName: message.agentName } : {}),
    content: message,
  };
}

/** Metadata and backward history windows owned by the canonical Rust transcript. */
export function createHostSessionPort(getHost: () => HostRpc | null): SessionPort {
  const usageReads = new Map<string, { host: HostRpc; fingerprint: string; promise: Promise<number | undefined> }>();
  async function fetchSession(host: HostRpc, sessionId: string, options: Record<string, unknown>): Promise<HostSessionRecord | null> {
    const result = await host.call<{ session?: HostSessionRecord | null }>("session.get", { id: sessionId, ...options });
    return result.session ?? null;
  }
  function contextTokens(host: HostRpc, record: HostSessionRecord): Promise<number | undefined> {
    const fingerprint = `${record.updatedAt ?? ""}:${record.messageCount ?? ""}`;
    const existing = usageReads.get(record.id);
    if (existing?.host === host && existing.fingerprint === fingerprint) return existing.promise;
    const entry = { host, fingerprint, promise: host.call<{ contextTokens?: number | null }>("session.getContext", { id: record.id, usageOnly: true })
      .then(result => typeof result.contextTokens === "number" && Number.isFinite(result.contextTokens) && result.contextTokens > 0 ? result.contextTokens : undefined) };
    usageReads.delete(record.id);
    usageReads.set(record.id, entry);
    if (usageReads.size > 64) usageReads.delete(usageReads.keys().next().value!);
    void entry.promise.catch(() => { if (usageReads.get(record.id) === entry) usageReads.delete(record.id); });
    return entry.promise;
  }
  async function readUsage(host: HostRpc, record: HostSessionRecord | null) {
    const [tokens, settings] = await Promise.all([
      record ? contextTokens(host, record) : undefined,
      host.call<{ contextUsageDisplay?: string }>("settings.get"),
    ]);
    return { ...(tokens !== undefined ? { contextTokens: tokens } : {}), display: settings?.contextUsageDisplay === "used" ? "used" as const : "remaining" as const };
  }
  return {
    async get(sessionId) {
      const host = getHost();
      if (!host) return null;
      const record = await fetchSession(host, sessionId, { summaryOnly: true });
      return record ? toSessionSummary(record) : null;
    },
    async history(sessionId, { limit, beforeItemId, beforeCursor, projection }) {
      const host = requireHostRpc(getHost);
      if (projection === "usage") {
        const record = await fetchSession(host, sessionId, { summaryOnly: true });
        return { items: [], hasMore: false, contextUsage: await readUsage(host, record) };
      }
      let before: number | undefined;
      if (beforeCursor) {
        try {
          const cursor = JSON.parse(Buffer.from(beforeCursor, "base64url").toString("utf8"));
          if (cursor.v !== 1 || cursor.sessionId !== sessionId || !Number.isSafeInteger(cursor.before) || cursor.before < 0) throw new Error("invalid cursor");
          before = cursor.before;
        } catch {
          throw new RacpError("INVALID_ARGUMENT", "history cursor does not belong to this session");
        }
      } else if (beforeItemId) {
        const anchor = await fetchSession(host, sessionId, { strictHistory: true, messageAround: beforeItemId, messageLimit: 1, historyByteBudget: 524_288 });
        if (!Number.isInteger(anchor?.messageEnd) || anchor!.messageEnd! <= 0) return { items: [], hasMore: false };
        before = anchor!.messageEnd! - 1;
      }
      const record = await fetchSession(host, sessionId, {
        strictHistory: true,
        messageLimit: Math.max(1, Math.min(200, Math.trunc(limit))),
        historyByteBudget: projection === "messages" ? 262_144 : 524_288,
        contentLimit: 16_000,
        toolContentLimit: projection === "messages" ? 2_048 : 8_000,
        ...(before !== undefined ? { messageBefore: before } : {}),
      });
      const hasMore = record?.hasMoreBefore === true && Number.isSafeInteger(record.messageStart) && record.messageStart! > 0;
      return {
        ...(projection === "messages" ? {} : { contextUsage: await readUsage(host, record) }),
        items: (record?.messages ?? []).map(toRacpItem),
        hasMore,
        ...(hasMore ? { nextCursor: Buffer.from(JSON.stringify({ v: 1, sessionId, before: record!.messageStart })).toString("base64url") } : {}),
        ...(record?.historyTurns ? { historyTurns: record.historyTurns } : {}),
      };
    },
    async readMessageChunk(sessionId, messageId, offset, limit) {
      const result = await requireHostRpc(getHost).call<{ text: string; nextOffset?: number } | null>("session.getMessageChunk", {
        id: sessionId, messageId, offset, limit: Math.max(1, Math.min(16_384, Math.trunc(limit))), projection: "display",
      });
      if (!result) throw new RacpError("NOT_FOUND", "message is not in this session");
      return result;
    },
  };
}

export type HostQueueEntry = {
  id: string;
  sessionId: string;
  principal: string;
  idempotencyKey?: string;
  inputHash: string;
  content: string;
  sessionMessageId?: string;
  attachments?: unknown;
  permissionMode: string;
  position: number;
  priority?: number;
  createdAt: string;
};

export function fromHostQueueEntry(entry: HostQueueEntry): QueuedTurnRecord {
  const permissionMode: RacpPermissionMode =
    entry.permissionMode === "accept-edits" || entry.permissionMode === "auto" ? entry.permissionMode : "ask";
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    principalSubject: entry.principal,
    content: entry.content,
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    // Desktop immediate input persists its client ID in this reserved retry
    // key, so schema-v15 queues preserve the optimistic ID across restore.
    ...(entry.idempotencyKey?.startsWith("immediate:")
      ? { userMessageId: entry.idempotencyKey.slice("immediate:".length) } : {}),
    ...(Array.isArray(entry.attachments) ? { attachments: entry.attachments as QueuedTurnRecord["attachments"] } : {}),
    effectivePermissionMode: permissionMode,
    ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
    inputHash: entry.inputHash,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    createdAt: Date.parse(entry.createdAt) || 0,
  };
}

/** The Host-owned turn queue persisted by host-core (schema v15, ADR 0213). */
export function createHostQueueStore(getHost: () => HostRpc | null, maxPerSession?: number): QueueStore {
  return {
    async editText(id, content) {
      const result = await requireHostRpc(getHost).call<{updated: boolean}>("session.queueEditText", {id, content});
      return result.updated;
    },
    async listAll() {
      const host = getHost();
      if (!host) return [];
      const result = await host.call<{ entries?: HostQueueEntry[] }>("session.queueList", {});
      return (result.entries ?? []).map(fromHostQueueEntry);
    },
    async push(record) {
      await requireHostRpc(getHost).call("session.queuePush", {
        ...(maxPerSession === undefined ? {} : { maxPerSession }),
        id: record.id,
        sessionId: record.sessionId,
        principal: record.principalSubject,
        ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
        inputHash: record.inputHash,
        content: record.content,
        ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
        ...(record.attachments ? { attachments: record.attachments } : {}),
        permissionMode: record.effectivePermissionMode,
      });
    },
    async remove(id) {
      const result = await requireHostRpc(getHost).call<{ removed?: boolean }>("session.queueRemove", { id });
      return result.removed === true;
    },
    async prioritize(id) {
      await requireHostRpc(getHost).call("session.queuePrioritize", { id });
    },
    async reorder(id, direction) {
      const result = await requireHostRpc(getHost).call<{ moved?: boolean }>("session.queueReorder", {
        id,
        direction,
      });
      return result.moved === true;
    },
  };
}

/** Open tool requests as Host state (`permissions.pending`). */
export async function listPendingToolRequests(
  getHost: () => HostRpc | null,
  sessionId?: string,
): Promise<PendingToolRequest[]> {
  const host = getHost();
  if (!host) return [];
  const result = await host.call<{ requests?: PendingToolRequest[] }>("permissions.pending", {
    ...(sessionId ? { sessionId } : {}),
  });
  return result.requests ?? [];
}
