import { randomUUID } from "node:crypto";
import {
  THINKING_LEVELS,
  type AgentStatus,
  type AppSettings,
  type SessionCollaborationDelivery,
  type SessionCollaborationMessage,
  type SessionCollaborationSummary,
  type ThinkingLevel,
} from "@asterdesk/shared";
import { DESKTOP_PRINCIPAL, type AgentHostBridge } from "../agent-host-bridge";
import { listReadyPluginModels, parsePluginModelKey } from "../plugin-agent-complete";
import type { McpControlInvokeInput } from "../mcp-control";

export const DESKTOP_ASSISTANT = "asterdesk.desktop-assistant";
type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Sidecar = { call<T>(method: string, params: Record<string, unknown>): Promise<T> };
export type AssistantTaskGrant = {
  id: string; taskId: string; sourceSessionId: string; sourceTurnId: string; pluginId: string;
  projectPath: string; permissionCeiling: string; providerId: string; modelId: string;
  thinkingLevel?: ThinkingLevel;
  createdAt: number; expiresAt: number; maxDeliveries: number; revokedAt: number | null;
};

/** Project only coarse, receipt-bound retry state; never expose provider diagnostics. */
function collaborationRetryActivity(
  live: AgentStatus | undefined,
  sessionId: string,
  receipt: { messageId: string; status: string; turnId?: string } | undefined,
): SessionCollaborationSummary["activity"] {
  if (!live?.isRunning || live.sessionId !== sessionId || live.pendingToolConfirmations > 0 ||
      receipt?.status !== "running" || !receipt.turnId || live.currentTurnId !== receipt.turnId) return;
  const activity = live.activity;
  if (activity?.phase === "retrying" ||
      (activity?.phase === "waiting-model" && (activity.retryAttempt ?? 0) > 0)) {
    return { state: "retrying", messageId: receipt.messageId, turnId: receipt.turnId };
  }
}

/** Shared by the plugin and the sidebar: durable outcomes plus live activity. */
export async function readSessionCollaboration(
  host: Host,
  sidecar: Sidecar | null,
  sessionId: string,
  messageId?: string,
): Promise<SessionCollaborationSummary> {
  // Runtime availability must not hide a durable outcome. This hint is optional.
  const readLive = async () => {
    try { return (await sidecar?.call<{ status: AgentStatus }>("agent.getStatus", { sessionId }))?.status; }
    catch { return undefined; }
  };
  if (messageId) {
    const { message } = await host.call<{ message: SessionCollaborationMessage }>("session.collaboration.message", { messageId });
    if (!message || message.targetSessionId !== sessionId) throw new Error("Collaboration message does not belong to this session");
    // Settled and queued receipts never borrow activity from a newer worker turn.
    const live = message.status === "running" && message.turnId ? await readLive() : undefined;
    const result = { messageId: message.id, turnId: message.turnId, status: message.status, taskOutcome: message.taskOutcome };
    const activity = collaborationRetryActivity(live, sessionId, result);
    const waitingPermission = Boolean(
      message.status === "running" && message.turnId &&
      live?.isRunning && live.sessionId === sessionId &&
      live.currentTurnId === message.turnId && live.pendingToolConfirmations > 0,
    );
    return { sessionId, title: message.targetTitle, status: waitingPermission ? "waiting_permission" : message.status, observedAt: new Date().toISOString(),
      result, recentExchanges: [], ...(activity ? { activity } : {}) };
  }
  const [summary, live] = await Promise.all([
    host.call<SessionCollaborationSummary>("session.collaboration.status", { sessionId }),
    readLive(),
  ]);
  if (live?.sessionId === sessionId && live.isRunning) {
    const activity = collaborationRetryActivity(live, sessionId, summary.currentTask);
    return {
      ...summary,
      status: live.pendingToolConfirmations > 0 ? "waiting_permission" : "running",
      observedAt: new Date().toISOString(),
      ...(activity ? { activity } : {}),
    };
  }
  return summary;
}

