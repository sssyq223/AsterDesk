import type { AppSettings, RemoteAssistantAccess, RemoteAssistantChat, RemoteAssistantSettings, RemoteProfileDocument, RemoteProfileDocumentState, RemoteProfileVersion, SessionCollaborationMessage, RemoteProfileEntry } from "@asterdesk/shared";
import type { HostRpc } from "@asterdesk/host-runtime";
import type { createAssistantController } from "./services/assistant-controller";

type Controller = Pick<ReturnType<typeof createAssistantController>, "snapshot" | "open" | "control" | "create" | "reminderFromUi" | "isAssistantSession"> &
  Partial<Pick<ReturnType<typeof createAssistantController>, "remoteSnapshot">>;
type Entry = RemoteProfileEntry & { scope: string; status: string; deletedAt?: number | null };
type AssistantHooks = {
  isSessionBusy?(sessionId: string): boolean;
  onAssistantChanged?(): void;
  onSessionConfigured?(sessionId: string): void;
};
const active = (m: Entry) => m.scope === "global" && m.status === "active" && m.deletedAt == null;
const projectCandidates = (candidates?: { sessionId: string; summary: string; reusable: boolean }[]) =>
  candidates?.length ? candidates.map(({ sessionId, summary, reusable }) => ({ sessionId, summary, reusable })) : undefined;
const validPermissionMode = (value: unknown): "ask" | "accept-edits" | "auto" | "inherit" =>
  value === "accept-edits" || value === "auto" || value === "inherit" ? value : "ask";

