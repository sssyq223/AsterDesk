import { filterSidebarSnapshot } from "@asterdesk/shared";
import type { AgentHost, Principal } from "@asterdesk/agent-host";
import { RacpError } from "@asterdesk/agent-host";
import {
  RemoteAssistantCommandSchema, RemoteAssistantChatSchema,
  RacpApprovalResponseSchema,
  WorkspacePluginFilesRequestSchema,
  RacpCursorSchema,
  RacpInputResponseSchema,
  RacpRequestContextSchema,
  type RacpCursor,
  type RacpLimits,
  type RacpOperation,
  type RacpServerCapabilities,
  type RacpEventEnvelope,
} from "@asterdesk/shared";
import Type from "typebox";
import * as Value from "typebox/value";

import type { DeviceTokenAuthenticator } from "./auth.js";
import type { RacpHostOperations } from "./host-operations.js";
import type { RacpConnection } from "./server.js";

export type OperationContext = {
  connection: RacpConnection;
  principal: Principal;
  agentHost: AgentHost;
  operations: RacpHostOperations;
  authenticator: DeviceTokenAuthenticator;
  limits: RacpLimits;
  capabilities: RacpServerCapabilities;
  traceId: string;
  now: () => number;
  deliverEvent: (envelope: RacpEventEnvelope) => void;
  closeSubscription: (subscriptionId: string, error: RacpError, lastSafeCursor: RacpCursor) => void;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
};

export type OperationHandler = (context: OperationContext, params: Record<string, unknown>) => Promise<unknown>;

const SessionGetParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  predictionTurnId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  includePrediction: Type.Optional(Type.Boolean()),
});
const SessionContextParams = Type.Object({
  sessionId: Type.String({ minLength: 1, maxLength: 256 }),
}, { additionalProperties: false });
const SessionIdParams = Type.Object({ sessionId: Type.String({ minLength: 1 }) });
const PromptEnhanceParams = Type.Object({
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  draft: Type.String({ minLength: 1 }),
  providerId: Type.Optional(Type.String({ minLength: 1 })),
  modelId: Type.Optional(Type.String({ minLength: 1 })),
  thinkingLevel: Type.Optional(Type.Union([
    Type.Literal("off"),
    Type.Literal("minimal"),
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
    Type.Literal("xhigh"),
    Type.Literal("max"),
  ])),
});
const TurnIdParams = Type.Object({ turnId: Type.String({ minLength: 1 }) });
const AttachParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  role: Type.Optional(Type.Union([Type.Literal("viewer"), Type.Literal("controller"), Type.Literal("approver"), Type.Literal("owner")])),
  after: Type.Optional(RacpCursorSchema),
  includeSnapshot: Type.Optional(Type.Boolean()),
  deferContextUsage: Type.Optional(Type.Boolean()),
});
const SubscribeParams = Type.Object({
  scope: Type.Union([Type.Literal("session"), Type.Literal("host")]),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  after: Type.Optional(RacpCursorSchema),
});
const TurnStartParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  admission: Type.Optional(Type.Union([Type.Literal("reject_if_busy"), Type.Literal("queue")])),
  input: Type.Object({
    text: Type.String(),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    sessionMessageId: Type.Optional(Type.String()),
    /** Client-chosen id for the durable user row (D288). */
    messageId: Type.Optional(Type.String()),
  }),
  context: RacpRequestContextSchema,
});
const HistoryParams = Type.Object({
  projection: Type.Optional(Type.Union([Type.Literal("messages"), Type.Literal("usage")])),
  sessionId: Type.String({ minLength: 1 }),
  beforeItemId: Type.Optional(Type.String()),
  beforeCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
});
const SessionCreateParams = Type.Object({
  title: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.String()),
  mode: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("plan"), Type.Literal("goal")])),
  providerId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  permissionMode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")])),
});
const SessionConfigureParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  mode: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("plan"), Type.Literal("goal")])),
  providerId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  permissionMode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")])),
});
const WorkspacePathParams = Type.Object({ sessionId: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()) });
const TerminalOpenParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  cols: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  /** Re-attach to a terminal this session already has open. */
  terminalId: Type.Optional(Type.String({ minLength: 1 })),
});
const TerminalInputParams = Type.Object({ terminalId: Type.String({ minLength: 1 }), data: Type.String() });
const TerminalResizeParams = Type.Object({
  terminalId: Type.String({ minLength: 1 }),
  cols: Type.Integer({ minimum: 1, maximum: 1000 }),
  rows: Type.Integer({ minimum: 1, maximum: 1000 }),
});
const TerminalIdParams = Type.Object({ terminalId: Type.String({ minLength: 1 }) });
const PairParams = Type.Object({ deviceLabel: Type.Optional(Type.String()) });
const AttachmentCreateParams = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1, maxLength: 255 }),
  mimeType: Type.String({ minLength: 1, maxLength: 255 }),
  sizeBytes: Type.Integer({ minimum: 0 }),
  sha256: Type.String({ pattern: "^[0-9a-fA-F]{64}$" }),
});
const AttachmentCompleteParams = Type.Object({
  attachmentId: Type.String({ minLength: 1 }),
  sizeBytes: Type.Integer({ minimum: 0 }),
  sha256: Type.String({ pattern: "^[0-9a-fA-F]{64}$" }),
});