export type SessionCollaborationDependencies = {
  getHost: () => Host | null;
  getSidecar: () => Sidecar | null;
  getBridge: () => AgentHostBridge | null;
  getActiveTurn: (sessionId: string) => string | undefined;
  flushTranscript: () => Promise<boolean>;
  isPluginLoaded: (pluginId: string) => boolean;
  isQuitting: () => boolean;
  onChanged: () => void;
  onDispatched?: (info: { sessionId: string; messageId: string; title: string }) => void;
  onSettled?: (sessionId: string) => void;
  log: (message: string, data: Record<string, unknown>) => void;
};

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code, errorCode: code });
}

function text(input: Record<string, unknown>, key: string, required = true): string | undefined {
  const value = input[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim()) fail("INVALID_ARGUMENT", `${key} must be a nonempty string`);
  return value.trim();
}

function messageKind(value: unknown): "task" | "message" {
  if (value === undefined) return "message";
  if (value !== "task" && value !== "message") fail("INVALID_ARGUMENT", "kind must be task or message");
  return value;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { code?: string; errorCode?: string; data?: { errorCode?: string } };
  return value.data?.errorCode ?? value.errorCode ?? value.code;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error) ?? String(error); } catch { return String(error); }
}

function delivery(message: SessionCollaborationMessage): SessionCollaborationDelivery {
  return {
    sessionId: message.targetSessionId,
    messageId: message.id,
    status: message.status,
    ...(message.turnId ? { turnId: message.turnId } : {}),
  };
}

