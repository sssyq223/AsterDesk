import { shell } from "electron";
import { isAbsolute, join, relative, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { enrollNewSessionMemory } from "../services/session-memory-enrollment";
import {
  ErrorCodes,
  IPC,
  modelConfigImportKey,
  publicModelConfigCandidate,
  draftMatchesExisting,
  providerCreateInputFromDraft,
  isModelConfigImportSource,
  type ActivationScope,
  type ModelConfigImportDraft,
  type Mode,
  type SessionThinkingLevel,
  validateSmartStopRequest,
  type SmartStopRequest,
} from "@asterdesk/shared";
import {
  convertSession,
  scanAllSources,
  scanModelConfigs,
  reachableImportedProjectPath,
  type ExternalSessionSummary,
  type ExternalSource,
} from "../importers";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import { expertProcesses, expertSessionInput, listSessionExperts } from "../runtime/session-experts";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import { readSessionCollaboration } from "../services/session-collaboration";
import { searchSessionsAcrossSources } from "../services/session-search";
import type { IpcRegistrar } from "./types";

type RuntimeSession = {
  id?: string;
  projectPath?: string | null;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  [key: string]: unknown;
};

type ImportableModelConfig = ModelConfigImportDraft & {
  id?: string;
  secretValue?: string;
};

let scannedImportSessions = new Map<string, ExternalSessionSummary>();
let scannedModelConfigs = new Map<string, ModelConfigImportDraft>();

const IMPORT_SOURCES = new Set<ExternalSource>([
  "claude-code",
  "opencode",
  "codex",
  "pi",
]);

function importSelectionKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const source = Reflect.get(value, "source");
  const externalId = Reflect.get(value, "externalId");
  if (
    typeof source !== "string" ||
    !IMPORT_SOURCES.has(source as ExternalSource) ||
    typeof externalId !== "string" ||
    !externalId
  ) {
    return null;
  }
  return `${source}:${externalId}`;
}

function rejectNativeMutation(sessionId: unknown, action: string): void {
  if (typeof sessionId === "string" && sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error(`Native Pi session ${action} is not supported`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
}

function modelConfigSelectionKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const source = Reflect.get(value, "source");
  const externalId = Reflect.get(value, "externalId");
  if (
    !isModelConfigImportSource(source) ||
    typeof externalId !== "string" ||
    !externalId
  ) {
    return null;
  }
  return modelConfigImportKey(source, externalId);
}

export type SessionIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  activeTurns: ReadonlyMap<string, string>;
  sessionProjects: Map<string, string | null>;
  persistenceOutbox: PersistenceOutbox;
  logger: Pick<Logger, "app">;
  plugins: Pick<PluginRuntime, "broadcastEvent">;
  sessionCapabilityContext: () => Promise<{ providers: any; defaults: any }>;
  enrichSession: (session: any, providers: any, defaults: any) => any;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  stripWinLongPrefix: (path: string) => string;
  releasePluginSession?: (sessionId: string) => void;
  releaseBrowserSession?: (sessionId: string, reason?: "project-move") => void;
  cancelQueuedCollaboration?: (sessionId: string, messageId: string) => Promise<{ sessionId: string; messageId: string; cancelled: boolean }>;
  getAgentHostBridge?: () => AgentHostBridge | null;
};

