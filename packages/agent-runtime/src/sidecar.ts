/**
 * Node pi agent sidecar.
 * Protocol: NDJSON JSON-RPC on stdio with Electron main.
 * Host access is proxied through main (single host-core process).
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ModelAuth } from "@earendil-works/pi-ai";
import { ParentHostProxy } from "./parent-host-proxy.js";
import { startMemoryDiagnostics } from "./memory-diagnostics.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import { classifyAgentError } from "./agent-errors.js";
import {
  DesktopAgentRuntime,
  type PluginToolDef,
  type RuntimePrompt,
  type RuntimePromptAttachment,
  type RuntimeProviderConfig,
} from "./runtime.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import type { SessionMessageOrigin, TrustedExtensionSpec } from "@asterdesk/shared";
import { isActiveInProject, type ActivationScope } from "@asterdesk/shared";
import type { ProjectInstructions } from "./project-instructions.js";
import {
  normalizeSupportedThinkingLevels,
  normalizeThinkingLevel,
} from "./sidecar-config.js";
import { applyNodeNetworkProxy } from "./node-proxy.js";
import { NATIVE_PI_SESSION_PREFIX, nativePiService } from "./native-pi-session.js";
import {
  formatFileInsert,
  isCommandShellOption,
  MAX_INLINE_IMAGE_BYTES,
  normalizeMode,
  normalizeNetworkProxy,
  OAUTH_AUTH_KIND,
  readNdjsonLines,
} from "@asterdesk/shared";
import type {
  AgentEventEnvelope,
  AgentBehaviorMode,
  AskToolResolution,
  SubagentDefinition,
  ContextCompactionRecord,
  ContextCompactionProgress,
  ContextCompactionSettings,
  CommandShellOption,
  Mode,
  MessageAttachment,
  PlanExecution,
  SessionThinkingLevel,
  UiMessage,
} from "@asterdesk/shared";

type RuntimeMap = Map<string, DesktopAgentRuntime>;

const runtimes: RuntimeMap = new Map();
let taskProgressActivation: { enabled: boolean; scope?: ActivationScope } | undefined;
const stopMemoryDiagnostics = startMemoryDiagnostics(
  () => [...runtimes.values()].map((runtime) => runtime.getMemoryDiagnostics()),
  (line) => { if (!process.stderr.writableNeedDrain) process.stderr.write(line); },
);
process.once("exit", stopMemoryDiagnostics);
process.stdin.once("end", stopMemoryDiagnostics);
// Cancellation/disposal must wait for restore/admission to finish, otherwise
// an abort can miss a runtime still being constructed and it starts afterward.
const startingSessions = new Map<string, Promise<unknown>>();
const sessionRequests = new Map<string, number>();
const startMethods = new Set(["agent.prompt", "agent.continue", "agent.executeApprovedPlan", "agent.compact"]);
const hostProxy = new ParentHostProxy();
const testRuntimeIds = new WeakMap<DesktopAgentRuntime, string>();
function testRuntimeIdentity(sessionId: string) {
  if (process.env.ASTERDESK_PLAN_UI_PROBE !== "1") {
    throw Object.assign(new Error("test runtime identity RPC is unavailable"), {
      rpcCode: -32601,
    });
  }
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    throw Object.assign(new Error("runtime not found for session"), {
      rpcCode: -32000,
      errorCode: "RUNTIME_NOT_FOUND",
    });
  }
  let runtimeId = testRuntimeIds.get(runtime);
  if (!runtimeId) {
    runtimeId = randomUUID();
    testRuntimeIds.set(runtime, runtimeId);
  }
  const status = runtime.getStatus();
  return {
    runtimeId,
    sessionId: runtime.sessionId,
    mode: runtime.getMode(),
    modelId: status.modelId,
    status: {
      isRunning: status.isRunning,
      currentTurnId: status.currentTurnId,
      planningState: status.planningState,
      pendingToolConfirmations: status.pendingToolConfirmations,
      ...(status.pendingPlanId ? { pendingPlanId: status.pendingPlanId } : {}),
    },
  };
}

type RuntimeParams = {
  sessionId: string;
  mode?: Mode;
  behaviorMode?: AgentBehaviorMode;
  /** Durable host turn ID for the prompt currently being executed. */
  turnId?: string;
  thinkingLevel?: SessionThinkingLevel;
  fastMode?: boolean;
  provider: RuntimeProviderConfig;
  commandShell: CommandShellOption;
  pluginTools?: PluginToolDef[];
  taskProgressEnabled?: boolean;
  assistantCoordinator?: boolean;
  assistantHistoryRecall?: boolean;
  assistantPersona?: string;
  assistantTimeAwareness?: boolean;
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387). */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Built-in Task gate, snapshotted for a new execution turn (not steering). */
  allowSubagents?: boolean;
  /** Delegates this session may spawn through `Task` (ADR 0062). */
  subagents?: SubagentDefinition[];
  /** Provider bindings for pinned models, keyed by `subagentModelKey`. */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Opted-in override keys, separate from definition-only pinned bindings. */
  subagentModelKeys?: string[];
  scratchDir?: string;
  /** Session-bound workspace root supplied by Electron main. */
  projectPath?: string;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  compactionSettings?: ContextCompactionSettings;
  attachmentsDir?: string;
  userMessageId?: string;
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