function check<T extends Type.TSchema>(schema: T, params: unknown): Type.Static<T> {
  if (!Value.Check(schema, params)) {
    const first = Value.Errors(schema, params)[Symbol.iterator]().next().value as { path?: string; message?: string } | undefined;
    throw new RacpError("INVALID_ARGUMENT", `invalid params${first?.path ? ` at ${first.path}` : ""}: ${first?.message ?? "schema mismatch"}`);
  }
  return params;
}

function requireTerminal(context: OperationContext) {
  const terminal = context.operations.terminal;
  if (!terminal || !context.capabilities.terminal) {
    throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer terminals");
  }
  return terminal;
}

function unavailable(capability: string): OperationHandler {
  return async () => {
    throw new RacpError("CAPABILITY_UNAVAILABLE", `${capability} is not offered by this Host`);
  };
}

/** The operation catalog bound to the Agent Host module and the Host operations. */
export function createOperations(): Map<RacpOperation, OperationHandler> {
  const handlers = new Map<RacpOperation, OperationHandler>();

  handlers.set("connection/initialize", async () => {
    throw new RacpError("CONFLICT", "the connection is already initialized");
  });
  handlers.set("connection/ping", async (context) => ({ ok: true, serverTime: new Date(context.now()).toISOString() }));
  handlers.set("connection/pair", async (context, params) => {
    const input = check(PairParams, params);
    if (context.connection.auth.kind !== "pairing") {
      throw new RacpError("FORBIDDEN", "connection/pair needs a pairing token on the upgrade request");
    }
    const paired = await context.authenticator.pair(
      context.connection.auth.tokenHash,
      input.deviceLabel?.trim() || "desktop",
      ["owner"],
    ).catch((error: unknown) => {
      const code = (error as { errorCode?: string })?.errorCode;
      if (code === "PAIRING_FAILED" || code === "PAIRING_TOKEN_EXPIRED") {
        throw new RacpError(code, error instanceof Error ? error.message : String(error));
      }
      throw error;
    });
    context.log("info", "device paired", { deviceId: paired.deviceId, connectionId: context.connection.id });
    // The pairing connection stays unprivileged: the client reconnects with the device token.
    return { deviceId: paired.deviceId, deviceToken: paired.token, roles: ["owner"] };
  });
  handlers.set("host/list", async () => {
    throw new RacpError("METHOD_NOT_FOUND", "host/list exists only behind a Gateway");
  });

  handlers.set("project/list", async (context) => ({ projects: await context.operations.projects.list() }));
  handlers.set("model/list", async (context) => ({ models: await context.operations.models?.list() ?? [] }));
  const assistant = (context: OperationContext) => {
    if (!context.principal.pairedDevice || !context.principal.roles.includes("owner")) {
      throw new RacpError("FORBIDDEN", "Assistant management requires a paired owner");
    }
    if (!context.operations.assistant) throw new RacpError("METHOD_NOT_FOUND", "Assistant management unavailable");
    return context.operations.assistant;
  };
  async function assistantResult<T>(operation: Promise<T>): Promise<T> {
    try { return await operation; }
    catch (cause) {
      if (cause instanceof RacpError) throw cause;
      const raw = cause instanceof Error ? cause.message : String(cause);
      if (/^CONFLICT:|revision|expired|already used|冲突|已变化|已过期|已丢弃/i.test(raw)) {
        throw new RacpError("CONFLICT", "Resource changed or conflicted. Refresh before retrying.");
      }
      if (/^PERMISSION_DENIED:|not allowed|consent required|unauthorized|未授权|需要确认/i.test(raw)) {
        throw new RacpError("FORBIDDEN", "Operation is not permitted.");
      }
      if (/^INVALID_|invalid|must be|required|limit|上限|无效|未来|须在|请选择/i.test(raw)) {
        throw new RacpError("INVALID_ARGUMENT", "Invalid assistant request parameters.");
      }
      throw new RacpError("INTERNAL", "Assistant operation failed. Refresh before retrying.");
    }
  }
  handlers.set("assistant/snapshot", async (context, params) => {
    const { chat, settings } = check(Type.Object({
      chat: Type.Optional(RemoteAssistantChatSchema),
      settings: Type.Optional(Type.Literal(true)),
    }, { additionalProperties: false }), params);
    const access = assistant(context);
    if (chat && settings) throw new RacpError("INVALID_ARGUMENT", "chat and settings cannot be combined");
    if (settings) {
      if (!access.settings) throw new RacpError("METHOD_NOT_FOUND", "Assistant settings unavailable");
      return assistantResult(access.settings());
    }
    if (!chat) return assistantResult(access.snapshot());
    if (!access.chat) throw new RacpError("METHOD_NOT_FOUND", "Assistant chat unavailable");
    return assistantResult(access.chat(chat));
  });
  handlers.set("assistant/profile", async (context, params) => {
    const { offset, versionId } = check(Type.Object({
      offset: Type.Integer({ minimum: 0, maximum: 1000000 }),
      versionId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    }, { additionalProperties: false }), params);
    return assistantResult(assistant(context).profile(offset, versionId));
  });
  handlers.set("assistant/command", async (context, params) =>
    assistantResult(assistant(context).command(check(RemoteAssistantCommandSchema, params))));
  // A remote client cannot read the Host's settings, so the appearance echo is
  // its only source for the user bubble preset. A Host without the accessor
  // answers `null` and the client falls back to the shipped defaults.
  handlers.set("appearance/get", async (context) => ({ appearance: await context.operations.appearance?.get() ?? null }));
  handlers.set("project/register", async (context, params) => {
    const input = check(Type.Object({ path: Type.String({ minLength: 1 }) }), params);
    const project = await context.operations.projects.register(input.path);
    return { project };
  });
  handlers.set("project/delete", async (context, params) => {
    const input = check(Type.Object({ projectId: Type.String({ minLength: 1 }) }), params);
    return context.operations.projects.remove(input.projectId);
  });
  handlers.set("project/browse", async (context, params) => {
    const input = check(Type.Object({ path: Type.Optional(Type.String()) }), params);
    return context.operations.projects.browse(input.path);
  });

  handlers.set("session/list", async (context) => {
    const sessions = await context.operations.sessions.list();
    const sidebar = await context.operations.sidebar?.get();
    return { sessions: sessions.map((summary) => context.agentHost.describeSession(summary)),
      ...(sidebar ? { sidebar: filterSidebarSnapshot(sidebar, new Set(sessions.map(s => s.id))) } : {}) };
  });
  handlers.set("session/context", async (context, params) => {
    const { sessionId } = check(SessionContextParams, params);
    const catalog = context.operations.sessions;
    if (!catalog.context) throw new RacpError("CAPABILITY_UNAVAILABLE", "Session context is unavailable");
    const unavailable = () => new RacpError("CAPABILITY_UNAVAILABLE", "Session context is unavailable");
    const visible = await catalog.list().catch(() => { throw unavailable(); });
    if (!visible.some((session) => session.id === sessionId)) throw new RacpError("NOT_FOUND", "Unknown session");
    const snapshot = await catalog.context(sessionId).catch((error: unknown) => {
      if (error instanceof RacpError && error.code === "NOT_FOUND") throw new RacpError("NOT_FOUND", "Unknown session");
      throw unavailable();
    });
    if (snapshot.sessionId !== sessionId) throw new RacpError("NOT_FOUND", "Unknown session");
    return snapshot;
  });
  handlers.set("session/get", async (context, params) => {
    const input = check(SessionGetParams, params);
    const summary = (await context.operations.sessions.list()).find((candidate) => candidate.id === input.sessionId);
    if (!summary) throw new RacpError("NOT_FOUND", `session ${input.sessionId} is unknown`);
    const { principal, operations } = context;
    let predictionTurnId = input.predictionTurnId;
    if (predictionTurnId) {
      try {
        const turn = context.agentHost.getTurn(predictionTurnId);
        if (turn.sessionId === input.sessionId && turn.historyTurnId) predictionTurnId = turn.historyTurnId;
      } catch {
        // Callers may supply a durable/history turn id not tracked in active AgentHost state.
      }
    }
    const wantsPrediction = Boolean(predictionTurnId || input.includePrediction === true);
    const prediction = wantsPrediction && principal.pairedDevice &&
      principal.roles.some(role => role === "controller" || role === "owner")
      ? await operations.mobilePrediction?.(input.sessionId, predictionTurnId) : undefined;
    return { session: context.agentHost.describeSession(summary), ...(prediction !== undefined ? { prediction } : {}) };
  });
  handlers.set("session/create", async (context, params) => {
    const input = check(SessionCreateParams, params);
    const summary = await context.operations.sessions.create(input, context.principal);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/attach", async (context, params) => {
    const input = check(AttachParams, params);
    return context.agentHost.attach(context.principal, {
      sessionId: input.sessionId,
      ...(input.role ? { role: input.role } : {}),
      ...(input.after ? { after: input.after } : {}),
      ...(input.deferContextUsage ? { deferContextUsage: true } : {}),
      ...(input.includeSnapshot !== undefined ? { includeSnapshot: input.includeSnapshot } : {}),
    });
  });
  handlers.set("session/attachment/preview", async (context, params) => {
    const input = check(Type.Object({
      sessionId: Type.String({ minLength: 1 }), messageId: Type.String({ minLength: 1 }),
      attachmentIndex: Type.Integer({ minimum: 0, maximum: 99 }),
    }, { additionalProperties: false }), params);
    if (!context.operations.attachmentPreviews) throw new RacpError("CAPABILITY_UNAVAILABLE", "image previews are unavailable");
    return context.operations.attachmentPreviews.read(input);
  });
  handlers.set("session/history", async (context, params) => {
    const input = check(HistoryParams, params);
    return context.agentHost.history(context.principal, input);
  });
  handlers.set("session/message/read", async (context, params) => {
    const input = check(Type.Object({
      sessionId: Type.String({ minLength: 1 }),
      messageId: Type.String({ minLength: 1 }),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16_384 })),
    }, { additionalProperties: false }), params);
    return context.agentHost.readMessageChunk(context.principal, input);
  });

  handlers.set("events/subscribe", async (context, params) => {
    const input = check(SubscribeParams, params);
    if (context.connection.subscriptions.size >= context.limits.maxSubscriptionsPerConnection) {
      throw new RacpError("RATE_LIMITED", "subscription limit reached for this connection", {
        details: { limit: context.limits.maxSubscriptionsPerConnection },
      });
    }
    const result = context.agentHost.subscribe(
      context.principal,
      { scope: input.scope, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.after ? { after: input.after } : {}) },
      {
        deliver: (envelope) => context.deliverEvent(envelope),
        close: (error, lastSafeCursor) => context.closeSubscription(result.subscriptionId, error, lastSafeCursor),
      },
    );
    context.connection.subscriptions.set(result.subscriptionId, {
      id: result.subscriptionId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    return result;
  });
  handlers.set("events/unsubscribe", async (context, params) => {
    const input = check(Type.Object({ subscriptionId: Type.String({ minLength: 1 }) }), params);
    const subscription = context.connection.subscriptions.get(input.subscriptionId);
    if (!subscription) return { removed: false };
    context.connection.subscriptions.delete(input.subscriptionId);
    return { removed: context.agentHost.unsubscribe(subscription.id, subscription.sessionId) };
  });
  handlers.set("events/ack", async (context, params) => {
    const input = check(Type.Object({ subscriptionId: Type.String({ minLength: 1 }), sequence: Type.Integer({ minimum: 0 }) }), params);
    if (context.connection.subscriptions.has(input.subscriptionId)) {
      context.agentHost.ack(input.subscriptionId, input.sequence);
    }
    return { ok: true };
  });

  handlers.set("turn/start", async (context, params) => {
    const input = check(TurnStartParams, params);
    if (Buffer.byteLength(input.input.text, "utf8") > context.limits.maxPromptBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "prompt exceeds maxPromptBytes");
    }
    if (input.input.attachments?.length && !context.operations.attachments) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "attachments are not offered by this Host");
    }
    const attachmentIds = (input.input.attachments ?? []).map((attachment) => {
      const id = (attachment as { id?: unknown })?.id;
      if (typeof id !== "string" || !id) {
        throw new RacpError("INVALID_ARGUMENT", "turn attachments must reference a ready attachment id");
      }
      return id;
    });
    const attachments = attachmentIds.length
      ? await context.operations.attachments!.resolve(context.principal, input.sessionId, attachmentIds)
      : [];
    return context.agentHost.startTurn(context.principal, {
      sessionId: input.sessionId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.admission ? { admission: input.admission } : {}),
      input: {
        text: input.input.text,
        ...(input.input.sessionMessageId ? { sessionMessageId: input.input.sessionMessageId } : {}),
        ...(input.input.messageId ? { userMessageId: input.input.messageId } : {}),
        ...(attachments.length ? { attachments } : {}),
      },
      context: input.context,
    });
  });
  handlers.set("turn/get", async (context, params) => ({ turn: context.agentHost.getTurn(check(TurnIdParams, params).turnId) }));
  handlers.set("turn/stop", async (context, params) => ({
    turn: await context.agentHost.stopTurn(context.principal, check(TurnIdParams, params).turnId),
  }));
  handlers.set("turn/interrupt", async (context, params) => ({
    turn: await context.agentHost.interruptTurn(context.principal, check(TurnIdParams, params).turnId),
  }));
  handlers.set("turn/cancel", async (context, params) => ({
    turn: await context.agentHost.cancelTurn(context.principal, check(TurnIdParams, params).turnId),
  }));
  handlers.set("turn/edit", async (context, params) => {
    const input = check(Type.Object({turnId: Type.String({minLength: 1}), text: Type.String()}, {additionalProperties: false}), params);
    if (Buffer.byteLength(input.text, "utf8") > context.limits.maxPromptBytes) throw new RacpError("PAYLOAD_TOO_LARGE", "prompt exceeds maxPromptBytes");
    return {turn: await context.agentHost.editQueuedTurn(context.principal, input.turnId, input.text)};
  });
  handlers.set("turn/reorder", async (context, params) => {
    const input = check(Type.Object({turnId: Type.String({minLength: 1}), direction: Type.Union([Type.Literal("up"), Type.Literal("down"), Type.Object({sessionId: Type.String({minLength: 1}), targetId: Type.String({minLength: 1}), placement: Type.Union([Type.Literal("before"), Type.Literal("after")])}, {additionalProperties: false})])}, {additionalProperties: false}), params);
    const result = await context.agentHost.reorderTurn(context.principal, input.turnId, input.direction);
    return {...result, queuedTurns: context.agentHost.queuedTurns(context.agentHost.getTurn(input.turnId).sessionId)};
  });
  handlers.set("turn/prioritize", async (context, params) => ({
    turn: await context.agentHost.prioritizeTurn(context.principal, check(TurnIdParams, params).turnId),
  }));

  handlers.set("turn/send-now", async (context, params) => {
    const input = check(Type.Object({ turnId: Type.String({ minLength: 1 }), expectedTurnId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])) }, { additionalProperties: false }), params);
    return { turn: await context.agentHost.sendQueuedNow(context.principal, input.turnId, input.expectedTurnId) };
  });
  handlers.set("prompt/enhance", async (context, params) => {
    if (!context.operations.prompts) throw new RacpError("CAPABILITY_UNAVAILABLE", "prompt enhancement is not offered by this Host");
    return context.operations.prompts.enhance(check(PromptEnhanceParams, params));
  });

  handlers.set("approval/respond", async (context, params) =>
    context.agentHost.respondApproval(context.principal, check(RacpApprovalResponseSchema, params)),
  );
  handlers.set("input/respond", async (context, params) =>
    context.agentHost.respondInput(context.principal, check(RacpInputResponseSchema, params)),
  );

  handlers.set("attachment/create", async (context, params) => {
    if (!context.operations.attachments) throw new RacpError("CAPABILITY_UNAVAILABLE", "attachments are not offered by this Host");
    const input = check(AttachmentCreateParams, params);
    if (input.sizeBytes > context.limits.maxAttachmentBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "attachment exceeds maxAttachmentBytes");
    }
    return context.operations.attachments.create(context.principal, input);
  });
  handlers.set("attachment/complete", async (context, params) => {
    if (!context.operations.attachments) throw new RacpError("CAPABILITY_UNAVAILABLE", "attachments are not offered by this Host");
    const input = check(AttachmentCompleteParams, params);
    if (input.sizeBytes > context.limits.maxAttachmentBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "attachment exceeds maxAttachmentBytes");
    }
    return context.operations.attachments.complete(context.principal, input);
  });
  handlers.set("tools/advertise", unavailable("tool relay"));

  handlers.set("session/revoke", async (context, params) => {
    const input = check(Type.Object({ deviceId: Type.String({ minLength: 1 }) }), params);
    const revoke = context.operations.revokeDevice;
    if (!revoke) throw new RacpError("CAPABILITY_UNAVAILABLE", "device revocation is not offered by this Host");
    return { revoked: await revoke(input.deviceId) };
  });
  handlers.set("session/archive", unavailable("session archival"));

  const requireOwnerIfAssistant = async (context: OperationContext, sessionId: string) => {
    if (context.principal.pairedDevice && context.principal.roles.includes("owner")) return;
    const target = (await context.operations.sessions.list()).find((candidate) => candidate.id === sessionId);
    if (target?.personalAssistant) {
      throw new RacpError("FORBIDDEN", "Assistant management requires a paired owner");
    }
  };
  handlers.set("session/configure", async (context, params) => {
    const { sessionId, ...input } = check(SessionConfigureParams, params);
    await requireOwnerIfAssistant(context, sessionId);
    const summary = await context.operations.sessions.configure(sessionId, input);
    context.agentHost.publishSessionChange("session.changed", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/fork", async (context, params) => {
    const input = check(Type.Object({ sessionId: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()), throughMessageId: Type.Optional(Type.String()) }), params);
    await requireOwnerIfAssistant(context, input.sessionId);
    const summary = await context.operations.sessions.fork(input.sessionId, input);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  });
  handlers.set("session/rename", async (context, params) => {
    const input = check(Type.Object({ sessionId: Type.String({ minLength: 1 }), title: Type.String({ minLength: 1 }) }), params);
    await requireOwnerIfAssistant(context, input.sessionId);
    await context.operations.sessions.rename(input.sessionId, input.title);
    const summary = (await context.operations.sessions.list()).find((candidate) => candidate.id === input.sessionId);
    if (summary) context.agentHost.publishSessionChange("session.changed", summary);
    return { ok: true };
  });
  handlers.set("session/delete", async (context, params) => {
    const input = check(SessionIdParams, params);
    await context.operations.sessions.delete(input.sessionId);
    return { ok: true };
  });
  handlers.set("session/compact", async (context, params) => {
    const input = check(SessionIdParams, params);
    return context.operations.sessions.compact(input.sessionId);
  });
  handlers.set("session/retry-now", async (context, params) => {
    const input = check(SessionIdParams, params);
    const sessions = context.operations.sessions;
    if (!sessions.retryNow) throw new RacpError("CAPABILITY_UNAVAILABLE", "immediate retry is not offered by this Host");
    return sessions.retryNow(input.sessionId);
  });

  handlers.set("workspace/pluginFiles", async (context, params) => {
    if (!context.operations.workspacePluginFiles || !context.capabilities.workspacePluginFiles) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", "this Host does not offer plugin workspace reads");
    }
    return context.operations.workspacePluginFiles.read(check(WorkspacePluginFilesRequestSchema, params));
  });
  handlers.set("workspace/list", async (context, params) => {
    const input = check(WorkspacePathParams, params);
    return context.operations.workspace.list(input.sessionId, input.path ?? "");
  });
  handlers.set("workspace/read", async (context, params) => {
    const input = check(WorkspacePathParams, params);
    if (!input.path) throw new RacpError("INVALID_ARGUMENT", "path is required");
    return context.operations.workspace.read(input.sessionId, input.path);
  });
  handlers.set("workspace/diff", async (context, params) => {
    const input = check(SessionIdParams, params);
    return context.operations.workspace.diff(input.sessionId);
  });

  handlers.set("terminal/open", async (context, params) => {
    const terminal = requireTerminal(context);
    const input = check(TerminalOpenParams, params);
    const sink = {
      output: (data: string) =>
        context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.output", { terminalId: opened.terminalId, data })),
      exit: (code: number | null) => {
        context.connection.terminals.delete(opened.terminalId);
        context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.changed", { terminalId: opened.terminalId, state: "exited", code }));
      },
    };
    let opened: Awaited<ReturnType<typeof terminal.open>>;
    if (input.terminalId) {
      const attached = await terminal.attach(input.terminalId, sink);
      if (!attached) throw new RacpError("NOT_FOUND", `terminal ${input.terminalId} is not open`);
      opened = attached;
    } else {
      opened = await terminal.open(input.sessionId, { cols: input.cols ?? 80, rows: input.rows ?? 24 }, sink);
    }
    context.connection.terminals.add(opened.terminalId);
    return opened;
  });
  handlers.set("terminal/input", async (context, params) => {
    const input = check(TerminalInputParams, params);
    await requireTerminal(context).input(input.terminalId, input.data);
    return { ok: true };
  });
  handlers.set("terminal/resize", async (context, params) => {
    const input = check(TerminalResizeParams, params);
    await requireTerminal(context).resize(input.terminalId, input.cols, input.rows);
    return { ok: true };
  });
  handlers.set("terminal/close", async (context, params) => {
    const input = check(TerminalIdParams, params);
    context.connection.terminals.delete(input.terminalId);
    await requireTerminal(context).close(input.terminalId);
    return { ok: true };
  });

  return handlers;
}

/** Terminal events are connection-local: they never enter the replay log (spec §5.3). */
function terminalEvent(
  context: OperationContext,
  sessionId: string,
  kind: "terminal.output" | "terminal.changed",
  payload: Record<string, unknown>,
): RacpEventEnvelope {
  const cursor = context.agentHost.hub.stream(sessionId).cursor();
  return {
    eventId: `term_${context.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    scope: "session",
    sessionId,
    epoch: cursor.epoch,
    ...(kind === "terminal.output" ? { afterSequence: cursor.sequence } : { sequence: cursor.sequence }),
    revision: 0,
    kind,
    occurredAt: new Date(context.now()).toISOString(),
    payload,
  };
}