export function registerSessionIpc({
  registrar,
  getHost,
  getSidecar,
  dataDir,
  activeTurns,
  sessionProjects,
  persistenceOutbox,
  logger,
  plugins,
  sessionCapabilityContext,
  enrichSession,
  acquireSessionOperation,
  stripWinLongPrefix,
  releaseBrowserSession,
  releasePluginSession,
  cancelQueuedCollaboration,
  getAgentHostBridge,
}: SessionIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      return fn(...args);
    });
  };

  handle(IPC.invoke.sessionSearch, async (input) => {
    if (!host) throw new Error("host unavailable");
    return searchSessionsAcrossSources(host, sidecar, input);
  });
  handle(IPC.invoke.sessionSearchContext, async (input) => {
    if (!host) throw new Error("host unavailable");
    return host.call("search.context", input);
  });
  handle(IPC.invoke.sessionList, async () => {
    if (!host) throw new Error("host unavailable");
    const [result, native, { providers, defaults }] = await Promise.all([
      host.call<{ sessions: RuntimeSession[]; runningSessionIds?: string[] }>("session.list"),
      sidecar
        ? sidecar.call<{ sessions: RuntimeSession[] }>("native.session.list").catch(() => ({ sessions: [] }))
        : Promise.resolve({ sessions: [] }),
      sessionCapabilityContext(),
    ]);
    return {
      ...result,
      sessions: [
        ...result.sessions.map((session) => ({
          ...enrichSession(session, providers, defaults),
          source: "desktop",
        })),
        ...native.sessions,
      ].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
    };
  });
  const createSession = async (method: "session.create" | "experts.createPromptSession", input: object) => {
    if (!host) throw new Error("host unavailable");
    const owner = host;
    const [res, { providers, defaults }] = await Promise.all([
      owner.call<{ session?: (RuntimeSession & { id?: string }) | null }>(method, input),
      sessionCapabilityContext(),
    ]);
    logger.app("session", "info", "session created", { sessionId: res.session?.id });
    if (!res.session) return res;
    if (res.session.id) {
      await enrollNewSessionMemory(owner, res.session.id, (error) => {
        logger.app("session", "warn", "failed to auto-enroll new session in memory", {
          sessionId: res.session?.id,
          data: { error: error instanceof Error ? error.message : String(error) },
        });
      });
    }
    if (res.session.id) void getAgentHostBridge?.()?.publishSessionChange("session.created", res.session.id);
    return { ...res, session: enrichSession(res.session, providers, defaults) };
  };
  handle(IPC.invoke.sessionCreate, (input = {}) => createSession("session.create", input));
  handle(IPC.invoke.sessionExpertCreate, (input) =>
    createSession("experts.createPromptSession", expertSessionInput(input)));
  handle(IPC.invoke.expertConfirmationGet, async ({ sessionId }) => {
    if (!host) throw new Error("Host unavailable");
    return expertProcesses.confirmations.get(host, sessionId);
  });
  handle(IPC.invoke.expertConfirmationResolve, async (input) => {
    if (!host) throw new Error("Host unavailable");
    return expertProcesses.confirmations.resolve(host, input);
  });
  handle(IPC.invoke.expertConfirmationDismiss, async ({ sessionId, confirmationId }) => {
    if (!host) throw new Error("Host unavailable");
    return expertProcesses.confirmations.dismiss(host, sessionId, confirmationId);
  });
  handle(IPC.invoke.sessionExpertsList, async (input = {}) => {
    if (!host) throw new Error("host unavailable");
    return listSessionExperts(host, input.projectPath);
  });
  handle(IPC.invoke.sessionExpertResolve, async ({ sessionId }) => {
    if (!host) throw new Error("host unavailable");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("sessionId required");
    return host.call("experts.resolve", { sessionId });
  });
  handle(
    IPC.invoke.sessionFork,
    async (
      input: {
        sessionId?: string;
        title?: string;
        throughMessageId?: string;
        sideAskParent?: unknown;
      } = {},
    ) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (sessionId.startsWith("native-pi:")) {
        // Native forks read the canonical JSONL and publish a new child file in
        // the sidecar; the Rust host and the Desktop queue are never involved.
        if (!sidecar) throw new Error("sidecar unavailable");
        const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ").slice(0, 200) : "";
        const throughMessageId =
          typeof input.throughMessageId === "string" ? input.throughMessageId.trim() : "";
        if (throughMessageId.length > 256) {
          throw Object.assign(new Error("throughMessageId is too long"), {
            errorCode: ErrorCodes.INVALID_ARGUMENT,
          });
        }
        const result = await sidecar.call<{ session?: RuntimeSession | null }>(
          "native.session.fork",
          {
            id: sessionId,
            ...(title ? { title } : {}),
            ...(throughMessageId ? { throughMessageId } : {}),
          },
        );
        logger.app("session", "info", "native session forked", {
          sessionId: (result.session as { id?: string } | null)?.id,
          data: { sourceSessionId: sessionId },
        });
        return result;
      }
      if (!host) throw new Error("host unavailable");
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      // Only an anchored SideAsk may ask Host to validate a completed earlier
      // turn while the parent runs. Normal forks remain idle-only.
      const relation = input.sideAskParent;
      const anchoredSideAsk = typeof input.throughMessageId === "string" && Boolean(input.throughMessageId.trim()) &&
        relation !== null && typeof relation === "object" &&
        Reflect.get(relation, "sessionId") === sessionId &&
        Reflect.get(relation, "messageId") === input.throughMessageId &&
        typeof Reflect.get(relation, "question") === "string" && Boolean(Reflect.get(relation, "question").trim());
      if (activeTurns.has(sessionId) && !anchoredSideAsk) {
        throw Object.assign(new Error("Cannot fork a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      // Resolve enrichment before the mutation so a provider-list failure
      // cannot report a failed IPC after the child has already been committed.
      const { providers, defaults } = await sessionCapabilityContext();
      let result: { session?: RuntimeSession | null };
      try {
        result = await host.call("session.fork", {
          sessionId,
          title: String(input.title ?? "").trim() || undefined,
          throughMessageId:
            String(input.throughMessageId ?? "").trim() || undefined,
          ...(input.sideAskParent && typeof input.sideAskParent === "object"
            ? { sideAskParent: input.sideAskParent }
            : {}),
          // Match the bounded initial session.get display window; persistence stays full.
          conversationLimit: 10,
          contentLimit: 64 * 1024,
          toolContentLimit: 4096,
        });
      } catch (error: any) {
        if (error?.data?.errorCode === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot fork a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      logger.app("session", "info", "session forked", {
        sessionId: (result.session as { id?: string }).id,
        data: { sourceSessionId: sessionId },
      });
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
    },
  );
  handle(
    IPC.invoke.sessionGet,
    async (
      input:
        | string
        | {
            id?: string;
            messageBefore?: number;
            messageAround?: string;
            messageLimit?: number;
            strictHistory?: boolean;
            conversationLimit?: number;
            contentLimit?: number;
            toolContentLimit?: number;
            foldedToolDetails?: boolean;
            historyByteBudget?: number;
            historyRecordBudget?: number;
          },
    ) => {
      if (!host) throw new Error("host unavailable");
      const request = typeof input === "string" ? { id: input } : input ?? {};
      const id = String(request.id ?? "").trim();
      if (!id) throw new Error("session id required");
      if (id.startsWith("native-pi:")) {
        if (!sidecar) throw new Error("sidecar unavailable");
        const { foldedToolDetails: _desktopOnly, strictHistory: _strict, ...nativeRequest } = request;
        return sidecar.call("native.session.get", { ...nativeRequest, id });
      }
      const [result, { providers, defaults }] = await Promise.all([
        host.call<{ session?: RuntimeSession | null }>("session.get", {
          id,
          ...(typeof request.messageAround === "string" && request.messageAround.trim()
            ? { messageAround: request.messageAround }
            : {}),
          ...(Number.isInteger(request.messageBefore) && request.messageBefore! >= 0
            ? { messageBefore: request.messageBefore }
            : {}),
          ...(Number.isInteger(request.conversationLimit) && request.conversationLimit! > 0
            ? { conversationLimit: request.conversationLimit }
            : {}),
          ...(request.strictHistory === true ? { strictHistory: true } : {}),
          ...(Number.isInteger(request.messageLimit) && request.messageLimit! > 0
            ? { messageLimit: request.messageLimit }
            : {}),
          ...(Number.isInteger(request.contentLimit) && request.contentLimit! > 0
            ? { contentLimit: request.contentLimit }
            : {}),
          ...(request.foldedToolDetails === true ? { foldedToolDetails: true } : {}),
          ...(Number.isInteger(request.toolContentLimit) && request.toolContentLimit! > 0
            ? { toolContentLimit: request.toolContentLimit } : {}),
          ...(Number.isInteger(request.historyByteBudget) && request.historyByteBudget! > 0
            ? { historyByteBudget: request.historyByteBudget } : {}),
          ...(Number.isInteger(request.historyRecordBudget) && request.historyRecordBudget! > 0
            ? { historyRecordBudget: request.historyRecordBudget } : {}),
        }),
        sessionCapabilityContext(),
      ]);
      return result.session
        ? { ...result, session: enrichSession(result.session, providers, defaults) }
        : result;
    },
  );
  handle(IPC.invoke.sessionGetMessage, async (input?: { id?: unknown; messageId?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    const messageId = typeof input?.messageId === "string" ? input.messageId.trim() : "";
    if (!id || !messageId || id.length > 256 || messageId.length > 256) {
      throw Object.assign(new Error("session id and message id required (at most 256 characters)"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    // Native transcripts are source-owned; never fall through to another backend.
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi message detail reads are not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return host.call("session.getMessage", { id, messageId });
  });
  handle(IPC.invoke.sessionCollaborationLinks, async (input?: { sessionIds?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    const ids = input?.sessionIds;
    if (!Array.isArray(ids) || ids.length > 500 || Object.keys(input ?? {}).length !== 1 ||
        Array.from(ids).some(id => typeof id !== "string" || !id || Array.from(id).length > 256 ||
          id.trim() !== id || /\p{Cc}/u.test(id))) {
      throw Object.assign(new Error("Invalid sidebar session IDs"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    for (const id of ids) rejectNativeMutation(id, "collaboration");
    return host.call("session.collaboration.links", { sessionIds: ids });
  });
  handle(IPC.invoke.sessionCollaboration, async (input?: { sessionId?: unknown; messageId?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    rejectNativeMutation(sessionId, "collaboration");
    if (!sessionId || sessionId.length > 256) {
      throw Object.assign(new Error("sessionId must be a non-empty string of at most 256 characters"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const messageId = typeof input?.messageId === "string" ? input.messageId.trim() : undefined;
    if (input?.messageId !== undefined && (!messageId || messageId.length > 256)) {
      throw Object.assign(new Error("messageId must be a non-empty string of at most 256 characters"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    return readSessionCollaboration(host, sidecar, sessionId, messageId);
  });
  handle(IPC.invoke.sessionCollaborationCancelQueued, async (input?: { sessionId?: unknown; messageId?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    if (!cancelQueuedCollaboration) throw new Error("session collaboration unavailable");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    rejectNativeMutation(sessionId, "collaboration");
    if (!sessionId || sessionId.length > 256) {
      throw Object.assign(new Error("sessionId must be a non-empty string of at most 256 characters"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const messageId = typeof input?.messageId === "string" ? input.messageId.trim() : "";
    if (!messageId || messageId.length > 256) {
      throw Object.assign(new Error("messageId must be a non-empty string of at most 256 characters"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return cancelQueuedCollaboration(sessionId, messageId);
  });
  handle(IPC.invoke.sessionOpen, async (rawSessionId: string) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = String(rawSessionId ?? "").trim();
    if (!sessionId) throw new Error("session id required");
    if (sessionId.startsWith("native-pi:")) {
      if (!sidecar) throw new Error("sidecar unavailable");
      return sidecar.call("native.session.get", { id: sessionId, messageLimit: 1 });
    }
    const [result, { providers, defaults }] = await Promise.all([
      host.call<{ session?: RuntimeSession | null }>("session.get", {
        id: sessionId,
        messageLimit: 1,
      }),
      sessionCapabilityContext(),
    ]);
    if (!result.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return { ...result, session: enrichSession(result.session, providers, defaults) };
  });
  handle(IPC.invoke.sessionDelete, async (id: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi sessions cannot be deleted from AsterDesk"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    const started = performance.now();
    let stage = "host";
    let checkpoint = started;
    const timings: Record<string, number> = {};
    const finishStage = () => { const now = performance.now(); timings[`${stage}Ms`] = now - checkpoint; checkpoint = now; };
    const unlock = await acquireSessionOperation(id);
    try {
      // An unread or unpreserved outbox may replay this session on restart.
      // Refuse before host deletion; admission never flushes pending rows.
      await persistenceOutbox.assertRecoveryReady();
      if (activeTurns.has(id)) {
        throw Object.assign(new Error("Cannot delete a running session"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      await expertProcesses.release(id);
      const res = await host.call("session.delete", { id });
      finishStage(); stage = "browser";
      releasePluginSession?.(id);
      releaseBrowserSession?.(id);
      finishStage(); stage = "outbox";
      await persistenceOutbox.dropSession(id);
      finishStage(); stage = "runtime";
      // Drop the session's pi-agent so a later session with the same id (or a
      // stale runtime) can't answer with this session's context.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(id);
        sidecar.clearVendorAuthBindings(id);
        await sidecar
          .call("agent.disposeSession", { sessionId: id })
          .catch(() => undefined);
      }
      finishStage(); stage = "complete";
      sessionProjects.delete(id);
      logger.app("session", "info", "session deleted", { sessionId: id });
      return res;
    } finally {
      unlock();
      if (stage !== "complete") finishStage();
      logger.app("session", "info", "session delete timing", { sessionId: id, data: { stage, ...timings, totalMs: performance.now() - started } });
    }
  });
  handle(IPC.invoke.sessionArchive, async (input: unknown) => {
    if (!host) throw new Error("host unavailable");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("archive input required");
    const sessionId = Reflect.get(input, "sessionId");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("sessionId required");
    rejectNativeMutation(sessionId, "archive");
    const release = await acquireSessionOperation(sessionId);
    try {
      if (activeTurns.has(sessionId)) throw Object.assign(new Error("Cannot archive a running session"), { errorCode: ErrorCodes.AGENT_BUSY });
      const archivedResult = await host.call("session.archive", input);
      const archived = Reflect.get(input, "archived") !== false;
      void getAgentHostBridge?.()?.publishSessionChange(archived ? "session.archived" : "session.changed", sessionId);
      return archivedResult;
    } finally { release(); }
  });
  handle(IPC.invoke.sessionRename, async (id: string, title: string, automatic?: unknown) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session rename is not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    if (automatic !== undefined) {
      if (!automatic || typeof automatic !== "object" || Array.isArray(automatic)) throw new Error("Invalid automatic title");
      const source = Reflect.get(automatic, "source");
      const expectedTitle = Reflect.get(automatic, "expectedTitle");
      if ((source !== "generated" && source !== "fallback") || typeof expectedTitle !== "string") {
        throw new Error("Invalid automatic title source or expectation");
      }
      const renamed = await host.call(source === "fallback" ? "session.deriveTitle" : "session.applyGeneratedTitle", {
        id, title, expectedTitle,
      });
      void getAgentHostBridge?.()?.publishSessionChange("session.changed", id);
      return renamed;
    }
    const renamed = await host.call("session.rename", { id, title });
    void getAgentHostBridge?.()?.publishSessionChange("session.changed", id);
    return renamed;
  });
  handle(
    IPC.invoke.sessionMoveProject,
    async (input: { sessionId?: string; projectPath?: string } = {}) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input.sessionId ?? "").trim();
      rejectNativeMutation(sessionId, "project move");
      const projectPath = String(input.projectPath ?? "").trim();
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (!projectPath) {
        throw Object.assign(new Error("projectPath required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const releaseSessionOperation = await acquireSessionOperation(sessionId);
      try {
      if (activeTurns.has(sessionId)) {
        throw Object.assign(new Error("Cannot move a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      let result: { session?: (RuntimeSession & { projectPath?: string | null }) | null };
      try {
        result = await host.call("session.moveProject", { sessionId, projectPath });
      } catch (error: any) {
        // The durable running-turn guard can still reject a session whose turn
        // began between the check above and the host call.
        if (error?.data?.errorCode === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot move a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      const movedProjectPath = result.session.projectPath?.trim() || null;
      sessionProjects.set(sessionId, movedProjectPath);
      // The retained browser tab may not rebind when only its project changes.
      releasePluginSession?.(sessionId);
      releaseBrowserSession?.(sessionId, "project-move");
      // The live pi-agent caches the project instruction root and vendor auth
      // bindings. Drop it after a successful move so the next turn is rebuilt
      // from the moved session's own project instead of the previous one.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
        if (movedProjectPath) {
          sidecar.setProjectInstructionRoot(sessionId, movedProjectPath);
        }
      }
      const { providers, defaults } = await sessionCapabilityContext();
      logger.app("session", "info", "session project moved", {
        sessionId,
        data: { projectPath: movedProjectPath },
      });
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
      } finally {
        releaseSessionOperation();
      }
    },
  );
  handle(
    IPC.invoke.sessionDeleteMessage,
    async (input: { sessionId: string; messageId: string }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId ?? "").trim();
      const messageId = String(input?.messageId ?? "").trim();
      if (!sessionId || !messageId) throw new Error("sessionId and messageId required");
      rejectNativeMutation(sessionId, "message deletion");
      const release = await acquireSessionOperation(sessionId);
      try {
        if (activeTurns.has(sessionId)) {
          throw Object.assign(new Error("Cannot delete messages in a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        await persistenceOutbox.flush(() => host);
        if (persistenceOutbox.size(sessionId) > 0) {
          throw Object.assign(new Error("Session messages are still being saved; retry deletion after persistence recovers"), {
            errorCode: ErrorCodes.CONFLICT,
          });
        }
        const result = await host.call("session.deleteMessage", { sessionId, messageId });
        // Only discard the live context after the durable mutation succeeded.
        if (sidecar) {
          sidecar.clearProjectInstructionRoot(sessionId);
          sidecar.clearVendorAuthBindings(sessionId);
          await sidecar.call("agent.disposeSession", { sessionId });
        }
        return result;
      } finally {
        release();
      }
    },
  );
  // Conditional rewrites share the prompt lock. Drain durable writes and
  // release the stopped context before committing any destructive operation.
  async function mutateIdleTranscript(
    sessionId: string,
    mutate: (owner: HostProcess) => Promise<unknown>,
  ) {
    const release = await acquireSessionOperation(sessionId);
    try {
      const owner = getHost();
      if (!owner) throw new Error("host unavailable");
      if (activeTurns.has(sessionId)) {
        throw Object.assign(new Error("Cannot rewrite a running session"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      await persistenceOutbox.flush(() => owner);
      if (persistenceOutbox.size(sessionId) > 0) {
        throw Object.assign(new Error("Session messages are still being saved; transcript was not changed"), { errorCode: ErrorCodes.CONFLICT });
      }
      const runtime = getSidecar();
      if (runtime) {
        runtime.clearProjectInstructionRoot(sessionId);
        runtime.clearVendorAuthBindings(sessionId);
        await runtime.call("agent.disposeSession", { sessionId });
      }
      return await mutate(owner);
    } finally { release(); }
  }

  handle(
    IPC.invoke.sessionReplaceMessages,
    async (input: { sessionId: string; messages?: unknown[]; withdrawLastUserId?: string; smartStop?: SmartStopRequest }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      rejectNativeMutation(sessionId, "transcript replacement");
      if (input.smartStop !== undefined) {
        const smartStop = validateSmartStopRequest(sessionId, input.smartStop);
        if (input.withdrawLastUserId !== undefined) throw new Error("Conflicting transcript mutation modes");
        return mutateIdleTranscript(sessionId, owner =>
          owner.call("session.replaceMessages", { sessionId, smartStop }));
      }
      if (input.withdrawLastUserId !== undefined) {
        const expected = input.withdrawLastUserId;
        if (typeof expected !== "string" || !expected.trim()) throw new Error("Invalid withdrawal identity");
        return mutateIdleTranscript(sessionId, owner =>
          owner.call("session.replaceMessages", { sessionId, messages: [], withdrawLastUserId: expected }));
      }
      // Drop the live pi-agent so the next prompt reseeds from the truncated
      // transcript instead of replaying the discarded branch in memory.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      return host.call("session.replaceMessages", {
        sessionId,
        messages: input.messages ?? [],
      });
    },
  );
  handle(
    IPC.invoke.sessionSaveRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      messages: unknown[];
      makeActive?: boolean;
    }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision save");
      return host.call("session.saveRevision", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
        messages: input?.messages ?? [],
        makeActive: input?.makeActive === true,
      });
    },
  );
  handle(
    IPC.invoke.sessionListRevisions,
    async (input: { sessionId: string; rootUserId: string }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision listing");
      return host.call("session.listRevisions", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
      });
    },
  );
  handle(
    IPC.invoke.sessionActivateRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      revisionIndex: number;
      prefix?: unknown[];
      expectedRootMessageId?: string;
    }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      rejectNativeMutation(sessionId, "revision activation");
      if (input.expectedRootMessageId !== undefined) {
        const { expectedRootMessageId, rootUserId, revisionIndex } = input;
        if (![sessionId, rootUserId, expectedRootMessageId].every(id =>
          typeof id === "string" && id.trim() && Buffer.byteLength(id) <= 256) ||
          !Number.isSafeInteger(revisionIndex) || revisionIndex < 1) {
          throw new Error("Invalid revision identity");
        }
        return mutateIdleTranscript(sessionId, owner => owner.call("session.activateRevision", {
          sessionId, rootUserId, expectedRootMessageId, revisionIndex,
        }));
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      return host.call("session.activateRevision", {
        sessionId,
        rootUserId: String(input?.rootUserId || ""),
        revisionIndex: Number(input?.revisionIndex || 0),
        prefix: input?.prefix ?? [],
      });
    },
  );
  handle(IPC.invoke.sessionGetScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    return host.call<{ path: string }>("session.getScratchPath", {
      sessionId: String(input?.sessionId || ""),
    });
  });
  handle(IPC.invoke.sessionOpenScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    const sessionId = String(input?.sessionId || "").trim();
    const result = await host.call<{ path: string }>("session.getScratchPath", {
      sessionId,
    });
    const scratchPath = resolve(String(result?.path ?? ""));
    const scratchRoot = resolve(join(dataDir, "scratch"));
    const rel = relative(scratchRoot, scratchPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw Object.assign(new Error("invalid session id"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    mkdirSync(scratchPath, { recursive: true });
    const openError = await shell.openPath(stripWinLongPrefix(scratchPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: scratchPath };
  });
  handle(
    IPC.invoke.sessionConfigure,
    async (
      id: string,
      config: {
        mode: Mode;
        providerId?: string;
        modelId?: string;
        thinkingLevel?: SessionThinkingLevel;
        fastMode?: boolean;
        permissionMode?: "inherit" | "ask" | "accept-edits" | "auto";
      },
    ) => {
      rejectNativeMutation(id, "configuration");
      if (!host) throw new Error("host unavailable");
      const result = await host.call<{ session?: RuntimeSession | null }>(
        "session.configure",
        { id, ...config },
      );
      if (!result.session) return result;
      const { providers, defaults } = await sessionCapabilityContext();
      const session = enrichSession(result.session, providers, defaults);
      if (
        config.providerId !== undefined ||
        config.modelId !== undefined ||
        config.thinkingLevel !== undefined
      ) {
        const modelKey =
          session.providerId && session.modelId
            ? `${session.providerId}/${session.modelId}`
            : null;
        plugins.broadcastEvent("session:modelChanged", [
          {
            sessionId: id,
            modelKey,
            thinkingLevel: session.thinkingLevel,
          },
        ]);
      }
      void getAgentHostBridge?.()?.publishSessionChange("session.changed", id);
      return { ...result, session };
    },
  );

  handle(IPC.invoke.sessionImportScan, async () => {
    const { sessions, truncated } = await scanAllSources();
    scannedImportSessions = new Map(
      sessions.map((session) => [`${session.source}:${session.externalId}`, session]),
    );
    return {
      sessions: sessions.map(({ filePath: _filePath, ...candidate }) => candidate),
      ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    };
  });

  handle(
    IPC.invoke.sessionImportRun,
    async (selections: unknown) => {
      if (!host) throw new Error("host unavailable");
      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const sessions: Array<{
        id: string;
        projectPath: string | null;
        imported: boolean;
      }> = [];
      const items = Array.isArray(selections) ? selections : [];
      for (const selection of items) {
        const key = importSelectionKey(selection);
        const item = key ? scannedImportSessions.get(key) : undefined;
        if (!item) {
          failed += 1;
          logger.app("session", "warn", "session import selection rejected", {
            data: { reason: "candidate was not returned by the latest scan" },
          });
          continue;
        }
        try {
          const converted = await convertSession(item);
          converted.session.projectPath = await reachableImportedProjectPath(
            converted.session.projectPath,
          );
          const res = await host.call<{ imported?: boolean }>("session.import", {
            session: converted.session,
            messages: converted.messages,
          });
          const wasImported = res.imported === true;
          sessions.push({
            id: converted.session.id,
            projectPath: converted.session.projectPath,
            imported: wasImported,
          });
          if (wasImported) imported += 1;
          else skipped += 1;
        } catch (e) {
          failed += 1;
          logger.app("session", "warn", "session import failed", {
            data: { source: item?.source, externalId: item?.externalId, error: String(e) },
          });
        }
      }
      logger.app("session", "info", "session import finished", {
        data: { imported, skipped, failed },
      });
      return { imported, skipped, failed, sessions };
    },
  );

  handle(IPC.invoke.modelConfigImportScan, async () => {
    const drafts = await scanModelConfigs();
    scannedModelConfigs = new Map(
      drafts.map((draft) => [modelConfigImportKey(draft.source, draft.externalId), draft]),
    );
    return { providers: drafts.map(publicModelConfigCandidate) };
  });
  handle(
    IPC.invoke.modelConfigImportRun,
    async (selections: unknown) => {
      if (!host) throw new Error("host unavailable");
      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const items = Array.isArray(selections) ? selections : [];
      const existing = await host.call<{
        providers: Array<{
          id: string;
          baseUrl?: string | null;
          apiStyle?: string | null;
          vendorKey?: string | null;
          hasSecret?: boolean;
        }>;
      }>("providers.list", { includeDisabled: true });
      // Matching an import by endpoint alone collapses distinct credentials.
      // Resolve existing API keys in Electron main so same-endpoint profiles
      // remain independent without exposing secrets to the renderer.
      const known = await Promise.all(
        (existing.providers ?? []).map(async (provider) => {
          let secretValue: string | undefined;
          if (provider.hasSecret) {
            try {
              secretValue = (
                await host!.call<{ value?: string }>("providers.getSecret", {
                  id: provider.id,
                })
              ).value;
            } catch {
              // A provider may only have an OAuth credential, or its secret
              // backend may be temporarily unavailable. In either case,
              // failing closed here avoids collapsing a new profile.
            }
          }
          return { ...provider, secretValue };
        }),
      );
      let firstImported:
        | { id: string; defaultModelId?: string; models?: Array<{ id: string }> }
        | undefined;
      for (const selection of items) {
        const key = modelConfigSelectionKey(selection);
        const draft = key ? scannedModelConfigs.get(key) : undefined;
        if (!draft) {
          failed += 1;
          logger.app("provider", "warn", "model config import selection rejected", {
            data: { reason: "candidate was not returned by the latest scan" },
          });
          continue;
        }
        if (draftMatchesExisting(draft, known)) {
          skipped += 1;
          continue;
        }
        try {
          const created = await host.call<{
            provider: { id: string; defaultModelId?: string; models?: Array<{ id: string }> };
          }>("providers.create", providerCreateInputFromDraft(draft));
          imported += 1;
          known.push({
            ...draft,
            id: created.provider.id,
            secretValue: draft.secretValue,
          });
          firstImported ??= created.provider;
        } catch (e) {
          failed += 1;
          logger.app("provider", "warn", "model config import failed", {
            data: {
              source: draft.source,
              externalId: draft.externalId,
              name: draft.name,
              hasSecret: draft.hasSecret,
              error: String(e),
            },
          });
        }
      }
      if (firstImported) {
        try {
          const settings = await host.call<{ defaultProviderId?: string }>("settings.get");
          if (!settings?.defaultProviderId) {
            await host.call("settings.set", {
              defaultProviderId: firstImported.id,
              defaultModelId:
                firstImported.models?.[0]?.id ?? firstImported.defaultModelId,
            });
          }
        } catch (e) {
          logger.app("provider", "warn", "model config import default not set", {
            data: { error: String(e) },
          });
        }
      }
      logger.app("provider", "info", "model config import finished", {
        data: { imported, skipped, failed },
      });
      return { imported, skipped, failed };
    },
  );

}