/** Coordinates reviewed operations; Rust owns all identity and outcome state. */
export function createSessionCollaborationService(deps: SessionCollaborationDependencies) {
  const dispatching = new Map<string, Promise<SessionCollaborationDelivery>>();
  // Turn IDs awaiting settlement. The host keys the receipt by the turn row in
  // its own database, so an entry orphaned by a host restart is replayed there.
  const settlements = new Set<string>();
  let draining: Promise<void> | undefined;
  let dirty = false;

  function requireHost(): Host {
    if (deps.isQuitting()) fail("ABORTED", "The application is shutting down");
    const host = deps.getHost();
    if (!host) fail("HOST_UNAVAILABLE", "The host is unavailable");
    return host;
  }

  function checkCurrent(host: Host, signal?: AbortSignal): void {
    if (signal?.aborted || deps.isQuitting()) fail("ABORTED", "The session operation was cancelled");
    if (deps.getHost() !== host) fail("HOST_UNAVAILABLE", "The host restarted during the session operation");
  }

  function sender(input: McpControlInvokeInput): { pluginId: string; sourceSessionId: string; sourceTurnId: string } {
    const context = input.pluginContext;
    if (context?.pluginId === DESKTOP_ASSISTANT) fail("PERMISSION_DENIED", "Reserved desktop principal");
    if (!context?.sessionId || !context.turnId || !context.invocationId
      || deps.getActiveTurn(context.sessionId) !== context.turnId) {
      fail("PERMISSION_DENIED", "Sending requires an active, host-authenticated Agent tool invocation");
    }
    return { pluginId: context.pluginId, sourceSessionId: context.sessionId, sourceTurnId: context.turnId };
  }

  async function readyModels(host: Host) {
    const [listed, settings] = await Promise.all([
      host.call<{ providers: Parameters<typeof listReadyPluginModels>[0] }>("providers.list", { includeDisabled: false }),
      host.call<AppSettings>("settings.get"),
    ]);
    checkCurrent(host);
    return listReadyPluginModels(listed.providers, settings);
  }

  function foldModelName(value: string): string {
    return value
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/克劳德/g, "claude")
      .replace(/十四行诗/g, "sonnet")
      .replace(/奥普斯/g, "opus")
      .replace(/双子座/g, "gemini")
      .replace(/通义千问|千问/g, "qwen")
      .replace(/深度求索/g, "deepseek")
      .replace(/智谱/g, "glm");
  }

  function compactModelName(value: string): string {
    return foldModelName(value).replace(/[^\p{L}\p{N}]+/gu, "");
  }

  function matchReadyModel(models: ReturnType<typeof listReadyPluginModels>, query: string) {
    const trimmed = query.trim();
    const byKey = models.find(item => item.key === trimmed);
    if (byKey) return byKey;
    const names = (item: ReturnType<typeof listReadyPluginModels>[number]) =>
      [item.key, item.modelId, item.alias, item.label, `${item.providerName} ${item.modelId}`, `${item.providerName} ${item.alias ?? ""}`].filter(Boolean) as string[];
    const folded = foldModelName(trimmed);
    const exact = models.filter(item => names(item).some(name => foldModelName(name) === folded));
    if (exact.length === 1) return exact[0];
    const compacted = compactModelName(trimmed);
    if (!compacted) return undefined;
    const norm = models.filter(item => names(item).some(name => compactModelName(name) === compacted));
    if (norm.length === 1) return norm[0];
    const numbers = folded.match(/[\p{N}]+/gu) ?? [];
    const tokens = folded.match(/[\p{L}]+|[\p{N}]+/gu) ?? [];
    const partial = models.filter(item => names(item).some(name => {
      const f = foldModelName(name);
      const nums = f.match(/[\p{N}]+/gu) ?? [];
      if (numbers.length && !`.${nums.join(".")}.`.includes(`.${numbers.join(".")}.`)) return false;
      if (compactModelName(f).includes(compacted)) return true;
      const avail: readonly string[] = f.match(/[\p{L}]+|[\p{N}]+/gu) ?? [];
      return tokens.length > 0 && tokens.every(tok => avail.includes(tok));
    }));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      fail("MODEL_AMBIGUOUS", `Model "${trimmed}" matches multiple configured models (${partial.slice(0, 5).map(m => m.key).join(", ")}). Please specify an exact model key.`);
    }
    return undefined;
  }

  function validateThinkingLevel(requested: unknown, supported: readonly string[] | undefined, modelKey?: string): ThinkingLevel | undefined {
    if (requested === undefined || requested === null || requested === "") return undefined;
    if (typeof requested !== "string" || !THINKING_LEVELS.includes(requested as ThinkingLevel)) {
      fail("INVALID_ARGUMENT", `thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`);
    }
    if (supported?.length && !supported.includes(requested)) {
      fail("INVALID_ARGUMENT", `Model "${modelKey ?? "selected"}" does not support thinkingLevel "${requested}" (supported: ${supported.join(", ")})`);
    }
    return requested as ThinkingLevel;
  }

  async function selectSpawnModel(host: Host, sourceSessionId: string, requested?: string, signal?: AbortSignal, allowFuzzy = false) {
    const models = await readyModels(host);
    const current = requested ? undefined : await host.call<{
      session?: { providerId?: string; modelId?: string } | null;
    }>("session.get", { id: sourceSessionId, messageLimit: 1, contentLimit: 1 });
    checkCurrent(host, signal);
    const inherited = models.find(item => item.providerId === current?.session?.providerId && item.modelId === current?.session?.modelId);
    const chosen = requested
      ? (allowFuzzy ? matchReadyModel(models, requested) : models.find(item => item.key === requested))
      : inherited ?? models.find(item => item.isDefault);
    if (!chosen) fail("MODEL_NOT_CONFIGURED", requested ? `No configured model matches "${requested}"` : "No matching configured model is available");
    if (requested && !chosen.availableForSubagents && !chosen.isDefault) {
      fail("PERMISSION_DENIED", `Model "${chosen.key}" is not enabled for AI delegation. Turn on "Available for AI delegation" for it in model settings, or omit modelKey to inherit.`);
    }
    const parsed = parsePluginModelKey(chosen.key);
    if (!parsed) fail("MODEL_NOT_CONFIGURED", `Invalid model key "${chosen.key}"`);
    return { ...parsed, key: chosen.key, thinkingLevels: chosen.thinkingLevels };
  }

  async function dispatch(message: SessionCollaborationMessage, signal?: AbortSignal, durableTask = false, steer = false): Promise<SessionCollaborationDelivery> {
    const existing = dispatching.get(message.id);
    if (existing) return existing;
    const operation = (async () => {
      const host = requireHost();
      try {
        checkCurrent(host, signal);
        const current = (await host.call<{ message?: SessionCollaborationMessage }>(
          "session.collaboration.message", { messageId: message.id },
        )).message;
        checkCurrent(host, signal);
        if (!current) fail("NOT_FOUND", "Session message not found");
        if (current.status !== "queued") return delivery(current);
        const bridge = deps.getBridge();
        if (!bridge || !deps.getSidecar()) fail("HOST_UNAVAILABLE", "The Agent runtime is unavailable");
        const queued = bridge.queue.list(current.targetSessionId).find((entry) => entry.sessionMessageId === current.id);
        if (queued && !steer) return delivery(current);
        if (current.pluginId !== DESKTOP_ASSISTANT && !deps.isPluginLoaded(current.pluginId)) fail(current.kind === "completion" ? "PERMISSION_DENIED" : "ABORTED", "The sending plugin is no longer enabled");
        // beginTurn rechecks the persisted authorization ceiling at execution,
        // including when a queued turn resumes after settings have changed.
        const admission = queued ? undefined : await bridge.agentHost.startTurn(DESKTOP_PRINCIPAL, {
          sessionId: current.targetSessionId,
          input: { text: current.content, sessionMessageId: current.id },
          admission: "queue",
          idempotencyKey: `session-message:${current.id}`,
          context: { requestId: `session-message:${current.id}` },
        });
        const queuedId = queued?.id ?? (admission?.turn.status === "queued" ? admission.turn.id : undefined);
        const immediate = steer && queuedId
          ? await bridge.agentHost.sendQueuedNow(DESKTOP_PRINCIPAL, queuedId) : undefined;
        checkCurrent(host);
        const accepted = (await host.call<{ message: SessionCollaborationMessage }>(
          "session.collaboration.message", { messageId: current.id },
        )).message;
        if (signal?.aborted) await cancel(host, { sessionId: current.targetSessionId, messageId: current.id });
        else if (accepted.kind === "task" && (accepted.status === "running" || accepted.status === "queued")) {
          deps.onDispatched?.({
            sessionId: accepted.targetSessionId,
            messageId: accepted.id,
            title: accepted.targetTitle,
          });
        }
        deps.onChanged();
        return { ...delivery(accepted),
          delivery: immediate?.delivery ?? (accepted.status === "queued" ? "queued" : "started"),
          ...(immediate?.cleanupPending ? { cleanupPending: true } : {}),
        };
      } catch (error) {
        // Runtime availability is not a terminal callback outcome. Leave the
        // durable receipt for a later outbox pass, without scheduling a retry.
        // Each pass re-reads Host status and the queue, and uses the same admission
        // key, so a lost acknowledgement cannot replay already-claimed work.
        const code = errorCode(error);
        const deferCompletion = message.kind === "completion" && (
          code === "AGENT_BUSY" || code === "HOST_UNAVAILABLE" || code === "AGENT_UNAVAILABLE" ||
          (code === "ABORTED" && (deps.isQuitting() || signal?.aborted))
        );
        if (!steer && !durableTask && deps.getHost() === host && !deferCompletion) {
          // The host persists free text, so the code is embedded to keep the
          // stored failure machine-readable and bounded.
          const persisted = `${errorCode(error) ?? "FAILED"}: ${errorMessage(error)}`;
          await host.call("session.collaboration.fail", {
            messageId: message.id,
            error: persisted.slice(0, 2000),
          }).catch((persistenceError: unknown) => deps.log("Session delivery failure could not be saved", {
            messageId: message.id, error: String(persistenceError),
          }));
        }
        throw error;
      }
    })();
    dispatching.set(message.id, operation);
    try { return await operation; }
    finally { if (dispatching.get(message.id) === operation) dispatching.delete(message.id); }
  }

  async function cancel(host: Host, args: Record<string, unknown>) {
    const result = await host.call<{
      sessionId: string; cancelled: true; sessionRetained: true; messageIds: string[]; runningTurnIds: string[];
    }>("session.collaboration.cancel", args);
    checkCurrent(host);
    const bridge = deps.getBridge();
    if (bridge) {
      for (const messageId of result.messageIds) await bridge.queue.cancelSessionMessage(result.sessionId, messageId);
      for (const turnId of result.runningTurnIds) {
        // The exact turn guard prevents a late cancellation from stopping a
        // newer task in this reusable session.
        if (deps.getActiveTurn(result.sessionId) === turnId) {
          await bridge.interruptSessionMessage(result.sessionId, turnId);
        }
      }
    }
    deps.onSettled?.(result.sessionId);
    deps.onChanged();
    return { sessionId: result.sessionId, cancelled: true, sessionRetained: true };
  }

  async function drain(): Promise<void> {
    // Re-entrant, self-healing: a caller arriving while a pass is running flags
    // dirty and awaits it, then re-checks. This also closes the narrow window
    // where a settlement is queued right as a running pass decides to stop, so a
    // completion callback is never deferred to an unrelated later trigger.
    for (;;) {
      if (draining) {
        dirty = true;
        await draining;
        if (!dirty) return;
        continue;
      }
      if (!deps.getHost() || deps.isQuitting()) return;
      draining = (async () => {
        do {
          // Cleared first so a throwing pass cannot keep re-running the loop.
          dirty = false;
          const host = requireHost();
          if (settlements.size && await deps.flushTranscript()) {
            checkCurrent(host);
            for (const turnId of settlements) {
              // Settling is idempotent host-side, so entries recorded against a
              // previous host are replayed rather than dropped. A failing call
              // keeps its entry for a later drain.
              await host.call("session.collaboration.settle", { turnId });
              settlements.delete(turnId);
            }
          }
          const pending = await host.call<{ messages: SessionCollaborationMessage[] }>("session.collaboration.pending", {});
          checkCurrent(host);
          await Promise.all(pending.messages.map(async (message) => {
            try { await dispatch(message); }
            catch (error) {
              deps.log("Session completion delivery is pending or failed", { messageId: message.id, error: String(error) });
            }
          }));
        } while (dirty);
      })();
      try { await draining; }
      finally { draining = undefined; }
      if (dirty) continue;
      return;
    }
  }

  return {
    async resolveDesktopTaskModel(sourceSessionId: string, requestedModel?: string, requestedThinking?: unknown): Promise<{
      modelKey?: string; thinkingLevel?: ThinkingLevel;
    }> {
      const host = requireHost();
      const chosen = await selectSpawnModel(host, sourceSessionId, requestedModel, undefined, true);
      const thinkingLevel = validateThinkingLevel(requestedThinking, chosen.thinkingLevels, chosen.key);
      return {
        ...(requestedModel ? { modelKey: chosen.key } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
    },
    async createDesktopTaskGrant(sourceSessionId: string, data: {
      taskId: string; expiresAt: number; projectPath?: string; allowProjectless?: boolean; modelKey?: string; thinkingLevel?: ThinkingLevel;
    }): Promise<AssistantTaskGrant> {
      const host = requireHost();
      const chosen = await selectSpawnModel(host, sourceSessionId, data.modelKey, undefined, true);
      const thinkingLevel = validateThinkingLevel(data.thinkingLevel, chosen.thinkingLevels, chosen.key);
      const result = await host.call<{ grant: AssistantTaskGrant }>("session.collaboration.taskGrant.createDesktop", {
        sourceSessionId,
        taskId: data.taskId,
        expiresAt: data.expiresAt,
        ...(data.projectPath ? { projectPath: data.projectPath } : {}),
        ...(!data.projectPath && data.allowProjectless ? { allowProjectless: true } : {}),
        providerId: chosen.providerId,
        modelId: chosen.modelId,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        maxDeliveries: 8,
      });
      checkCurrent(host);
      return result.grant;
    },
    async cancelDesktopTask(grantId: string, receipt?: { sessionId: string; messageId: string },
      delivery?: { taskId: string; sourceSessionId: string; idempotencyKey: string }): Promise<void | "pending"> {
      const host = requireHost();
      const { grant } = await host.call<{ grant: AssistantTaskGrant }>("session.collaboration.taskGrant.get", { grantId });
      if (grant.id !== grantId || grant.pluginId !== DESKTOP_ASSISTANT ||
          (delivery && (delivery.taskId !== grant.taskId || delivery.sourceSessionId !== grant.sourceSessionId))) {
        fail("PERMISSION_DENIED", "Not the requested desktop task grant");
      }
      const owner = { pluginId: DESKTOP_ASSISTANT, sourceSessionId: grant.sourceSessionId };
      checkCurrent(host);
      if (!grant.revokedAt) await host.call("session.collaboration.taskGrant.revoke", { grantId, ...owner });
      // Fence new admissions before resolving an ambiguous dispatch. Never replay it to discover its ID.
      if (delivery && !receipt) {
        const result = await host.call<{ receipt: { sessionId: string; messageId: string } | null }>(
          "session.collaboration.taskGrant.lookupDelivery", { grantId, ...owner, idempotencyKey: delivery.idempotencyKey });
        if (result.receipt === null) return;
        if (!result.receipt?.messageId || !result.receipt.sessionId) throw Error("Invalid task delivery lookup");
        receipt = result.receipt;
      }
      if (!receipt) return;
      const { sessionId, messageId } = receipt;
      const { owned } = await host.call<{ owned: boolean }>("session.collaboration.taskGrant.ownsReceipt", {
        grantId, messageId, idempotencyKey: delivery?.idempotencyKey,
      });
      async function stopped() {
        const { message } = await host.call<{ message: SessionCollaborationMessage }>("session.collaboration.message", { messageId });
        checkCurrent(host);
        if (owned !== true || message.id !== messageId || message.kind !== "task" || message.pluginId !== owner.pluginId ||
            message.sourceSessionId !== owner.sourceSessionId || message.targetSessionId !== sessionId) {
          fail("PERMISSION_DENIED", "Receipt is outside the task grant");
        }
        return ["completed", "failed", "interrupted", "cancelled"].includes(message.status);
      }
      if (await stopped()) return;
      await cancel(host, { sessionId, messageId, ...owner, reason: "USER_CANCELLED: cancelled by user from orchestration panel" });
      if (!await stopped()) return "pending";
    },
    // Host-internal APIs only. These are deliberately not registered as plugin
    // control operations: the task controller must own authorization and UI routing.
    async createTaskGrant(input: McpControlInvokeInput, data: {
      taskId: string; expiresAt: number; maxDeliveries?: number; modelKey?: string;
    }): Promise<AssistantTaskGrant> {
      if (input.source !== "plugin" || !input.pluginContext?.pluginId) fail("PERMISSION_DENIED", "Task authorization requires trusted plugin context");
      const source = sender(input);
      if (!deps.isPluginLoaded(source.pluginId)) fail("PERMISSION_DENIED", "Task plugin is not enabled");
      const host = requireHost();
      const model = await selectSpawnModel(host, source.sourceSessionId, data.modelKey, input.signal);
      checkCurrent(host, input.signal);
      sender(input);
      if (!deps.isPluginLoaded(source.pluginId)) fail("PERMISSION_DENIED", "Task plugin was disabled during authorization");
      const result = await host.call<{ grant: AssistantTaskGrant }>("session.collaboration.taskGrant.create", {
        ...source, ...model, taskId: text(data, "taskId"), expiresAt: data.expiresAt, maxDeliveries: data.maxDeliveries ?? 8,
      });
      checkCurrent(host, input.signal);
      return result.grant;
    },
    async dispatchTaskGrant(grantId: string, request: {
      content: string; idempotencyKey: string; sessionId?: string; title?: string; notifyOnCompletion?: boolean; allowBusy?: boolean;
    }): Promise<SessionCollaborationDelivery> {
      const host = requireHost();
      const { grant } = await host.call<{ grant: AssistantTaskGrant }>("session.collaboration.taskGrant.get", { grantId });
      checkCurrent(host);
      if (!grant || grant.id !== grantId || grant.revokedAt != null || grant.expiresAt <= Date.now()) fail("PERMISSION_DENIED", "Task authorization is no longer valid");
      if (grant.pluginId !== DESKTOP_ASSISTANT && !deps.isPluginLoaded(grant.pluginId)) fail("PERMISSION_DENIED", "Task plugin is not enabled");
      const current = request.sessionId ? await host.call<{
        session?: { providerId?: string; modelId?: string } | null;
      }>("session.get", { id: request.sessionId, messageLimit: 1, contentLimit: 1 }) : undefined;
      const providerId = request.sessionId ? current?.session?.providerId : grant.providerId;
      const modelId = request.sessionId ? current?.session?.modelId : grant.modelId;
      const models = await readyModels(host);
      if (!models.some(item => item.providerId === providerId && item.modelId === modelId)) fail("MODEL_NOT_CONFIGURED", "Authorized task model is unavailable; no fallback was selected");
      checkCurrent(host);
      if (grant.pluginId !== DESKTOP_ASSISTANT && !deps.isPluginLoaded(grant.pluginId)) fail("PERMISSION_DENIED", "Task plugin is not enabled");
      const result = await host.call<{ message: SessionCollaborationMessage }>("session.collaboration.taskGrant.dispatch", {
        grantId, content: text(request, "content"), idempotencyKey: text(request, "idempotencyKey"),
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        ...(request.title ? { title: request.title } : {}),
        ...(request.notifyOnCompletion ? { notifyOnCompletion: true } : {}),
        ...(request.allowBusy ? { allowBusy: true } : {}),
      });
      checkCurrent(host);
      // Publish creation before runtime events can refresh the session list.
      if (!request.sessionId) deps.onChanged();
      // If runtime admission is temporarily unavailable, keep the durable queued
      // receipt. A later attempt reconciles the same key instead of creating work.
      return dispatch(result.message, undefined, true);
    },
    async revokeTaskGrant(input: McpControlInvokeInput, grantId: string): Promise<AssistantTaskGrant> {
      if (input.source !== "plugin" || !input.pluginContext?.pluginId) fail("PERMISSION_DENIED", "Task revocation requires trusted plugin context");
      const source = sender(input), host = requireHost();
      const result = await host.call<{ grant: AssistantTaskGrant }>("session.collaboration.taskGrant.revoke", {
        grantId, pluginId: source.pluginId, sourceSessionId: source.sourceSessionId,
      });
      checkCurrent(host, input.signal);
      return result.grant;
    },
    async invoke(input: McpControlInvokeInput): Promise<unknown> {
      if (input.source !== "plugin" || !input.pluginContext?.pluginId) {
        fail("PERMISSION_DENIED", "Session collaboration requires a trusted plugin context");
      }
      const args = input.args?.[0];
      if (input.args?.length !== 1 || !args || typeof args !== "object" || Array.isArray(args)) {
        fail("INVALID_ARGUMENT", "One session operation object is required");
      }
      const data = args as Record<string, unknown>;
      const host = requireHost();
      checkCurrent(host, input.signal);
      switch (input.operation) {
        case "session/collaboration/status":
          await drain();
          return readSessionCollaboration(host, deps.getSidecar(), text(data, "sessionId")!);
        case "session/collaboration/list":
          await drain();
          return host.call("session.collaboration.list", {});
        case "session/collaboration/result":
          await drain();
          return host.call("session.collaboration.result", {
            sessionId: text(data, "sessionId"), messageId: text(data, "messageId", false), turnId: text(data, "turnId", false),
          });
        case "session/collaboration/recordPause": {
          const context = sender(input);
          return host.call("session.collaboration.recordPause", {
            ...context, sessionId: text(data, "sessionId"),
            messageId: text(data, "messageId"),
            evidenceMessageId: text(data, "evidenceMessageId"), note: text(data, "note"),
          });
        }
        case "session/collaboration/cancel": {
          const result = await cancel(host, {
            sessionId: text(data, "sessionId"), messageId: text(data, "messageId", false),
            pluginId: input.pluginContext.pluginId,
            ...(input.pluginContext.sessionId ? { sourceSessionId: input.pluginContext.sessionId } : {}),
          });
          await drain();
          return result;
        }
        case "session/collaboration/spawn":
        case "session/collaboration/send": {
          const source = sender(input);
          const spawn = input.operation.endsWith("/spawn");
          const content = text(data, spawn ? "task" : "content");
          if (data.delivery !== undefined && (spawn || !["queue", "steer"].includes(String(data.delivery)))) {
            fail("INVALID_ARGUMENT", "delivery is queue or steer and is only supported by send");
          }
          if (!spawn && data.projectPath !== undefined && data.projectPath !== "") {
            fail("INVALID_ARGUMENT", "projectPath is only supported by spawn");
          }
          const projectPath = spawn && data.projectPath !== "" ? text(data, "projectPath", false) : undefined;
          const memoryEnabled = data.memoryEnabled;
          if (memoryEnabled !== undefined && typeof memoryEnabled !== "boolean") fail("INVALID_ARGUMENT", "memoryEnabled must be a boolean");
          const notify = data.notifyOnCompletion;
          if (notify !== undefined && typeof notify !== "boolean") fail("INVALID_ARGUMENT", "notifyOnCompletion must be a boolean");
          const model = spawn ? await selectSpawnModel(host, source.sourceSessionId, text(data, "modelKey", false), input.signal) : null;
          if (!spawn && data.thinkingLevel !== undefined && data.thinkingLevel !== "") {
            fail("INVALID_ARGUMENT", "thinkingLevel is only supported by spawn");
          }
          const thinkingLevel = spawn ? validateThinkingLevel(data.thinkingLevel, model?.thinkingLevels, model?.key) : undefined;
          checkCurrent(host, input.signal);
          sender(input);
          const response = await host.call<{ message: SessionCollaborationMessage }>(`session.collaboration.${spawn ? "spawn" : "send"}`, {
            ...source, content,
            ...(typeof memoryEnabled === "boolean" ? { memoryEnabled } : {}),
            idempotencyKey: text(data, "idempotencyKey", false) ?? randomUUID(),
            ...(typeof notify === "boolean" ? { notifyOnCompletion: notify } : {}),
            ...(spawn ? {
              providerId: model!.providerId,
              modelId: model!.modelId,
              ...(thinkingLevel ? { thinkingLevel } : {}),
              title: text(data, "title", false),
              ...(projectPath ? { projectPath } : {}),
            } : { sessionId: text(data, "sessionId"), kind: messageKind(data.kind) }),
          });
          checkCurrent(host, input.signal);
          if (spawn) deps.onChanged();
          return dispatch(response.message, input.signal, false, data.delivery === "steer");
        }
        default: fail("NOT_FOUND", "Unknown session collaboration operation");
      }
    },
    // The session ID stays part of the runtime callback contract; the host
    // resolves the receipt from the turn ID alone.
    async settle(sessionId: string, turnId: string): Promise<void> {
      deps.onSettled?.(sessionId);
      const host = deps.getHost();
      if (!host || deps.isQuitting()) return;
      settlements.add(turnId);
      // Let final message_end enqueues from this event-loop turn reach the outbox.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await drain();
      deps.onChanged();
    },
    /** User-initiated cancel of a single queued incoming collaboration message; never interrupts an already-running turn. */
    async cancelQueued(sessionId: string, messageId: string): Promise<{ sessionId: string; messageId: string; cancelled: boolean }> {
      const host = deps.getHost();
      if (!host) fail("INTERNAL", "Host is unavailable");
      const { message } = await host.call<{ message?: SessionCollaborationMessage | null }>(
        "session.collaboration.message",
        { messageId },
      );
      checkCurrent(host);
      if (!message || message.targetSessionId !== sessionId) {
        fail("NOT_FOUND", "Queued collaboration message not found for session");
      }
      if (message.status !== "queued") {
        return { sessionId, messageId, cancelled: false };
      }
      await cancel(host, {
        sessionId,
        messageId,
        reason: "USER_CANCELLED: cancelled by user from target session queue",
      });
      await drain();
      return { sessionId, messageId, cancelled: true };
    },
    drain,
  };
}