// Only explicit projections cross the paired-device boundary. No generic
// dispatcher, registration grants, task ledgers or memory origins.
export function remoteAssistant(controller: Controller, getHost: () => HostRpc | null, hooks?: AssistantHooks): RemoteAssistantAccess {
  async function profileHost() {
    const { primarySessionId } = await controller.snapshot();
    const host = getHost();
    if (!host || !primarySessionId || !(await controller.isAssistantSession(primarySessionId)) || getHost() !== host)
      throw Error("Assistant unavailable");
    return { host, primarySessionId };
  }
  return {
    async settings(): Promise<RemoteAssistantSettings> {
      const host = getHost();
      if (!host) throw Error("Assistant unavailable");
      const [appSettings, snap] = await Promise.all([
        host.call<AppSettings>("settings.get"),
        controller.snapshot(),
      ]);
      if (getHost() !== host) throw Error("Host changed");
      let session: RemoteAssistantSettings["session"];
      if (snap.primarySessionId && await controller.isAssistantSession(snap.primarySessionId)) {
        const detail = await host.call<{ session?: { id: string; providerId?: string; modelId?: string; thinkingLevel?: string; permissionMode?: string } }>(
          "session.get", { id: snap.primarySessionId, summaryOnly: true },
        );
        if (detail.session) {
          session = {
            id: detail.session.id,
            providerId: detail.session.providerId ?? appSettings?.defaultProviderId,
            modelId: detail.session.modelId ?? appSettings?.defaultModelId,
            thinkingLevel: detail.session.thinkingLevel ?? "off",
            permissionMode: validPermissionMode(detail.session.permissionMode),
            isRunning: Boolean(hooks?.isSessionBusy?.(detail.session.id)),
          };
        }
      }
      return {
        assistantName: appSettings?.assistantName ?? "",
        assistantPersona: appSettings?.assistantPersona ?? "",
        assistantTimeAwareness: appSettings?.assistantTimeAwareness === true,
        ...(session ? { session } : {}),
      };
    },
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
          .map(({ requestId, title, objective, acceptance, projectPath, reportAt, startAt, modelKey, thinkingLevel, sessionId, createdAt, candidates }) => ({
            requestId, title, objective, acceptance, projectPath, reportAt, sessionId, createdAt,
            ...(startAt !== undefined ? { startAt } : {}),
            ...(modelKey !== undefined ? { modelKey } : {}),
            ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
            ...(candidates?.length ? { candidates: projectCandidates(candidates) } : {}),
          })),
      };
    },
    async snapshot() {
      const current = controller.remoteSnapshot
        ? await controller.remoteSnapshot()
        : { ...await controller.snapshot(), reminderCheckIns: undefined, reminderSeriesPolicies: undefined };
      const { primarySessionId, tasks, reports, reminders, proposals, pending } = current;
      return {
        primarySessionId,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(current.reminderCheckIns && { reminderCheckIns: current.reminderCheckIns }),
        ...(current.reminderSeriesPolicies && { reminderSeriesPolicies: current.reminderSeriesPolicies }),
        tasks: tasks.map(task => ({
          id: task.id, title: task.title, state: task.state, updatedAt: task.updatedAt,
          workSessionId: task.workSessionId, summary: task.summary, reason: task.reason,
          resumable: task.state === "paused" || (task.state === "needs_confirmation" && (!!task.resumeState || task.lastError === "failed" || task.lastError === "interrupted")),
          canScheduleManage: task.state === "scheduled" ||
            (task.state === "paused" && task.pausedState === "scheduled") ||
            (task.state === "needs_confirmation" && ((task.resumeState === "pending" && !task.receipt) || Boolean(task.recurrence))),
          ...(task.startAt !== undefined ? { startAt: task.startAt } : {}),
          ...(task.recurrence ? { recurrence: task.recurrence } : {}),
          ...(task.modelKey ? { modelKey: task.modelKey } : {}),
          ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
          ...(task.permissionCeiling ? { permissionCeiling: task.permissionCeiling } : {}),
          ...(task.initialSessionId !== undefined ? { initialSessionId: task.initialSessionId } : {}),
          ...(task.candidates?.length ? { candidates: projectCandidates(task.candidates) } : {}),
        })),
        pending: pending.filter(row => !row.cancelled).map(({ id, title, error }) => ({ id, title, ...(error ? { error } : {}) })),
        proposals: proposals.map(({ requestId, title, objective, acceptance, projectPath, reportAt, startAt, modelKey, thinkingLevel, sessionId, candidates }) => ({
          requestId, title, objective, acceptance, projectPath, reportAt, sessionId,
          ...(startAt !== undefined ? { startAt } : {}),
          ...(modelKey !== undefined ? { modelKey } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(candidates?.length ? { candidates: projectCandidates(candidates) } : {}),
        })),
        reports: reports.map(({ taskId, title, state, summary, reason, observedAt }) =>
          ({ taskId, title, state, summary, reason, observedAt })),
        reminders: reminders.map(({ id, text, state, revision, dueAt, recurrence, reportTarget, deliveryStartedAt, deliveredAt, seriesId, messageId }) => ({
          id, text, state, revision, dueAt,
          ...(seriesId ? { seriesId } : {}),
          ...(messageId ? { messageId } : {}),
          ...(recurrence ? { recurrence } : {}),
          ...(reportTarget ? { reportTarget: true } : {}),
          ...(deliveryStartedAt !== undefined ? { payloadLocked: true } : {}),
          ...(deliveredAt !== undefined ? { deliveredAt } : {}),
        })),
      };
    },
    async profile(offset, versionId) {
      const { host, primarySessionId } = await profileHost();
      const page = await host.call<{ memories: Entry[]; total: number }>("memory.manage", {
        action: "list", scope: "global", status: "active", includeDeleted: false, offset,
      });
      let profile: RemoteProfileDocumentState | undefined;
      if (offset === 0 || versionId) {
        try {
          const history = await host.call<{ versions?: RemoteProfileVersion[]; currentVersionId?: string | null }>("memory.manage", {
            action: "profileHistory", profileSessionId: primarySessionId, limit: 100,
          });
          if (Array.isArray(history?.versions) && history.currentVersionId !== undefined) {
            const targetVersionId = versionId ?? history.currentVersionId ?? undefined;
            const docRes = await host.call<{ document?: RemoteProfileDocument | null }>("memory.manage", {
              action: "profileDocument", profileSessionId: primarySessionId, ...(targetVersionId ? { versionId: targetVersionId } : {}),
            });
            if (getHost() !== host) throw Error("Host changed");
            profile = {
              versions: history.versions.map(({ id, major, minor, createdAt, source, day }) => ({ id, major, minor, createdAt, source, ...(day ? { day } : {}) })),
              currentVersionId: history.currentVersionId,
              document: docRes?.document ? {
                id: docRes.document.id,
                major: docRes.document.major,
                minor: docRes.document.minor,
                createdAt: docRes.document.createdAt,
                source: docRes.document.source,
                ...(docRes.document.day ? { day: docRes.document.day } : {}),
                sections: docRes.document.sections.map(({ section, content }) => ({ section, content })),
              } : null,
            };
          }
        } catch {
          // Older hosts or mocked tests without profileDocument still return global memories.
        }
      }
      return {
        total: page.total,
        memories: page.memories.filter(active).map(({ id, revision, title, content }) =>
          ({ id, revision, title, content })),
        ...(profile ? { profile } : {}),
      };
    },
    async command(input) {
      switch (input.action) {
        case "open": return { sessionId: (await controller.open()).sessionId };
        case "saveProfileDocument": {
          const { host, primarySessionId } = await profileHost();
          const totalChars = input.sections.reduce((sum, item) => sum + Array.from(item.content).length, 0);
          if (totalChars > 80_000) throw Error("Profile document exceeds size limit");
          await host.call("memory.manage", {
            action: "profileSave",
            profileSessionId: primarySessionId,
            expectedVersionId: input.expectedVersionId,
            sections: input.sections,
          });
          hooks?.onAssistantChanged?.();
          break;
        }
        case "edit":
        case "archive": {
          const { host } = await profileHost();
          const { memory } = await host.call<{ memory?: Entry }>("memory.manage", { action: "get", id: input.id });
          if (!memory || !active(memory) || memory.revision !== input.revision || getHost() !== host)
            throw Error("Profile entry changed");
          await host.call("memory.manage", { action: "update", id: input.id, revision: input.revision,
            ...(input.action === "archive" ? { status: "reference" } : { title: input.title, content: input.content }) });
          hooks?.onAssistantChanged?.();
          break;
        }
        case "forgetMemory":
        case "restoreMemory": {
          const { host, primarySessionId } = await profileHost();
          await host.call(input.action === "forgetMemory" ? "memory.forget" : "memory.restore", {
            sessionId: primarySessionId,
            scope: input.scope,
            id: input.id,
            ...(input.date ? { date: input.date } : {}),
          });
          hooks?.onAssistantChanged?.();
          break;
        }
        case "savePersona": {
          const host = getHost();
          if (!host) throw Error("Assistant unavailable");
          await host.call("settings.set", {
            assistantPersona: input.assistantPersona,
            assistantTimeAwareness: input.assistantTimeAwareness,
            assistantName: input.assistantName.trim(),
          });
          hooks?.onAssistantChanged?.();
          break;
        }
        case "saveConfig": {
          const { host, primarySessionId } = await profileHost();
          if (hooks?.isSessionBusy?.(primarySessionId)) throw Error("Assistant is busy");
          const detail = await host.call<{ session?: { id: string; mode?: string; permissionMode?: string } }>(
            "session.get", { id: primarySessionId, summaryOnly: true },
          );
          if (!detail.session || getHost() !== host) throw Error("Assistant unavailable");
          const permissionChanged = input.permissionMode !== undefined && input.permissionMode !== validPermissionMode(detail.session.permissionMode);
          if (permissionChanged && (input.permissionMode === "auto" || input.permissionMode === "inherit") && input.consentAuto !== true) {
            throw Error("Explicit consent required");
          }
          await host.call("session.configure", {
            id: primarySessionId,
            mode: detail.session.mode ?? "agent",
            ...(input.providerId && input.modelId ? { providerId: input.providerId, modelId: input.modelId } : {}),
            ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
            ...(permissionChanged && input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          });
          hooks?.onSessionConfigured?.(primarySessionId);
          break;
        }
        case "setReminderSeriesPolicy":
        case "setReminderFollowUp":
        case "setReminderCheckIn":
          await controller.reminderFromUi(input);
          break;
        case "createReminder":
          await controller.reminderFromUi({
            action: "create", requestId: input.requestId, text: input.text, dueAt: input.dueAt,
            ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
          });
          break;
        case "updateReminder":
          await controller.reminderFromUi({
            action: "update", id: input.id, revision: input.revision, dueAt: input.dueAt,
            ...(input.text !== undefined ? { text: input.text } : {}),
            ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
          });
          break;
        case "cancelReminder":
          await controller.reminderFromUi({ action: "cancel", id: input.id, revision: input.revision });
          break;
        case "confirm": {
          const proposal = (await controller.snapshot()).proposals.find(p => p.requestId === input.id);
          if (!proposal) throw Error("Proposal unavailable");
          const { requestId, sourceSessionId, projectPath, sessionId, title, objective, acceptance, reportAt, startAt, recurrence, modelKey, thinkingLevel, directMessage } = proposal;
          await controller.create({
            requestId, sourceSessionId, projectPath, title, objective, acceptance, reportAt, recurrence, directMessage,
            sessionId: input.sessionId !== undefined ? input.sessionId : sessionId,
            startAt: input.startAt !== undefined ? input.startAt : startAt,
            modelKey: input.modelKey !== undefined ? input.modelKey : modelKey,
            thinkingLevel: input.thinkingLevel !== undefined ? input.thinkingLevel : thinkingLevel,
          });
          break;
        }
        case "reschedule":
          await controller.control({
            action: "reschedule",
            id: input.id,
            startAt: input.startAt,
            ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
          });
          break;
        case "run_now":
          await controller.control({ action: "run_now", id: input.id });
          break;
        case "resume":
          await controller.control({ action: "resume", id: input.id, ...(input.sessionId ? { sessionId: input.sessionId } : {}) });
          break;
        default:
          await controller.control({ action: input.action, id: input.id });
      }
      return {};
    },
  };
}
