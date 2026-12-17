import { canAcceptAssistantTask, type RemoteAssistantAccess, type RemoteAssistantChat, type SessionCollaborationMessage, type RemoteProfileEntry } from "@asterdesk/shared";
import type { HostRpc } from "@asterdesk/host-runtime";
import type { createAssistantController } from "./services/assistant-controller";

type Controller = Pick<ReturnType<typeof createAssistantController>, "snapshot" | "open" | "control" | "create" | "reminderFromUi" | "isAssistantSession">;
type Entry = RemoteProfileEntry & { scope: string; status: string; deletedAt?: number | null };
const active = (m: Entry) => m.scope === "global" && m.status === "active" && m.deletedAt == null;

// Only explicit projections cross the paired-device boundary. No generic
// dispatcher, registration grants, task ledgers or memory origins.
export function remoteAssistant(controller: Controller, getHost: () => HostRpc | null): RemoteAssistantAccess {
  async function profileHost() {
    const { primarySessionId } = await controller.snapshot();
    const host = getHost();
    if (!host || !primarySessionId || !(await controller.isAssistantSession(primarySessionId)) || getHost() !== host)
      throw Error("Assistant unavailable");
    return host;
  }
  return {
    async chat({ sessionId, messageIds }) {
      const host = getHost();
      const { primarySessionId, proposals } = await controller.snapshot();
      if (!host || !(await controller.isAssistantSession(sessionId))) {
        throw Error("Assistant unavailable");
      }
      // Read serially. A missing historical receipt must not hide other cards.
      const receipts: RemoteAssistantChat["receipts"] = [];
      for (const messageId of messageIds) {
        if (host !== getHost()) throw Error("Host changed");
        try {
          const { message } = await host.call<{ message: SessionCollaborationMessage }>(
            "session.collaboration.message", { messageId });
          if (message?.id !== messageId || message.sourceSessionId !== sessionId ||
              message.pluginId !== "pi.session-orchestrator" || message.kind === "completion") continue;
          receipts.push({ messageId, sessionId: message.targetSessionId, title: message.targetTitle,
            status: message.status, paused: message.taskOutcome?.state === "paused" });
        } catch {
          // The caller displays unavailable for omitted IDs and retries on refresh.
          console.warn("Assistant chat receipt unavailable");
        }
      }
      if (host !== getHost()) throw Error("Host changed");
      return {
        receipts,
        proposals: proposals.filter(p => p.sourceSessionId === sessionId && primarySessionId === sessionId)
          .map(({ requestId, title, objective, acceptance, projectPath, reportAt, sessionId, createdAt }) =>
            ({ requestId, title, objective, acceptance, projectPath, reportAt, sessionId, createdAt })),
      };
    },
    async snapshot() {
      const { primarySessionId, tasks, reports, reminders, proposals, pending } = await controller.snapshot();
      return {
        primarySessionId,
        tasks: tasks.map(task => ({
          id: task.id, title: task.title, state: task.state, updatedAt: task.updatedAt,
          workSessionId: task.workSessionId, summary: task.summary, reason: task.reason,
          acceptable: canAcceptAssistantTask(task), resumable: task.state === "paused" || (task.state === "needs_confirmation" && !!task.resumeState),
        })),
        pending: pending.filter(row => !row.cancelled).map(({ id, title }) => ({ id, title })),
        proposals: proposals.map(({ requestId, title, objective, acceptance, projectPath, reportAt, sessionId }) =>
          ({ requestId, title, objective, acceptance, projectPath, reportAt, sessionId })),
        reports: reports.map(({ taskId, title, state, summary, reason, observedAt }) =>
          ({ taskId, title, state, summary, reason, observedAt })),
        reminders: reminders.map(({ id, text, state, revision, dueAt, recurrence }) => ({ id, text, state, revision, dueAt, ...(recurrence ? { recurrence } : {}) })),
      };
    },
    async profile(offset) {
      const host = await profileHost();
      const page = await host.call<{ memories: Entry[]; total: number }>("memory.manage", {
        action: "list", scope: "global", status: "active", includeDeleted: false, offset,
      });
      return { total: page.total, memories: page.memories.filter(active).map(({ id, revision, title, content }) =>
        ({ id, revision, title, content })) };
    },
    async command(input) {
      switch (input.action) {
        case "open": return { sessionId: (await controller.open()).sessionId };
        case "edit":
        case "archive": {
          const host = await profileHost();
          const { memory } = await host.call<{ memory?: Entry }>("memory.manage", { action: "get", id: input.id });
          if (!memory || !active(memory) || memory.revision !== input.revision || getHost() !== host)
            throw Error("Profile entry changed");
          await host.call("memory.manage", { action: "update", id: input.id, revision: input.revision,
            ...(input.action === "archive" ? { status: "reference" } : { title: input.title, content: input.content }) });
          break;
        }
        case "createReminder":
          await controller.reminderFromUi({ action: "create", requestId: input.requestId, text: input.text, dueAt: input.dueAt });
          break;
        case "updateReminder":
          await controller.reminderFromUi({ action: "update", id: input.id, revision: input.revision, text: input.text, dueAt: input.dueAt });
          break;
        case "cancelReminder":
          await controller.reminderFromUi({ action: "cancel", id: input.id, revision: input.revision });
          break;
        case "confirm": {
          const proposal = (await controller.snapshot()).proposals.find(p => p.requestId === input.id);
          if (!proposal) throw Error("Proposal unavailable");
          const { requestId, sourceSessionId, projectPath, sessionId, title, objective, acceptance, reportAt, startAt, modelKey, thinkingLevel } = proposal;
          await controller.create({ requestId, sourceSessionId, projectPath, sessionId, title, objective, acceptance,
            reportAt, startAt, modelKey, thinkingLevel, independentReview: input.independentReview });
          break;
        }
        default:
          await controller.control({ action: input.action, id: input.id });
      }
      return {};
    },
  };
}