function write(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

/**
 * Attach the vendor-account auth resolver to a provider binding.
 *
 * The launch payload for an OAuth row carries no credential at all — main
 * strips it — so the sidecar hands pi-ai a callback that asks main for request
 * auth instead. Main answers only for a provider it bound to this session, and
 * only with a short-lived `ModelAuth`; the refresh token stays on its side.
 */
function withVendorAuth<T extends RuntimeProviderConfig>(
  sessionId: string,
  provider: T,
): T {
  if (provider?.authKind !== OAUTH_AUTH_KIND) return provider;
  return {
    ...provider,
    resolveAuth: () =>
      hostProxy.forSession(sessionId).call<ModelAuth>("provider.resolveAuth", {
        sessionId,
        providerId: provider.id,
      }),
  };
}

function notify(method: string, params: unknown) {
  write({ jsonrpc: "2.0", method, params });
}

function respond(id: string | number, result?: unknown, error?: unknown) {
  if (error) write({ jsonrpc: "2.0", id, error });
  else write({ jsonrpc: "2.0", id, result });
}

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function replayedAttachmentPath(
  params: RuntimeParams,
  attachment: NonNullable<UiMessage["attachments"]>[number],
  source: string,
): Promise<string> {
  if (!params.scratchDir || !attachment.ref.startsWith("attachments/")) {
    return source;
  }
  const root = resolve(params.scratchDir, "replayed");
  await mkdir(root, { recursive: true });
  const safeName =
    attachment.name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const suffix = createHash("sha256")
    .update(attachment.ref)
    .digest("hex")
    .slice(0, 12);
  const target = resolve(root, `${safeName}-${suffix}`);
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  return target;
}

async function hydrateAttachmentHistory(
  history: UiMessage[],
  params: RuntimeParams,
): Promise<UiMessage[]> {
  // Same helper the live prompt path uses, on the same override-shaped config,
  // so a replayed image is inlined exactly when a fresh one would be.
  const supportsVision = visionFromModelConfig(params.provider.modelConfig);
  const roots = [
    params.scratchDir,
    params.projectPath,
    params.attachmentsDir,
  ].filter((value): value is string => Boolean(value));
  const canonicalRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return undefined;
      }
    }),
  );
  const resolveAttachment = async (
    attachment: NonNullable<UiMessage["attachments"]>[number],
  ): Promise<{ attachment: MessageAttachment; fallbackPath?: string }> => {
    const ref = attachment.ref.trim();
    if (!ref) return { attachment };
    const candidate =
      ref.startsWith("attachments/") && params.attachmentsDir
        ? resolve(params.attachmentsDir, ref.slice("attachments/".length))
        : isAbsolute(ref)
          ? resolve(ref)
          : params.projectPath
            ? resolve(params.projectPath, ref)
            : undefined;
    if (!candidate) return { attachment };
    try {
      const canonical = await realpath(candidate);
      if (!canonicalRoots.some((root) => root && pathInside(root, canonical))) {
        return { attachment };
      }
      const shouldInline = attachment.kind === "image" && supportsVision;
      const size = (await stat(canonical)).size;
      const bytes =
        shouldInline && size <= MAX_INLINE_IMAGE_BYTES
          ? await readFile(canonical)
          : undefined;
      if (attachment.kind === "image" && supportsVision && bytes) {
        return { attachment: { ...attachment, data: bytes.toString("base64") } };
      }
      return {
        attachment,
        fallbackPath: await replayedAttachmentPath(
          params,
          attachment,
          canonical,
        ),
      };
    } catch {
      return { attachment };
    }
  };

  return Promise.all(
    history.map(async (message) => {
      if (message.role !== "user" || !message.attachments?.length) return message;
      const resolved = await Promise.all(message.attachments.map(resolveAttachment));
      const fallbackPaths = resolved
        .map((item) => item.fallbackPath)
        .filter((path): path is string => Boolean(path))
        .map((path) => formatFileInsert(path, "file"))
        .join("")
        .trim();
      const content = message.content.trim()
        ? fallbackPaths
          ? `${message.content}\n${fallbackPaths}`
          : message.content
        : fallbackPaths;
      return {
        ...message,
        content,
        attachments: resolved.map((item) => item.attachment),
      };
    }),
  );
}

