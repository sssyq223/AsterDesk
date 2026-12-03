import { createHash } from "node:crypto";
import type { AgentEventEnvelope, GroupChatRole, ThinkingLevel, UiMessage } from "@asterdesk/shared";
import {
  completeOneShot,
  type RuntimeProviderConfig,
} from "@asterdesk/agent-runtime";

import type { HostProcess } from "../host-process";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";

export type GroupChatUtterance = {
  messageId: string;
  content: string;
};

export type { GroupChatRole } from "@asterdesk/shared";

type GroupChatLaunchOptions = {
  mode: "agent";
  providerId?: string;
  modelId?: string;
  thinkingLevel: ThinkingLevel;
};

type GroupChatLaunch = {
  providerId: string;
  modelId: string;
  sidecarParams: {
    provider: RuntimeProviderConfig & { authKind?: string };
    thinkingLevel: Parameters<typeof completeOneShot>[2];
  };
};

export type GroupChatReplyRequest = {
  sessionId: string;
  requestId: string;
  turnId: string;
  utterances: readonly GroupChatUtterance[];
  roles: readonly GroupChatRole[];
};

export type GroupChatReplyDependencies = {
  getHost: () => HostProcess | null;
  resolveAgentRuntimeLaunch: (
    sessionId: string,
    session: Record<string, unknown>,
    settings: Record<string, unknown>,
    options: GroupChatLaunchOptions,
  ) => Promise<GroupChatLaunch>;
  completeOneShot?: typeof completeOneShot;
  vendorOAuth: VendorOAuth;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
};

function stableReplyId(requestId: string, utteranceId: string, roleId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([requestId, utteranceId, roleId]))
    .digest("hex");
  return `group-reply:${digest}`;
}

function validateRequest(request: GroupChatReplyRequest): void {
  if (!request || typeof request.sessionId !== "string" || !request.sessionId.trim()) {
    throw Object.assign(new Error("sessionId is required"), { errorCode: "INVALID_ARGUMENT" });
  }
  if (typeof request.requestId !== "string" || !request.requestId.trim()) {
    throw Object.assign(new Error("requestId is required"), { errorCode: "INVALID_ARGUMENT" });
  }
  if (typeof request.turnId !== "string" || !request.turnId.trim()) {
    throw Object.assign(new Error("turnId is required"), { errorCode: "INVALID_ARGUMENT" });
  }
  if (!Array.isArray(request.utterances) || request.utterances.length === 0) {
    throw Object.assign(new Error("At least one user utterance is required"), { errorCode: "INVALID_ARGUMENT" });
  }
  if (!Array.isArray(request.roles) || request.roles.length < 2 || request.roles.length > 3) {
    throw Object.assign(new Error("A group chat requires two or three roles"), { errorCode: "INVALID_ARGUMENT" });
  }
  if (request.utterances.some((item) =>
    !item || typeof item.messageId !== "string" || !item.messageId.trim() ||
    typeof item.content !== "string" || !item.content.trim()
  )) {
    throw Object.assign(new Error("Each utterance requires messageId and non-empty content"), { errorCode: "INVALID_ARGUMENT" });
  }
  const roleIds = new Set<string>();
  for (const role of request.roles) {
    if (
      !role || typeof role.roleId !== "string" || !role.roleId.trim() ||
      typeof role.displayName !== "string" || !role.displayName.trim() ||
      typeof role.instructions !== "string" || !role.instructions.trim() ||
      roleIds.has(role.roleId)
    ) {
      throw Object.assign(new Error("Each role requires a unique roleId, displayName, and instructions"), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    roleIds.add(role.roleId);
  }
}

/** Generate and persist each role reply in utterance order, then role order. */
export async function runGroupChatReplies(
  request: GroupChatReplyRequest,
  dependencies: GroupChatReplyDependencies,
): Promise<UiMessage[]> {
  validateRequest(request);
  const host = dependencies.getHost();
  if (!host) throw new Error("backend unavailable");

  const { session } = await host.call<{ session?: Record<string, unknown> }>("session.get", {
    id: request.sessionId,
    summaryOnly: true,
  });
  if (!session) {
    throw Object.assign(new Error("Session not found"), { errorCode: "NOT_FOUND" });
  }
  const settings = await host.call<Record<string, unknown>>("settings.get");
  const replies: UiMessage[] = [];
  const preceding: Array<{ speaker: string; content: string }> = [];

  for (const utterance of request.utterances) {
    preceding.push({ speaker: "User", content: utterance.content });
    for (const role of request.roles) {
      const launch = await dependencies.resolveAgentRuntimeLaunch(
        request.sessionId,
        session,
        settings,
        {
          mode: "agent",
          providerId: role.providerId,
          modelId: role.modelId,
          thinkingLevel: role.thinkingLevel === "omit" ? "off" : role.thinkingLevel ?? "off",
        },
      );
      const provider = {
        ...launch.sidecarParams.provider,
        ...(launch.sidecarParams.provider.authKind === OAUTH_AUTH_KIND
          ? { resolveAuth: () => dependencies.vendorOAuth.resolveAuth(launch.providerId) }
          : {}),
      } as RuntimeProviderConfig;
      const transcript = preceding
        .map(({ speaker, content }) => `${speaker}:\n${content}`)
        .join("\n\n");
      const context: Parameters<typeof completeOneShot>[1] = {
        systemPrompt: `${role.instructions.trim()}\n\nYou are responding in a group conversation as ${role.displayName.trim()}. Reply to the latest user message while considering the preceding conversation. Output only your reply.`,
        messages: [
          {
            role: "user",
            content: transcript,
            timestamp: Date.now(),
          },
        ],
      };
      const result = await (dependencies.completeOneShot ?? completeOneShot)(
        provider,
        context,
        launch.sidecarParams.thinkingLevel,
        { sessionId: request.sessionId },
      );
      const message: UiMessage = {
        id: stableReplyId(request.requestId, utterance.messageId, role.roleId),
        role: "assistant",
        content: result.text,
        createdAt: new Date().toISOString(),
        status: "complete",
        agentName: role.displayName.trim(),
        providerId: launch.providerId,
        modelId: launch.modelId,
        ...(result.usage ? { usage: result.usage } : {}),
      };

      // Persist before fan-out so a renderer reload can recover every emitted row.
      await host.call("session.appendMessage", {
        sessionId: request.sessionId,
        message,
        turnId: request.turnId,
      });
      const envelope = {
        sessionId: request.sessionId,
        turnId: request.turnId,
        ts: Date.now(),
        event: { type: "message_start", message },
      } satisfies AgentEventEnvelope;
      dependencies.emitAgentEvent(envelope);
      dependencies.emitAgentEvent({
        ...envelope,
        ts: Date.now(),
        event: { type: "message_end", message },
      });
      replies.push(message);
      preceding.push({ speaker: role.displayName.trim(), content: result.text });
    }
  }

  return replies;

}