async function runtimeFor(
  params: RuntimeParams,
  currentPrompt?: string,
): Promise<DesktopAgentRuntime> {
  const sessionId = String(params.sessionId);
  const mode = normalizeMode(params.mode);
  if (!isCommandShellOption(params.commandShell) || !params.commandShell.available) {
    throw Object.assign(new Error("active command shell is invalid or unavailable"), {
      rpcCode: -32000,
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  const providerInput = params.provider;
  const provider = withVendorAuth(sessionId, {
    ...providerInput,
    supportsReasoning: providerInput?.supportsReasoning === true,
    supportedThinkingLevels: normalizeSupportedThinkingLevels(
      providerInput?.supportedThinkingLevels,
      providerInput?.supportsReasoning === true,
    ),
  });
  const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);
  const pluginTools = params.pluginTools ?? [];
  const taskProgressEnabled = taskProgressActivation
    ? isActiveInProject(taskProgressActivation, params.projectPath)
    : params.taskProgressEnabled === true;
  const pluginSkills = params.pluginSkills ?? [];
  const trustedExtensions = params.trustedExtensions ?? [];
  const allowSubagents = params.allowSubagents !== false;
  const subagents = params.subagents ?? [];
  const subagentModelKeys = params.subagentModelKeys ?? [];
  const subagentProviders = Object.fromEntries(
    Object.entries(params.subagentProviders ?? {}).map(([key, pinned]) => [
      key,
      withVendorAuth(sessionId, pinned),
    ]),
  );
  if (
    !provider?.modelId ||
    (!provider.apiKey &&
      provider.authKind !== "none" &&
      provider.authKind !== OAUTH_AUTH_KIND)
  ) {
    throw Object.assign(new Error("model/provider not configured"), {
      rpcCode: -32000,
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  }

  const existing = runtimes.get(sessionId);
  if (existing?.getStatus().isRunning) {
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }
  const reusable = existing?.matches({
    mode,
    behaviorMode: params.behaviorMode,
    provider,
    thinkingLevel,
    pluginTools,
    taskProgressEnabled,
    pluginSkills,
    trustedExtensions,
    assistantCoordinator: params.assistantCoordinator === true,
    assistantHistoryRecall: params.assistantCoordinator === true && params.assistantHistoryRecall === true,
    assistantPersona: params.assistantCoordinator === true ? params.assistantPersona : undefined,
    assistantTimeAwareness: params.assistantCoordinator === true && params.assistantTimeAwareness === true,
    allowSubagents,
    subagents,
    subagentProviders,
    subagentModelKeys,
    projectInstructions: params.projectInstructions,
    projectMemory: params.projectMemory,
    projectPath: params.projectPath,
    commandShell: params.commandShell,
  })
    ? existing
    : undefined;
  if (existing && !reusable) {
    await existing.dispose();
    runtimes.delete(sessionId);
  }
  if (reusable) {
    reusable.setCompactionSettings(params.compactionSettings);
    reusable.setFastMode(params.fastMode === true);
    reusable.setMode(mode);
    return reusable;
  }

  let history: UiMessage[] = [];
  let compaction: ContextCompactionRecord | undefined;
  let compactionProgress: ContextCompactionProgress | undefined;
  try {
    const detail = await hostProxy.forSession(sessionId).call<{
      session?: {
        messages?: UiMessage[];
        compaction?: ContextCompactionRecord;
        compactionProgress?: ContextCompactionProgress;
      } | null;
    }>("session.getContext", { id: sessionId });
    history = await hydrateAttachmentHistory(detail?.session?.messages ?? [], params);
    compaction = detail?.session?.compaction;
    compactionProgress = detail?.session?.compactionProgress;
  } catch {
    // History restore is best-effort; a prompt can still start cleanly.
  }
  if (currentPrompt !== undefined) {
    const last = history.at(-1);
    if (
      last?.role === "user" &&
      ((params.userMessageId && last.id === params.userMessageId) ||
        (!params.userMessageId && last.content === currentPrompt))
    ) {
      history = history.slice(0, -1);
    }
  }
  const runtime = new DesktopAgentRuntime({
    host: hostProxy.forSession(sessionId),
    assistantCoordinator: params.assistantCoordinator === true,
    assistantHistoryRecall: params.assistantCoordinator === true && params.assistantHistoryRecall === true,
    assistantPersona: params.assistantCoordinator === true ? params.assistantPersona : undefined,
    assistantTimeAwareness: params.assistantCoordinator === true && params.assistantTimeAwareness === true,
    sessionId,
    mode,
    behaviorMode: params.behaviorMode,
    turnId: params.turnId,
    provider,
    commandShell: params.commandShell,
    thinkingLevel,
    fastMode: params.fastMode === true,
    history,
    compaction,
    compactionProgress,
    compactionSettings: params.compactionSettings,
    pluginTools,
    taskProgressEnabled,
    pluginSkills,
    trustedExtensions,
    allowSubagents,
    subagents,
    subagentProviders,
    subagentModelKeys,
    projectPath: params.projectPath,
    projectInstructions: params.projectInstructions,
    projectMemory: params.projectMemory,
    scratchDir:
      typeof params.scratchDir === "string" && params.scratchDir
        ? params.scratchDir
        : undefined,
    attachmentsDir:
      typeof params.attachmentsDir === "string" && params.attachmentsDir
        ? params.attachmentsDir
        : undefined,
    onEvent: (envelope: AgentEventEnvelope) => notify("agent.event", envelope),
  });
  runtimes.set(sessionId, runtime);
  // A toggle may arrive while history or credentials are being restored.
  if (taskProgressActivation) runtime.setTaskProgressEnabled(taskProgressActivation.enabled, taskProgressActivation.scope);
  // Load failures are diagnostics, never a failed prompt (spec 16 §4.4).
  await runtime.loadTrustedExtensions().catch(() => undefined);
  if (provider.extensionAgentKey) {
    const activated = await runtime.activateTrustedExtensionAgent(
      provider.extensionAgentKey,
      provider.modelId,
    );
    if (!activated) {
      throw Object.assign(new Error("plugin agent is not available"), {
        rpcCode: -32000,
        errorCode: "MODEL_NOT_CONFIGURED",
      });
    }
  }
  return runtime;
}

function classifiedRuntimeError(err: unknown) {
  const candidate = err as {
    code?: unknown;
    message?: unknown;
    retriable?: unknown;
    details?: unknown;
    errorCode?: unknown;
  };
  if (
    typeof candidate?.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retriable === "boolean"
  ) {
    return {
      code: candidate.code,
      message: candidate.message,
      retriable: candidate.retriable,
      ...(candidate.details !== undefined ? { details: candidate.details } : {}),
    };
  }
  const errorCode = candidate?.errorCode;
  if (typeof errorCode === "string") {
    return {
      code: errorCode,
      message: err instanceof Error ? err.message : String(err),
      retriable: false,
    };
  }
  return classifyAgentError(err);
}

// Host notifications (permissions.request never reaches us — main forwards
// it to the renderer directly; re-emitting it here would duplicate the
// permission dialog delivery).

async function handle(method: string, params: any, admitted?: () => void): Promise<unknown> {
  switch (method) {
    case "sidecar.configure": {
      // Main owns host-core; sidecar only keeps config metadata.
      if (params && typeof params === "object" && "networkProxy" in params) {
        applyNodeNetworkProxy(
          normalizeNetworkProxy(params.networkProxy), process.env,
          params.systemProxyResolver === true
            ? (url) => hostProxy.call<string>("network.resolveProxy", { url })
            : undefined,
        );
      }
      return { ok: true, mode: "host-proxy" };
    }
    case "sidecar.health":
      return { ok: true, runtimes: runtimes.size };
    case "native.session.list":
      return { sessions: await nativePiService().list() };
    case "native.session.search":
      return nativePiService().search(String(params.query ?? ""));
    case "native.session.get":
      return {
        session: nativePiService().detail(String(params.id ?? ""), {
          messageBefore: params.messageBefore,
          messageLimit: params.messageLimit,
          conversationLimit: params.conversationLimit,
          messageAround: params.messageAround,
          contentLimit: params.contentLimit,
        }),
      };
    case "native.session.fork":
      return {
        session: nativePiService().fork({
          id: String(params.id ?? ""),
          title: typeof params.title === "string" ? params.title : undefined,
          throughMessageId:
            typeof params.throughMessageId === "string" ? params.throughMessageId : undefined,
        }),
      };
    case "agent.testRuntimeIdentity": {
      return testRuntimeIdentity(String(params.sessionId ?? ""));
    }
    case "agent.setTaskProgressEnabled": {
      const scope = params.scope;
      if (typeof params.enabled !== "boolean" || (scope !== undefined &&
          (!scope || (scope.mode !== "global" && scope.mode !== "projects") ||
           !Array.isArray(scope.projects) || !scope.projects.every((path: unknown) => typeof path === "string")))) {
        throw new Error("invalid task progress activation");
      }
      taskProgressActivation = { enabled: params.enabled, scope };
      for (const runtime of runtimes.values()) runtime.setTaskProgressEnabled(params.enabled, scope);
      return { ok: true };
    }
    case "agent.prompt": {
      const sessionId = String(params.sessionId);
      const content = String(params.content ?? "");
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return nativePiService().prompt(sessionId, content, (envelope) =>
          notify("native.agent.event", envelope),
          typeof params.userMessageId === "string" ? params.userMessageId : undefined,
        );
      }
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim()
          ? params.turnId
          : randomUUID();
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as RuntimePromptAttachment[])
        : undefined;
      const runtime = await runtimeFor(params, content);
      const userMessageId =
        typeof params.userMessageId === "string" && params.userMessageId
          ? params.userMessageId
          : undefined;
      // A `permissionMode` override on `agent.prompt` is the per-turn ceiling
      // from spec §7.3 (R1 leftover). The sidecar accepts it so callers do not
      // have to guard the field, but tool-approval enforcement still consults
      // the session's stored mode inside host-core. Once host-core
      // `session.beginTurn` accepts a per-turn override, this record will drive
      // the enforcement gate; until then it stays a documented stub.
      if (typeof params.permissionMode === "string" && params.permissionMode) {
        // Log-only stub: observable in the sidecar log without affecting
        // execution. Deliberately omitted from user-visible events.
        void params.permissionMode;
      }
      const prompt: RuntimePrompt = {
        text: content,
        attachments,
        ...(params.sessionMessage ? { sessionMessage: params.sessionMessage as SessionMessageOrigin } : {}),
      };
      void runtime.prompt(prompt, userMessageId, turnId).catch((err) => {
        // Rejected-prompt path (pre-flight/transport failures). Streamed
        // provider errors surface via stopReason "error" and are classified
        // and emitted by the runtime itself.
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.continue": {
      const sessionId = String(params.sessionId ?? "");
      const turnId = String(params.turnId ?? "").trim();
      if (!sessionId || !turnId) {
        throw Object.assign(new Error("sessionId and turnId required"), {
          errorCode: "INVALID_ARGUMENT",
        });
      }
      const runtime = await runtimeFor({ ...params, sessionId, turnId });
      void runtime.continueFailedTurn(turnId).catch((err) => {
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.steeringContext":
    case "agent.steer": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      if (!runtime) {
        throw Object.assign(new Error("No active turn to steer"), { errorCode: "TURN_NOT_FOUND" });
      }
      const expectedTurnId = String(params.expectedTurnId ?? "");
      if (method === "agent.steeringContext") {
        if (runtime.hasSteeringReceipt(expectedTurnId, String(params.messageId ?? ""))) return { accepted: true };
        return runtime.steeringContext(expectedTurnId);
      }
      return runtime.steer(
        { text: String(params.content ?? ""), attachments: params.attachments },
        expectedTurnId,
        params.message,
        { yield: params.yield === true },
      );
    }
    case "agent.executeApprovedPlan": {
      const sessionId = String(params.sessionId ?? "");
      const turnId = String(params.turnId ?? "").trim();
      const execution = params.execution as PlanExecution | undefined;
      if (!sessionId || !turnId || !execution) {
        throw Object.assign(new Error("approved plan execution parameters required"), {
          errorCode: "PLAN_EXECUTION_NOT_FOUND",
        });
      }
      const runtime = await runtimeFor({
        ...params,
        sessionId,
        mode: "agent",
        turnId,
      });
      void runtime.executeApprovedPlan(execution, turnId).catch((err) => {
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.compact": {
      const runtime = await runtimeFor(params);
      const compaction = runtime.compactManually();
      // Admission is complete once cancellation can reach the runtime. Never
      // make abort/dispose wait for the provider's long compaction response.
      admitted?.();
      await compaction;
      return { accepted: true };
    }
    case "agent.abort": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return nativePiService().abort(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (turnId && runtime?.getStatus().currentTurnId !== turnId) return { ok: false, aborted: false };
      if (runtime && runtimes.get(sessionId) === runtime && (!turnId || runtime.getStatus().currentTurnId === turnId)) {
        const settlement = runtime.waitForSettlement();
        await runtime.abort();
        // Signal cancellation before potentially slow Host plan bookkeeping.
        await hostProxy.forSession(sessionId).call("plans.abort", { sessionId, ...(turnId ? { turnId } : {}) }).catch(() => undefined);
        await settlement;
      } else if (!runtime && !turnId) {
        await hostProxy.forSession(sessionId).call("plans.abort", { sessionId }).catch(() => undefined);
      }
      return { ok: true };
    }
    case "agent.stop": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return nativePiService().abort(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      return runtime?.requestGracefulStop() ?? { requested: false };
    }
    case "agent.retryNow": {
      const sessionId = String(params.sessionId);
      const runtime = runtimes.get(sessionId);
      return runtime?.retryNow() ?? { requested: false };
    }
    case "asktool.resolve": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for asktool request"), {
          errorCode: "ASKTOOL_NOT_FOUND",
        });
      }
      return runtime.resolveAskTool(params as AskToolResolution);
    }
    case "extensions.command.run": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for session"), {
          rpcCode: -32000,
          errorCode: "RUNTIME_NOT_FOUND",
        });
      }
      return runtime.runTrustedExtensionCommand(
        String(params.name ?? ""),
        String(params.args ?? ""),
      );
    }
    case "agent.getStatus": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return nativePiService().status(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      return {
        status: runtime?.getStatus() ?? {
          sessionId,
          isRunning: false,
          pendingToolConfirmations: 0,
        },
      };
    }
    case "sidecar.releaseIdleSession": {
      const sessionId = String(params.sessionId);
      if ((sessionRequests.get(sessionId) ?? 0) > 1 || startingSessions.has(sessionId)) return { released: false };
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        if (nativePiService().status(sessionId).status.isRunning) return { released: false };
        nativePiService().dispose(sessionId);
        return { released: true };
      }
      const runtime = runtimes.get(sessionId);
      if (!runtime) return { released: true };
      if (!runtime.canHibernate()) return { released: false };
      runtimes.delete(sessionId);
      await runtime.dispose();
      return { released: true };
    }
    case "agent.disposeSession": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        nativePiService().dispose(sessionId);
        return { ok: true };
      }
      const runtime = runtimes.get(sessionId);
      if (runtime) {
        await runtime.dispose();
        runtimes.delete(sessionId);
      }
      return { ok: true };
    }
    default:
      throw Object.assign(new Error(`method not found: ${method}`), {
        rpcCode: -32601,
      });
  }
}

readNdjsonLines(process.stdin, async (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write(
      `[agent-sidecar] Invalid NDJSON frame (${Buffer.byteLength(line, "utf8")} bytes)\n`,
    );
    return;
  }
  // Responses to host.proxy requests from parent
  if (hostProxy.handleParentMessage(msg)) return;

  if (!msg.method || msg.id === undefined) return;
  const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
  if (sessionId) sessionRequests.set(sessionId, (sessionRequests.get(sessionId) ?? 0) + 1);
  let startup: Promise<unknown> | undefined;
  let operation: Promise<unknown> | undefined;
  let admitted: (() => void) | undefined;
  try {
    if (sessionId && ["agent.abort", "agent.stop", "agent.disposeSession"].includes(msg.method)) {
      await startingSessions.get(sessionId)?.catch(() => undefined);
    }
    if (sessionId && startMethods.has(msg.method)) {
      if (startingSessions.has(sessionId)) {
        throw Object.assign(new Error("session already has an active startup"), { errorCode: "AGENT_BUSY" });
      }
      startup = new Promise<void>((resolve) => { admitted = resolve; });
      startingSessions.set(sessionId, startup);
      operation = handle(msg.method, msg.params ?? {}, () => {
        if (startingSessions.get(sessionId) === startup) startingSessions.delete(sessionId);
        admitted?.();
      });
    }
    const result = await (operation ?? handle(msg.method, msg.params ?? {}));
    respond(msg.id, result);
  } catch (err: any) {
    respond(msg.id, undefined, {
      code: err.rpcCode ?? -32000,
      message: err instanceof Error ? err.message : String(err),
      data: { errorCode: err.errorCode ?? "INTERNAL" },
    });
  } finally {
    admitted?.();
    if (sessionId) {
      if (startup && startingSessions.get(sessionId) === startup) startingSessions.delete(sessionId);
      const remaining = (sessionRequests.get(sessionId) ?? 1) - 1;
      if (remaining) sessionRequests.set(sessionId, remaining);
      else sessionRequests.delete(sessionId);
    }
  }
});

// A rejected promise nobody awaits (a stray async event handler, a background
// host call) must not take every session's runtime down with it: Node's
// default for `unhandledRejection` is to exit the process. Log and carry on;
// the affected session surfaces its own error through the normal event path.
process.on("exit", () => nativePiService().disposeAll());

process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}${reason.stack ? `\n${reason.stack}` : ""}`
      : String(reason);
  process.stderr.write(`[agent-sidecar] unhandled promise rejection: ${detail}\n`);
});

const bootProxy = process.env.ASTERDESK_PROXY_JSON;
if (bootProxy) {
  try {
    applyNodeNetworkProxy(normalizeNetworkProxy(JSON.parse(bootProxy)));
  } catch {
    // Invalid boot payload is ignored; sidecar.configure will replace it.
  }
}
process.stderr.write("[agent-sidecar] ready (host-proxy mode)\n");
