import { createAssistantWakeSchedule, parseWakeCommand, validateWakeState, type WakeState, type WakeDependencies } from "./assistant-wake-schedule";
import { readAssistantIdleContext } from "./assistant-wake-context";
import { DailyProfile, type DailyExtraction } from "./daily-profile";
import { page, parseStatus, reminderRead, scheduleStatus } from "./assistant-reads";
import { boundedTaskKey, matchesTaskGrant, verifyTaskRuns } from "./assistant-task-runs";
import { prepareProgressReport, readOwnedReportReceipt } from "./assistant-progress-report";
import { reminderCheckIns as readCheckIns } from "./assistant-check-ins";
import { listSeriesPolicies, revokeBeforeEdit, setSeriesPolicy } from "./assistant-series-policies";
import { createReminderFollowUps } from "./assistant-reminder-follow-ups";
import { createAssistantNaturalFollowUps } from "./assistant-natural-follow-ups";
import { AssistantReminders, normalizeRecurrence, parseReminderCommand } from "./assistant-reminders";
import { readReminderOwnerTime, verifyReminderIntent } from "./assistant-reminder-intent";
import { catalogs, resolveLocale } from "@asterdesk/i18n";
import { THINKING_LEVELS, type AssistantCreateInput as Input, type AssistantControlInput, type AssistantReminderRecurrence, type ThinkingLevel, type UiMessage, type SessionCollaborationSummary } from "@asterdesk/shared";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { AssistantTasks, FileTaskStore, type AssistantTask, type TaskReport, type TaskReceipt, type Candidate } from "./assistant-tasks";
import { readGitProjectWorktrees } from "../git-project";
import { DESKTOP_ASSISTANT, type AssistantTaskGrant } from "./session-collaboration";

type RestartReceipt = { sessionId: string; retiredSessionIds: string[] };
type RestartIntent = { version: 1; requestId: string; confirmed: true; backupHash: string; receipt?: RestartReceipt; completed?: true; rejected?: true };
const restartId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validReceipt = (value: RestartReceipt | undefined): value is RestartReceipt => !!value && typeof value.sessionId === "string" && !!value.sessionId && Array.isArray(value.retiredSessionIds) && value.retiredSessionIds.every(id => typeof id === "string" && !!id && id !== value.sessionId);
type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Registration = { input: Input; expiresAt: number; grant?: AssistantTaskGrant; grantDeliveries?: number; grantRenewalSeq?: number; lastDispatchedKey?: string; activated?: boolean; cancelled?: boolean; revoked?: boolean; error?: string; retryAt?: number };
type Proposal = { input: Input; createdAt: number; candidates?: Candidate[]; cancelled?: boolean };
type State = { version: 1 | 2; wake?: WakeState; restartRequestId?: string; primarySessionId?: string; sessions: { projectPath?: string; sessionId: string }[]; registrations: Registration[]; proposals?: Proposal[]; reports: (TaskReport & { key: string })[] };
const CONTROLLER_VERSION: State["version"] = 2;
export type AssistantControllerDependencies = WakeDependencies & {
  extractDaily?: DailyExtraction;
  getLocale?: () => string;
  reminderDelivered?: (sessionId: string, message: UiMessage, recovered?: boolean) => void;
  naturalFollowUpDelivered?: (sessionId: string, message: UiMessage) => void;
  /** Main-owned active AssistantReminder tool turn, never supplied by model args. */
  getReminderTurn?: (sessionId: string, toolCallId: string) => string | undefined;
  isSessionBusy?: (sessionId: string) => boolean;
  readReportStatus?: (sessionId: string, messageId?: string) => Promise<SessionCollaborationSummary>;
  dataDir: string; host: () => Host | null; available: () => boolean; now?: () => number;
  collaboration: {
    resolveDesktopTaskModel?(source: string, requestedModel?: string, requestedThinking?: unknown): Promise<{ modelKey?: string; thinkingLevel?: ThinkingLevel }>;
    createDesktopTaskGrant(source: string, data: { taskId: string; expiresAt: number; projectPath?: string; allowProjectless?: boolean; modelKey?: string; thinkingLevel?: ThinkingLevel }): Promise<AssistantTaskGrant>;
    dispatchTaskGrant(grant: string, data: { content: string; idempotencyKey: string; sessionId?: string; title?: string; notifyOnCompletion?: boolean; allowBusy?: boolean }): Promise<TaskReceipt>;
    cancelDesktopTask(grant: string, receipt?: TaskReceipt,
      delivery?: { taskId: string; sourceSessionId: string; idempotencyKey: string }): Promise<void | "pending">;
    settle(sessionId: string, turnId: string): Promise<void>;
    drain(): Promise<void>;
  };
  changed(): void; log(error: unknown): void;
};
const MAX_SCHEDULE_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECURRING_SCHEDULE_HORIZON_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_TASKS = 12;
const GRANT_RENEW_BUFFER_MS = 60_000;
const GRANT_MAX_DELIVERIES = 8;
const PERMISSION_RANK: Record<string, number> = { ask: 0, "accept-edits": 1, auto: 2 };
const ISO_OFFSET_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
function formatLocalIso(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
function parseScheduledStartAt(value: unknown, currentMs: number, recurring = false): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  let ms: number;
  if (typeof value === "number") {
    ms = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    const parts = ISO_OFFSET_RE.exec(trimmed);
    if (!parts) throw Error("定时派工时间需包含明确时区偏移（ISO 8601）或 Unix 毫秒时间戳");
    const [, year, month, day, hour, minute, second = "0"] = parts;
    if (+month < 1 || +month > 12 || +day < 1 || +day > new Date(Date.UTC(+year, +month, 0)).getUTCDate() || +hour > 23 || +minute > 59 || +second > 59) {
      throw Error("无效的定时派工日历日期或时间");
    }
    ms = Date.parse(trimmed);
  } else {
    throw Error("无效的定时派工时间");
  }
  const maxHorizon = recurring ? MAX_RECURRING_SCHEDULE_HORIZON_MS : MAX_SCHEDULE_HORIZON_MS;
  if (!Number.isFinite(ms) || ms <= currentMs || ms > currentMs + maxHorizon) {
    throw Error(recurring ? "定时派工时间须在未来 31 天内" : "定时派工时间须在未来 7 天内");
  }
  return Math.trunc(ms);
}
function parseOptionalRecurrence(value: unknown): AssistantReminderRecurrence | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized = normalizeRecurrence(value);
  if (!normalized) {
    throw Error("周期规则无效，支持 daily/weekly/monthly 或 { frequency, interval, weekdays, monthDays }");
  }
  return normalized;
}
function parseOptionalThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
    throw Error(`思考强度无效，允许值：${THINKING_LEVELS.join(", ")}`);
  }
  return value as ThinkingLevel;
}
const sameInput = (a: Input, b: Input, selection = true) =>
  (["requestId", "sourceSessionId", "projectPath", "title", "objective", "acceptance", "reportAt"] as const).every(key => a[key] === b[key]) &&
  (a.directMessage ?? false) === (b.directMessage ?? false) &&
  (!selection || (
    (a.sessionId ?? null) === (b.sessionId ?? null) &&
    (a.startAt ?? null) === (b.startAt ?? null) &&
    JSON.stringify(a.recurrence ?? null) === JSON.stringify(b.recurrence ?? null) &&
    (a.modelKey ?? null) === (b.modelKey ?? null) &&
    (a.thinkingLevel ?? null) === (b.thinkingLevel ?? null)
  ));
const terminal = (task: AssistantTask) => task.state === "completed" || task.state === "cancelled";
const clean = (value: unknown, max: number) => { if (typeof value !== "string" || !value.trim() || value.length > max) throw Error("输入为空或超出长度限制"); return value.trim(); };
const canonical = async (path: string) => { const value = (await realpath(path)).replace(/^\\\\\?\\/, "").replace(/\\/g, "/"); return process.platform === "win32" ? value.toLowerCase() : value; };

/** Single main-process owner. No renderer/model payload can select ledger paths or grant identities. */
export function createAssistantController(deps: AssistantControllerDependencies) {
  const daily = deps.extractDaily && new DailyProfile(deps.extractDaily, deps.log, deps.changed);
  const now = deps.now ?? Date.now;
  const path = join(deps.dataDir, "assistant", "controller.json");
  let state: State = { version: 1, sessions: [], registrations: [], reports: [] }, loaded = false, loadHealthy = false, restartDepth = 0;
  let tail: Promise<unknown> = Promise.resolve(), timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  let reminderEpoch = 0;
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const result = tail.then(fn); tail = result.catch(() => undefined); return result; };
  // Identity routing must not wait for the task scheduler's full snapshot.
  const openedAssistant = (entry: State["sessions"][number]) => ({
    ...entry, assistantSessionIds: state.sessions.map(session => session.sessionId),
  });
  async function loadState() {
    if (loaded) return;
    try {
      const value = JSON.parse(await readFile(path, "utf8")) as State;
      if (!Array.isArray(value?.sessions) || !Array.isArray(value.registrations) || !Array.isArray(value.reports) || (value.proposals !== undefined && !Array.isArray(value.proposals)) || value.registrations.some(r => !r.input?.requestId || !r.input?.sourceSessionId || !Number.isFinite(r.expiresAt)) ||
          (value.version !== 1 && value.version !== CONTROLLER_VERSION) || value.sessions.some(s => !s.sessionId || (s.projectPath !== undefined && (typeof s.projectPath !== "string" || !s.projectPath.trim())))) throw Error("助手任务登记文件损坏，已停止调度；不会自动清空");
      validateWakeState(value.wake);
      // Retired review choice may still exist on rows written by older builds.
      for (const row of [...value.registrations, ...(value.proposals ?? [])]) delete (row.input as Record<string, unknown>).independentReview;
      state = value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    loaded = true;
  }
  const restartPath = join(deps.dataDir, "assistant", "restart.json");
  const backupPath = (id: string) => join(deps.dataDir, "assistant", "restart-backups", id + ".json");
  const receiptPath = (id: string) => join(deps.dataDir, "assistant", "restart-receipts", id + ".json");
  async function readOptional(file: string): Promise<any> {
    try { return JSON.parse(await readFile(file, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  async function writeDurable(file: string, value: unknown) {
    await mkdir(dirname(file), { recursive: true }); const temp = file + "." + randomUUID() + ".tmp";
    try { const handle = await open(temp, "wx", 0o600); try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); } await rename(temp, file); }
    finally { await unlink(temp).catch(() => undefined); }
  }
  async function readIntent(): Promise<RestartIntent | undefined> {
    const intent = await readOptional(restartPath);
    if (intent === undefined) return;
    if (intent.version !== 1 || intent.confirmed !== true || !restartId(intent.requestId) || !/^[a-f0-9]{64}$/.test(intent.backupHash) ||
        (intent.receipt !== undefined && !validReceipt(intent.receipt)) || (intent.completed !== undefined && intent.completed !== true) || (intent.completed && !intent.receipt) ||
        (intent.rejected !== undefined && intent.rejected !== true) || (intent.rejected && (intent.receipt !== undefined || intent.completed !== undefined))) {
      throw Error("助手重启记录无效，已停止调度；不会清空数据");
    }
    return intent;
  }
  function freshState(intent: RestartIntent): State {
    return { version: CONTROLLER_VERSION, restartRequestId: intent.requestId, primarySessionId: intent.receipt!.sessionId, sessions: [{ sessionId: intent.receipt!.sessionId }], registrations: [], proposals: [], reports: [] };
  }
  async function finishRestart(intent: RestartIntent) {
    return core.exclusiveRestart(async (ledger, clear) => {
      const backup = await readOptional(backupPath(intent.requestId));
      if (!backup || digest(backup) !== intent.backupHash || backup.requestId !== intent.requestId) throw Error("助手重启备份无效，已停止调度");
      const beforeState = digest(state) === digest(backup.controller);
      const afterState = !!intent.receipt && digest(state) === digest(freshState(intent));
      const beforeTasks = digest(ledger) === digest(backup.ledger);
      const afterTasks = !!intent.receipt && ledger.tasks.length === 0;
      if ((!beforeState && !afterState) || (!beforeTasks && !afterTasks)) throw Error("助手重启记录已过期或数据已变化，拒绝清空新数据");
      if (!intent.receipt) {
        let receipt: RestartReceipt;
        try { receipt = await host().call<RestartReceipt>("session.assistant.restart", { requestId: intent.requestId, confirmed: true }); }
        catch (error) {
          // Host precommit refusals are not permission to restart later when idle.
          // Numeric RPC codes and message text are ambiguous; INTERNAL/transport
          // failures may be after commit and must retain idempotent recovery.
          const rpcError = error as { data?: { errorCode?: unknown }; errorCode?: unknown } | null;
          const code = rpcError?.data?.errorCode ?? rpcError?.errorCode;
          if (code === "AGENT_BUSY" || code === "INVALID_PARAMS") await writeDurable(restartPath, { ...intent, rejected: true });
          throw error;
        }
        if (!validReceipt(receipt) || !state.sessions.every(s => receipt.retiredSessionIds.includes(s.sessionId))) throw Error("助手重启回执不匹配；请重试同一次重启");
        intent = { ...intent, receipt }; await writeDurable(restartPath, intent);
      }
      await clear();
      await save(freshState(intent));
      await writeDurable(receiptPath(intent.requestId), intent.receipt);
      await writeDurable(restartPath, { ...intent, completed: true });
      deps.changed(); return intent.receipt!;
    });
  }
  let recoveryRequired = true;
  async function load() {
    await loadState();
    const intent = await readIntent();
    if (intent && !intent.completed && !intent.rejected) {
      loadHealthy = false;
      await finishRestart(intent);
    } else if (intent?.completed && (state.restartRequestId !== intent.requestId || state.primarySessionId !== intent.receipt?.sessionId)) {
      loadHealthy = false;
      throw Error("助手重启记录与当前身份不符，已停止调度");
    }
    if (recoveryRequired) {
      // The task file may have committed before the registration's final write.
      // Recover by the original ID without asking the Host for another grant.
      const candidates = state.registrations.filter(r => r.grant && (!r.activated || r.cancelled));
      const byId = new Map(candidates.length ? (await tasks()).map(task => [task.id, task]) : []);
      for (const r of candidates) {
        const task = byId.get(r.input.requestId);
        if (!task || task.sourceSessionId !== r.input.sourceSessionId) continue;
        if (!r.activated) await registerTask(r);
        if (r.cancelled && !terminal(task) && task.state !== "cancelling") {
          const note = catalogs[resolveLocale(deps.getLocale?.())].assistantPanel.taskState.cancelling;
          await core.confirm(task.sourceSessionId, task.id, { action: "cancel", note });
        }
      }
      recoveryRequired = false;
    }
    loadHealthy = true;
  }
  async function save(next: State) {
    next.version = CONTROLLER_VERSION;
    await mkdir(dirname(path), { recursive: true }); const temp = `${path}.${randomUUID()}.tmp`;
    try { const handle = await open(temp, "wx", 0o600); try { await handle.writeFile(JSON.stringify(next)); await handle.sync(); } finally { await handle.close(); } await rename(temp, path); state = next; }
    finally { await unlink(temp).catch(() => undefined); }
  }
  async function updateRegistration(id: string, patch: Partial<Registration>) {
    const next = structuredClone(state); const row = next.registrations.find(r => r.input.requestId === id); if (!row) throw Error("任务登记不存在"); Object.assign(row, patch); await save(next);
  }
  const host = () => { const value = deps.host(); if (!value || !deps.available()) throw Error("电脑后台暂不可用，任务已保留"); return value; };
  const registration = (id: string) => { const r = state.registrations.find(r => r.input.requestId === id); if (!r?.grant) throw Error("任务尚未获得持久授权"); return r; };
  async function sessionCandidates(projectPath: string | undefined, sourceSessionId: string, exclude?: string, only?: string, allowBusy = false): Promise<Candidate[]> {
    const { sessions } = await host().call<{ sessions: { id: string; projectPath?: string; title?: string; archivedAt?: string; updatedAt?: string }[] }>("session.list");
    const result: Candidate[] = [];
    const project = projectPath ? await canonical(projectPath) : undefined;
    const reusableStatuses = allowBusy
      ? ["idle", "completed", "failed", "cancelled", "running", "queued"]
      : ["idle", "completed", "failed", "cancelled"];
    for (const session of sessions) {
      if (session.archivedAt || session.id === sourceSessionId || session.id === exclude || (only && session.id !== only) || state.sessions.some(s => s.sessionId === session.id)) continue;
      if (project) {
        if (!session.projectPath) continue;
        try { if (await canonical(session.projectPath) !== project) continue; } catch { continue; }
      } else if (session.projectPath && session.projectPath.trim()) {
        continue;
      }
      let reusable = false;
      try { const live = await host().call<{status:string}>("session.collaboration.status", {sessionId:session.id}); reusable = reusableStatuses.includes(live.status); } catch { /* Unknown state is not permission to reuse. */ }
      result.push({sessionId:session.id,projectPath:projectPath ?? "",summary:`${session.title || "未命名会话"} · ${session.updatedAt || ""}`.slice(0,2000),reusable});
      if (result.length === 20) break;
    }
    return result;
  }
  async function validateSelection(input: Input) {
    if (!input.sessionId) return;
    const path = input.projectPath ?? state.sessions.find(s => s.sessionId === input.sourceSessionId)?.projectPath;
    // Future scheduled sends may target a session that is currently running or queued.
    const allowBusy = input.startAt !== undefined;
    if ((!path && input.startAt === undefined) || !(await sessionCandidates(path,input.sourceSessionId,undefined,input.sessionId,allowBusy)).some(c => c.reusable)) throw Error("所选会话已不可复用（忙碌、归档、目录不符或状态未知）；请在确认卡改选，未派工");
  }
  const reminderHost = () => { const value = deps.host(); if (!value) throw Error("Local Host unavailable"); return value; };
  // The controller serializes ticks and UI mutations. Only panel invalidations
  // share a batch. Every requested delivery still has its own durable identity.
  let batch: { changed: boolean; drain?: Promise<void> } | undefined;
  function panelChanged() {
    if (batch) batch.changed = true;
    else deps.changed();
  }
  async function assertReminderOwner(sessionId: string) {
    if (!sessionId || sessionId !== state.primarySessionId) throw Error("Only the current personal assistant can manage reminders");
    const client = reminderHost();
    const identity = await client.call<{ isAssistant: boolean }>("session.assistant.is", { sessionId });
    if (identity?.isAssistant !== true) throw Error("Reminder owner is no longer an assistant");
    const result = await client.call<{ session?: { id: string } }>("session.get", { id: sessionId, summaryOnly: true });
    if (result?.session?.id !== sessionId) throw Error("Reminder owner session no longer exists");
  }
  const reminders: AssistantReminders = new AssistantReminders({
    path: join(deps.dataDir, "assistant", "reminders.json"), now, log: deps.log,
    changed: () => { followUps.invalidate(); panelChanged(); },
    beforeSeriesEdit: (seriesId, assertCurrent) => revokeBeforeEdit(feedbackPorts(), seriesId, assertCurrent),
    isActiveOwner: sessionId => Boolean(sessionId && sessionId === state.primarySessionId),
    prepareReport: async row => {
      await assertReminderOwner(row.sourceSessionId);
      if (!row.reportTarget) throw Error("Report target required");
      return prepareProgressReport(reminderHost(), row.sourceSessionId, row.reportTarget, row.text, now(), deps.readReportStatus);
    },
    deliver: async (row, meta) => {
      await assertReminderOwner(row.sourceSessionId);
      const recurringNote = row.recurrence
        ? (meta?.nextScheduled === false ? "（当前待提醒数量已达上限，暂未自动安排下一次，清理后将自动续排）" : "（周期提醒已自动安排下一次）")
        : "";
      const message: UiMessage = { id: row.messageId, role: "assistant", status: "complete",
        createdAt: new Date(row.deliveryStartedAt ?? row.dueAt).toISOString(),
        content: `${row.reportTarget ? row.reportContent : `提醒：${row.text}`}\n\n原定时间：${new Date(row.dueAt).toLocaleString()}${(row.deliveryStartedAt ?? row.dueAt) - row.dueAt >= 60_000 ? "（应用恢复后补发）" : ""}${recurringNote}` };
      // The Host deduplicates this stable message ID across crashes/lost replies.
      await reminderHost().call("session.appendMessage", { sessionId: row.sourceSessionId, message });
      try { deps.reminderDelivered?.(row.sourceSessionId, message); } catch (error) { deps.log(error); }
    },
  });
  const feedbackPorts = () => ({
    sessionId: state.primarySessionId ?? "", verify: assertReminderOwner, host: reminderHost,
    list: (id: string) => reminders.list(id), changed: panelChanged, now,
  });
  const naturalFollowUps = createAssistantNaturalFollowUps({
    sessionId: () => state.primarySessionId, host: deps.host, now, getLocale: deps.getLocale,
    running: () => !stopped && !restartDepth, canTick: deps.available,
    isBusy: id => deps.isSessionBusy?.(id) ?? true,
    reminders: () => reminders.list(state.primarySessionId ?? ""),
    delivered: (id, message) => deps.naturalFollowUpDelivered?.(id, message), log: deps.log,
  });
  const followUps = createReminderFollowUps(feedbackPorts, () => !stopped && !restartDepth,
    (id, message, recovered) => deps.reminderDelivered?.(id, message, recovered), deps.log);
  const reminderCommand = async (sessionId: string, key: string, raw: unknown, ui = false, epoch = reminderEpoch, source = deps.host(), turnId?: string) => {
    const toolCallId = key;
    const assertCurrent = () => {
      if (stopped || restartDepth || epoch !== reminderEpoch || !source || deps.host() !== source || sessionId !== state.primarySessionId || (turnId !== undefined && deps.getReminderTurn?.(sessionId, toolCallId) !== turnId)) throw Error("Stale owner reminder request; retry from the current assistant conversation");
    };
    await load();
    await assertReminderOwner(sessionId);
    const clock = () => ({ now: formatLocalIso(now()), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const lookup = !ui && reminderRead(raw);
    if (lookup) {
      if (lookup.action === "clock") {
        const ownerRequestReceivedAt = source && turnId ? await readReminderOwnerTime({ host: source, sessionId, turnId, now: now(), assertCurrent }) : undefined;
        return { ...clock(), ...(ownerRequestReceivedAt && { ownerRequestReceivedAt }) };
      }
      const rows = await reminders.list(sessionId);
      if (lookup.action === "count") return { count: rows.length };
      if (lookup.action === "get") {
        const row = rows.find(r => r.id === lookup.id);
        return { reminder: row ? scheduleStatus(row, true) : null };
      }
      const { items, ...pagination } = page(lookup, rows.reverse());
      return { ...clock(), reminders: items.map(row => scheduleStatus(row)), ...pagination };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid reminder command");
    const { ownerRequest, ...command } = raw as Record<string, unknown>;
    if (ui && ownerRequest !== undefined) throw Error("Owner request evidence is model-only");
    const input = parseReminderCommand(command);
    const guard = !ui && (input.action === "create" || input.action === "update") ? assertCurrent : undefined;
    if (!ui && (input.action === "create" || input.action === "update")) {
      const rows = await reminders.list(sessionId);
      assertCurrent();
      const intent = await verifyReminderIntent({ host: source!, sessionId, turnId, ownerRequest, input, rows, now: now(), assertCurrent });
      // Recheck identity after all provenance reads, then the Host history fence
      // immediately before handing the mutation to the existing reminder ledger.
      await assertReminderOwner(sessionId); assertCurrent();
      await intent.recheck(); assertCurrent();
      key = intent.key;
    }
    if (input.action === "create" && input.reportTarget) await readOwnedReportReceipt(reminderHost(), sessionId, input.reportTarget);
    let reminder;
    if (input.action === "create") reminder = await reminders.create(sessionId, key, { text: input.text!, dueAt: input.dueAt!, ...(input.reportTarget ? { reportTarget: input.reportTarget } : {}), ...(input.recurrence ? { recurrence: input.recurrence } : {}) }, guard);
    if (input.action === "update" || input.action === "cancel") reminder = await reminders.change(sessionId, input.id!, input.revision!, { ...input, action: input.action }, guard);
    // Listing schedules must not feed every saved worker report back into model context.
    const registration = (row: Awaited<ReturnType<typeof reminders.list>>[number]) => {
      const { reportContent: _content, ...metadata } = row;
      return metadata;
    };
    const result = { ...(input.action === "cancel" && reminder?.state === "cancelled"
        ? { userMessage: reminder.reportTarget ? "已取消，不会再汇报。工作任务不受影响。" : "已取消，不会再提醒。" } : {}),
      ...clock(), ...(reminder && { scheduledFor: formatLocalIso(reminder.dueAt) }) };
    if (!ui) return { ...result, reminder: reminder && scheduleStatus(reminder, true) };
    return { ...result, reminder: reminder && registration(reminder), reminders: (await reminders.list(sessionId)).map(registration) };
  };
  const core = new AssistantTasks(new FileTaskStore(join(deps.dataDir, "assistant", "tasks.json")), {
    now, getLocale: deps.getLocale, tickChanged: panelChanged,
    candidates: task => sessionCandidates(
      task.projectPath,
      task.sourceSessionId,
      undefined,
      task.initialSessionId ?? (task.recurrence ? task.workSessionId : undefined),
      task.directMessage === true && Boolean(task.initialSessionId),
    ),
    dispatch: async (task, key) => {
      let r = registration(task.id); if (!r.activated || r.cancelled) throw Error("Task registration is inactive");
      // Recurring scheduled tasks outlive a single 7-day / 8-delivery Host grant.
      // Never rotate the grant when replaying an already-dispatched key (crash
      // between dispatchTaskGrant and tasks.json receipt write), so Host's
      // (grant_id, delivery_key) idempotency key prevents duplicate execution.
      const replayingSameKey = r.lastDispatchedKey === key;
      if (task.recurrence && r.grant && !replayingSameKey && (r.grant.expiresAt <= now() + GRANT_RENEW_BUFFER_MS || (r.grantDeliveries ?? 0) >= GRANT_MAX_DELIVERIES)) {
        const previousGrant = r.grant;
        const originalCeiling = task.permissionCeiling ?? previousGrant.permissionCeiling;
        const occ = task.occurrence ?? 0;
        const prevSeq = r.grantRenewalSeq ?? 0;
        const nextSeq = prevSeq + 1;
        // Preserve `${task.id}:occ:${occ}` on the first renewal for an occurrence;
        // append `:r:${seq}` on retries so a revoked/stale grant row never causes
        // a permanent IDEMPOTENCY_CONFLICT.
        const suffix = previousGrant.taskId === `${task.id}:occ:${occ}` || prevSeq > 0
          ? `:occ:${occ}:r:${nextSeq}`
          : `:occ:${occ}`;
        await updateRegistration(task.id, { grantRenewalSeq: nextSeq });
        const grantTaskId = boundedTaskKey(task.id, suffix);
        const renewed = await deps.collaboration.createDesktopTaskGrant(task.sourceSessionId, {
          taskId: grantTaskId,
          expiresAt: now() + MAX_SCHEDULE_HORIZON_MS,
          ...(r.input.projectPath ? { projectPath: r.input.projectPath } : r.input.startAt !== undefined ? { allowProjectless: true } : {}),
          ...(r.input.modelKey ? { modelKey: r.input.modelKey } : {}),
          ...(r.input.thinkingLevel ? { thinkingLevel: r.input.thinkingLevel } : {}),
        });
        const originalRank = PERMISSION_RANK[originalCeiling ?? "ask"] ?? 0;
        const renewedRank = PERMISSION_RANK[renewed.permissionCeiling ?? ""] ?? 99;
        if (renewedRank > originalRank) {
          await deps.collaboration.cancelDesktopTask(renewed.id).catch(deps.log);
          throw Error("PERMISSION_DENIED: target permission mode exceeds original task ceiling");
        }
        await updateRegistration(task.id, { grant: renewed, grantDeliveries: 0, lastDispatchedKey: undefined });
        if (previousGrant.id !== renewed.id) {
          await deps.collaboration.cancelDesktopTask(previousGrant.id).catch(deps.log);
        }
        r = registration(task.id);
      }
      const content = task.directMessage === true && task.selectedSessionId
        ? task.objective
        : `任务：${task.title}\n目标：${task.objective}\n验收标准：${task.acceptance}\n只完成本次任务，返回证据、未完成事项和需要用户确认的问题。遵循项目自身的验收流程，不要代替助手另行派工或追加评审。`;
      if (r.lastDispatchedKey !== key) {
        await updateRegistration(task.id, { lastDispatchedKey: key }).catch(deps.log);
      }
      return deps.collaboration.dispatchTaskGrant(r.grant!.id, {
        content,
        idempotencyKey: key,
        sessionId: task.selectedSessionId,
        title: `执行 · ${task.title}`.slice(0, 80),
        ...(task.startAt !== undefined ? { notifyOnCompletion: true } : {}),
        ...(task.directMessage === true && task.selectedSessionId ? { allowBusy: true } : {}),
      }).then(async receipt => {
        if (task.recurrence) {
          await updateRegistration(task.id, { grantDeliveries: (r.grantDeliveries ?? 0) + 1 }).catch(deps.log);
        }
        return receipt;
      });
    },
    verifyRuns: async (task, runs) => {
      const client = deps.host();
      const entry = state.registrations.find(row => row.input.requestId === task.id);
      if (!client || !deps.available() || !entry?.activated || entry.cancelled || !entry.grant ||
          entry.grant.sourceSessionId !== task.sourceSessionId || state.primarySessionId !== task.sourceSessionId) return [];
      return verifyTaskRuns(client, task, runs, entry.grant.id,
        () => deps.host() === client && deps.available() && state.primarySessionId === task.sourceSessionId, deps.log);
    },
    outcome: async (task, receipt) => {
      if (!batch) throw Error("Task observation outside scheduler tick");
      await (batch.drain ??= deps.collaboration.drain());
      const message = await readOwnedReportReceipt(host(), task.sourceSessionId, receipt);
      const grant = registration(task.id).grant!;
      if (message.pluginId !== DESKTOP_ASSISTANT ||
          !matchesTaskGrant(grant, grant.id, task, task.occurrence ?? 0) ||
          (await host().call<{ owned: boolean }>("session.collaboration.taskGrant.ownsReceipt", {
            grantId: grant.id, messageId: message.id, idempotencyKey: task.dispatchKey,
          })).owned !== true) {
        throw Error("任务回执不匹配");
      }
      const status = message.status;
      if (status === "queued") return { status: "pending" };
      if (status === "running") {
        const live = message.turnId && deps.readReportStatus ? await deps.readReportStatus(receipt.sessionId, message.id) : undefined;
        const waiting = live?.status === "waiting_permission" && live.sessionId === receipt.sessionId &&
          live.result?.messageId === message.id && live.result.turnId === message.turnId && live.result.status === "running";
        return { status: waiting ? "waiting_user" : "running" };
      }
      if (status === "completed" && message.taskOutcome?.state === "paused") {
        const label = catalogs[resolveLocale(deps.getLocale?.())].sessionCollaboration.statusPaused;
        return { status: "waiting_user", summary: [label, message.taskOutcome.note].filter(Boolean).join(" · ") };
      }
      if (status === "completed") return { status, summary: message.result, grantId: grant.id };
      if (status === "cancelled") return { status, summary: message.error };
      // Unknown free-text errors are never treated as permission to replay side effects.
      return { status: "failed", summary: message.error || "执行中断，请查看工作会话", retryable: false };
    },
    report: async (report, key) => {
      if (state.reports.some(r => r.key === key)) return;
      const next = structuredClone(state);
      next.reports.push({ ...report, key });
      if (next.reports.length > 500) next.reports = next.reports.slice(-500);
      await save(next); panelChanged();
    },
    notifyChat: async ({ kind, task, idempotencyKey }) => {
      const client = deps.host();
      if (!client) throw Error("Host unavailable for scheduled chat notice");
      const createdAt = new Date(now()).toISOString();
      const appendWorkPill = async () => {
        if (!task.receipt) return;
        const action = (task.selectedSessionId || task.initialSessionId) ? "send" : "spawn";
        const pillMessage: UiMessage = {
          id: `${idempotencyKey}:pill`,
          role: "tool",
          status: "complete",
          toolStatus: "success",
          toolName: "plugin_pi_session_orchestrator_SessionTask",
          toolArgs: { action, title: task.title, scheduled: true },
          toolResult: JSON.stringify({
            accepted: true,
            action,
            sessionId: task.receipt.sessionId,
            messageId: task.receipt.messageId,
            scheduled: true,
          }),
          content: "",
          createdAt,
        };
        await client.call("session.appendMessage", { sessionId: task.sourceSessionId, message: pillMessage });
        try { deps.reminderDelivered?.(task.sourceSessionId, pillMessage); } catch (error) { deps.log(error); }
      };
      if (kind === "started" || kind === "completed") {
        // Scheduled starts emit only the live work pill (no canned template bubble);
        // scheduled completions emit the persistent completed pill while Host's
        // completion callback wakes the assistant model to summarize naturally in persona.
        await appendWorkPill();
        return;
      }
      let content = "";
      if (kind === "missed") {
        const scheduledStr = task.startAt ? new Date(task.startAt).toLocaleString() : "";
        content = `原定 ${scheduledStr} 的定时派工「${task.title}」错过了超过 30 分钟，未自动补跑。可在右上角「编排总览」中点击「立即派工」或改期。`;
      } else {
        content = `定时派工「${task.title}」需要你处理：${task.reason || "执行暂停或失败，请查看工作会话。"}`;
      }
      const message: UiMessage = {
        id: idempotencyKey,
        role: "assistant",
        status: "complete",
        createdAt,
        content,
      };
      await client.call("session.appendMessage", { sessionId: task.sourceSessionId, message });
      try { deps.reminderDelivered?.(task.sourceSessionId, message); } catch (error) { deps.log(error); }
    },
    cancel: cancelTask,
  });
  async function cancelTask(task: AssistantTask) {
    const r = registration(task.id);
    const grant = r.grant!;
    const status = await deps.collaboration.cancelDesktopTask(grant.id, task.receipt, {
      taskId: grant.taskId, sourceSessionId: task.sourceSessionId, idempotencyKey: task.dispatchKey,
    });
    if (!r.revoked || !r.cancelled) await updateRegistration(task.id, { cancelled: true, revoked: true });
    return status;
  }
  async function resolveProject(value: unknown) {
    const path = clean(value,4096);
    if (!isAbsolute(path)) throw Error("Task workspace must be an absolute path");
    const requested = await canonical(path);
    const host = deps.host(); if (!host) throw Error("电脑后台暂不可用");
    const result = await host.call<{projects:{path:string}[]}>("projects.list");
    for (const project of result.projects) { try { if (await canonical(project.path) === requested) return requested; } catch {} }
    // A linked worktree is an execution workspace, not a second project registration.
    for (const project of result.projects) {
      try {
        for (const worktree of await readGitProjectWorktrees(project.path)) {
          if (worktree.bare || worktree.prunable) continue;
          try { if (await canonical(worktree.path) === requested) return requested; } catch { /* Skip a stale worktree entry. */ }
        }
      } catch { /* Unavailable repositories cannot authorize a workspace. */ }
    }
    throw Error("未找到已登记项目或其有效 Git 工作树（请先在左侧栏「项目」中添加项目目录或 Git 工作树）；不要替换为主仓库目录，也切勿改用 SessionTask 立即派工");
  }
  async function tasks() { const all = []; for (const s of state.sessions) all.push(...await core.list(s.sessionId)); return all; }
  async function activate(r: Registration) {
    const id = r.input.requestId;
    if (r.input.projectPath) await resolveProject(r.input.projectPath);
    if (!r.grant) {
      const grant = await deps.collaboration.createDesktopTaskGrant(r.input.sourceSessionId, {
        taskId: id,
        expiresAt: r.expiresAt,
        ...(r.input.projectPath ? { projectPath: r.input.projectPath } : r.input.startAt !== undefined ? { allowProjectless: true } : {}),
        ...(r.input.modelKey ? { modelKey: r.input.modelKey } : {}),
        ...(r.input.thinkingLevel ? { thinkingLevel: r.input.thinkingLevel } : {}),
      });
      await updateRegistration(id, { grant, grantDeliveries: 0 });
      r = registration(id);
    }
    await registerTask(r);
  }
  async function registerTask(r: Registration) {
    const { requestId: id, sessionId, startAt, recurrence, modelKey, thinkingLevel, directMessage, ...input } = r.input;
    const grant = r.grant!;
    // Reused target sessions keep their own configured model and thinking level;
    // do not stamp the assistant's fallback dispatch model onto the task view.
    const reusingSession = typeof sessionId === "string" && sessionId.length > 0;
    const resolvedModelKey = reusingSession ? undefined : (modelKey ?? (grant.providerId && grant.modelId ? `${grant.providerId}/${grant.modelId}` : undefined));
    const resolvedThinking = reusingSession ? undefined : (thinkingLevel ?? grant.thinkingLevel);
    const ceiling = (grant.permissionCeiling === "ask" || grant.permissionCeiling === "accept-edits" || grant.permissionCeiling === "auto")
      ? grant.permissionCeiling : undefined;
    // An accepted registration may recover after its report deadline; report on the next tick.
    await core.create({
      ...input,
      initialSessionId: sessionId,
      projectPath: grant.projectPath || undefined,
      ...(typeof startAt === "number" ? { startAt } : {}),
      ...(recurrence ? { recurrence } : {}),
      ...(resolvedModelKey ? { modelKey: resolvedModelKey } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
      ...(ceiling ? { permissionCeiling: ceiling } : {}),
      ...(directMessage ? { directMessage: true } : {}),
    }, id);
    try { await updateRegistration(id, { activated: true, error: undefined, retryAt: undefined }); }
    catch (error) { recoveryRequired = true; throw error; }
  }
  const wake = createAssistantWakeSchedule({
    ...deps, now, tasks: core, listTasks: () => core.listWakeTasks(), sessionId: () => state.primarySessionId, state: () => state.wake,
    save: value => save({ ...structuredClone(state), wake: value }),
    active: () => !stopped && !restartDepth && deps.available() && !!deps.host(),
    busy: id => deps.isSessionBusy?.(id) ?? true, changed: panelChanged,
    readWakeContext: deps.readWakeContext ?? (sessionId => readAssistantIdleContext(host(), sessionId, now())),
    appendWakeMessage: deps.appendWakeMessage ?? (async ({ isCurrent, ...input }) => {
      if (!isCurrent()) return false;
      const result = await host().call<{ delivered: boolean; message?: UiMessage }>("session.appendWakeMessage", input);
      return result.delivered;
    }),
  });
  async function snapshot() {
    await load(); return { reminders: state.primarySessionId ? await reminders.list(state.primarySessionId) : [], primarySessionId: state.primarySessionId, tasks: (await tasks()).sort((a,b) => Number(terminal(a)) - Number(terminal(b)) || b.createdAt - a.createdAt).slice(0,100), sessions: state.sessions, proposals: (state.proposals ?? []).filter(p => !p.cancelled && !state.registrations.some(r => r.input.requestId === p.input.requestId)).map(p => ({...p.input, createdAt:p.createdAt, candidates:p.candidates})), pending: state.registrations.filter(r => !r.activated).map(r => ({ id: r.input.requestId, sourceSessionId: r.input.sourceSessionId, title: r.input.title, error: r.cancelled ? "登记已取消" : r.error || "正在登记授权", cancelled: r.cancelled })), reports: state.reports.slice(-100).reverse(), available: deps.available() };
  }
  const api = {
    /** Main-only trusted Host admission hook; never enqueue behind generation. */
    wakeInterrupted: () => wake.interrupted(),
    ownerInputAdmitted: (sessionId: string) => {
      reminderEpoch++;
      if (sessionId === state.primarySessionId) wake.invalidate();
    },
    wakeRequest: (input: unknown) => {
      let command: ReturnType<typeof parseWakeCommand>;
      try { command = parseWakeCommand(input); if (loaded && loadHealthy) wake.checkRevision(command); }
      catch (error) { return Promise.reject(error); }
      // Validate before fencing; native controls abort before entering the queue.
      const release = command.kind === "wake.configure" ? wake.hold() : () => {};
      return serial(async () => { await load(); return wake.request(command); }).finally(release);
    },
    // Turn preparation must not queue behind an in-flight automatic generation.
    wakeDecisionContext: async (sessionId: string) => {
      await load();
      const source = deps.host();
      const current = () => !!sessionId && !stopped && !restartDepth && deps.available() && !!source && source === deps.host() && sessionId === state.primarySessionId;
      if (!current()) return undefined;
      const context = await wake.decisionContext(sessionId);
      return current() ? context : undefined;
    },
    // Internal dispatch-time reads must never wait behind the tick's model call.
    wakeReadData: async (sessionId: string) => {
      await load();
      const current = () => !stopped && !restartDepth && sessionId === state.primarySessionId;
      if (!sessionId || !current()) throw Error("Wake data requires the current personal assistant");
      const [taskRows, reminderRows] = await Promise.all([core.list(sessionId), reminders.list(sessionId)]);
      if (!current()) throw Error("Stale wake data request");
      return {
        tasks: taskRows.filter(row => row.sourceSessionId === sessionId).slice(-12).map(row => ({ id: row.id, title: row.title, state: row.state, objective: row.objective.slice(0, 500), startAt: row.startAt })),
        reminders: reminderRows.filter(row => row.sourceSessionId === sessionId).slice(-12).map(row => ({ id: row.id, text: row.text.slice(0, 500), state: row.state, dueAt: row.dueAt })),
      };
    },
    naturalFollowUp: (input: unknown) => serial(async () => { await load(); return naturalFollowUps.request(input); }),
    // Identity is Host-owned, independent of task/restart recovery and its scheduling queue.
    isAssistantSession: async (sessionId: string) => {
      const result = await host().call<{ isAssistant: boolean }>("session.assistant.is", { sessionId });
      if (typeof result?.isAssistant !== "boolean") throw Error("Host returned an invalid assistant identity");
      return result.isAssistant;
    },
    proposeTask: (sessionId: string, toolCallId: string, raw: {mode?:unknown;prompt?:unknown;wakeAction?:unknown;title?:unknown;objective?:unknown;acceptance?:unknown;message?:unknown;reportAt?:unknown;startAt?:unknown;recurrence?:unknown;model?:unknown;thinkingLevel?:unknown;projectPath?:unknown;sessionId?:unknown}) => {
      return serial(async () => {
      await load();
      if (!state.sessions.some(s => s.sessionId === sessionId)) throw Error("PERMISSION_DENIED: not a registered assistant session");
      clean(toolCallId,256);
      if (raw?.mode === "wake" || raw?.prompt !== undefined || raw?.wakeAction !== undefined) throw Error("Model-scheduled wake is retired; proactive chat is controlled by native idle settings");
      if (raw?.mode !== undefined && raw.mode !== "execute") throw Error("Invalid assistant task mode");
      if (!raw || typeof raw !== "object" || Object.keys(raw).some(k => !["mode","title","objective","acceptance","message","reportAt","startAt","recurrence","model","thinkingLevel","projectPath","sessionId"].includes(k))) throw Error("Invalid assistant task fields");
      const requestId = "proposal-" + createHash("sha256").update(JSON.stringify([sessionId,toolCallId])).digest("hex").slice(0,48);
      const recurrence = parseOptionalRecurrence(raw.recurrence);
      const startAt = parseScheduledStartAt(raw.startAt, now(), Boolean(recurrence));
      if (recurrence && startAt === undefined) throw Error("设置周期派工时必须同时提供首次触发时间 startAt");
      const targetSessionId = raw.sessionId === undefined || raw.sessionId === null || raw.sessionId === "" ? null : clean(raw.sessionId, 200);
      const directMessageText = raw.message === undefined || raw.message === null || raw.message === "" ? undefined : clean(raw.message, 16000);
      if (directMessageText !== undefined && (startAt === undefined || !targetSessionId)) {
        throw Error("直接发送消息（message）仅支持定时发往指定已有会话（需同时提供 startAt 和 sessionId）");
      }
      // Targeting an existing session always preserves that session's own model and
      // thinking level; ignore dispatch model overrides instead of failing subagent-model checks.
      const requestedModel = targetSessionId || raw.model === undefined || raw.model === null || raw.model === "" ? undefined : clean(raw.model, 512);
      const requestedThinking = targetSessionId ? undefined : parseOptionalThinkingLevel(raw.thinkingLevel);
      const resolvedModel = (requestedModel || requestedThinking) && deps.collaboration.resolveDesktopTaskModel
        ? await deps.collaboration.resolveDesktopTaskModel(sessionId, requestedModel, requestedThinking)
        : { ...(requestedModel ? { modelKey: requestedModel } : {}), ...(requestedThinking ? { thinkingLevel: requestedThinking } : {}) };
      const hasProjectPath = raw.projectPath !== undefined && raw.projectPath !== null && (typeof raw.projectPath !== "string" || raw.projectPath.trim() !== "");
      let resolvedProjectPath = hasProjectPath ? await resolveProject(raw.projectPath) : undefined;
      if (!resolvedProjectPath && targetSessionId && startAt !== undefined) {
        const { sessions } = await host().call<{ sessions: { id: string; projectPath?: string }[] }>("session.list");
        const target = sessions.find(s => s.id === targetSessionId);
        if (target?.projectPath && target.projectPath.trim()) {
          resolvedProjectPath = await resolveProject(target.projectPath);
        }
      }
      const objective = directMessageText ?? clean(raw.objective, 16000);
      const acceptance = directMessageText !== undefined
        ? (raw.acceptance === undefined || raw.acceptance === null || raw.acceptance === "" ? "已向目标会话发送消息并收到响应" : clean(raw.acceptance, 8000))
        : clean(raw.acceptance, 8000);
      const input: Proposal["input"] = {
        requestId, sourceSessionId: sessionId,
        sessionId: targetSessionId,
        ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
        title: clean(raw.title, 200),
        objective,
        acceptance,
        ...(directMessageText !== undefined ? { directMessage: true } : {}),
        ...(startAt !== undefined ? { startAt } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(resolvedModel.modelKey ? { modelKey: resolvedModel.modelKey } : {}),
        ...(resolvedModel.thinkingLevel ? { thinkingLevel: resolvedModel.thinkingLevel } : {}),
        ...(raw.reportAt !== undefined ? { reportAt: raw.reportAt as number } : {}),
      };
      if (startAt === undefined && sessionId === state.primarySessionId && !input.projectPath) throw Error("请先明确本次任务的项目目录；可通过 AssistantStatus 查询已打开项目，不确定时询问用户");
      if (startAt !== undefined) {
        const directInput: Input = { ...input };
        const existingReg = state.registrations.find(r => r.input.requestId === requestId);
        const scheduledReceipt = (reg: Registration) => ({
          taskId: requestId,
          proposalId: requestId,
          status: reg.cancelled ? "cancelled" : reg.activated ? "scheduled" : "registering",
          notice: reg.cancelled
            ? "该定时派工已取消。"
            : reg.input.sessionId
              ? (reg.input.recurrence
                ? "已直接预约周期定时向原会话发送消息（不新建会话，沿用原会话自身模型，无需确认）；每次到点将自动发送并在完成后预约下一次，可随时在右上角「编排总览」中改期、立即执行或取消。"
                : "已直接预约定时向原会话发送消息（不新建会话，沿用原会话自身模型，无需确认）；到点将自动发送，可随时在右上角「编排总览」中改期、立即执行或取消。")
              : reg.input.recurrence
                ? "周期定时派工已直接预约，无需确认；每次到点将自动派工并在完成后自动预约下一次，可随时在右上角「编排总览」中改期、立即派工或取消。"
                : "定时派工已直接预约，无需确认；到点将自动派工，可随时在右上角「编排总览」中改期、立即派工或取消。",
          now: formatLocalIso(now()),
          scheduledFor: formatLocalIso(startAt),
          ...(reg.input.sessionId ? { targetSessionId: reg.input.sessionId, reusesTargetSessionModel: true } : {}),
          ...(reg.input.directMessage ? { directMessage: true } : {}),
          ...(reg.input.projectPath ? { projectPath: reg.input.projectPath } : { projectless: true }),
          ...(reg.input.recurrence ? { recurrence: reg.input.recurrence } : {}),
          ...(!reg.input.sessionId && reg.input.modelKey ? { modelKey: reg.input.modelKey } : {}),
          ...(!reg.input.sessionId && reg.input.thinkingLevel ? { thinkingLevel: reg.input.thinkingLevel } : {}),
          ...(reg.grant?.permissionCeiling ? { permissionCeiling: reg.grant.permissionCeiling } : {}),
        });
        if (existingReg) {
          if (!sameInput(existingReg.input, directInput)) throw Error("任务登记编号已用于其他内容");
          return scheduledReceipt(existingReg);
        }
        const allTasks = await tasks();
        const pruneRegistrations = (next: State) => {
          if (next.registrations.length < 950) return;
          const terminalIds = new Set(allTasks.filter(terminal).map(t => t.id));
          const settled = next.registrations.filter(r => r.cancelled || (r.activated && terminalIds.has(r.input.requestId)));
          if (settled.length > 200) {
            const drop = new Set(settled.slice(0, settled.length - 200).map(r => r.input.requestId));
            next.registrations = next.registrations.filter(r => !drop.has(r.input.requestId));
          }
        };
        if (state.registrations.length >= 950) {
          const pruned = structuredClone(state);
          pruneRegistrations(pruned);
          if (pruned.registrations.length !== state.registrations.length) await save(pruned);
        }
        if (state.registrations.length >= 1000) throw Error("任务登记已达上限，请先导出整理");
        if (allTasks.filter(t => !terminal(t)).length + state.registrations.filter(r => !r.activated && !r.cancelled).length >= MAX_ACTIVE_TASKS) {
          throw Error(`最多同时管理 ${MAX_ACTIVE_TASKS} 个未完成任务`);
        }
        if (input.reportAt !== undefined && (typeof input.reportAt !== "number" || !Number.isFinite(input.reportAt) || input.reportAt <= now() || input.reportAt > now() + 86400000)) {
          throw Error("汇报时间须在未来 24 小时内");
        }
        await validateSelection(directInput);
        const expiresAt = Math.min(startAt + 86_400_000, now() + MAX_SCHEDULE_HORIZON_MS);
        const r: Registration = { input: directInput, expiresAt };
        const next = structuredClone(state);
        next.registrations.push(r);
        await save(next);
        try {
          await activate(r);
        } catch (error) {
          const currentReg = state.registrations.find(item => item.input.requestId === requestId);
          const createdTask = (await core.list(sessionId)).some(t => t.id === requestId);
          if (createdTask) {
            // Task is already persisted in tasks.json; keep the registration so
            // recovery/cancellation can settle it without leaving an orphan.
            await updateRegistration(requestId, { error: String(error).slice(0, 2000), retryAt: now() + 60_000 }).catch(deps.log);
          } else {
            if (currentReg?.grant) {
              await deps.collaboration.cancelDesktopTask(currentReg.grant.id).catch(deps.log);
            }
            const rollback = structuredClone(state);
            rollback.registrations = rollback.registrations.filter(item => item.input.requestId !== requestId);
            await save(rollback);
          }
          throw error;
        }
        deps.changed();
        const savedReg = state.registrations.find(item => item.input.requestId === requestId) ?? r;
        return scheduledReceipt(savedReg);
      }
      const prior = (state.proposals ?? []).find(p => p.input.requestId === requestId);
      const receipt = (p: Proposal) => ({proposalId:requestId,status:p.cancelled ? "cancelled" : state.registrations.find(r => r.input.requestId === requestId)?.cancelled ? "cancelled" : state.registrations.find(r => r.input.requestId === requestId)?.activated ? "registered" : state.registrations.some(r => r.input.requestId === requestId) ? "registering" : "awaiting_user_confirmation",notice:"提案不代表已派工；请用户在聊天任务确认卡或任务与汇报中核对并确认。", now: formatLocalIso(now()), ...(p.input.startAt ? { scheduledFor: formatLocalIso(p.input.startAt) } : {}), ...(p.input.modelKey ? { modelKey: p.input.modelKey } : {}), ...(p.input.thinkingLevel ? { thinkingLevel: p.input.thinkingLevel } : {})});
      if (prior) { if (!sameInput(prior.input,input)) throw Error("提案调用编号已用于其他内容"); return receipt(prior); }
      if (input.reportAt !== undefined && (typeof input.reportAt !== "number" || !Number.isFinite(input.reportAt) || input.reportAt <= now() || input.reportAt > now()+86400000)) throw Error("汇报时间须在未来 24 小时内");
      if ((state.proposals ?? []).length >= 950) {
        const regIds = new Set(state.registrations.map(r => r.input.requestId));
        const settled = (state.proposals ?? []).filter(p => p.cancelled || regIds.has(p.input.requestId));
        if (settled.length > 200) {
          const drop = new Set(settled.slice(0, settled.length - 200).map(p => p.input.requestId));
          const pruned = structuredClone(state);
          pruned.proposals = (pruned.proposals ?? []).filter(p => !drop.has(p.input.requestId));
          await save(pruned);
        }
      }
      if ((state.proposals ?? []).length >= 1000) throw Error("提案记录已达上限");
      if ((state.proposals ?? []).filter(p => !p.cancelled && !state.registrations.some(r => r.input.requestId === p.input.requestId)).length >= 10) throw Error("请先处理待确认提案");
      await validateSelection(input);
      const project = input.projectPath ?? state.sessions.find(s => s.sessionId === sessionId)!.projectPath;
      if (!project) throw Error("Project task requires an explicit project directory");
      const candidates = await sessionCandidates(project,sessionId);
      if (input.sessionId && !candidates.some(c => c.sessionId === input.sessionId)) candidates.push(...await sessionCandidates(project,sessionId,undefined,input.sessionId));
      const proposal: Proposal = {input,createdAt:now(),candidates}; const next = structuredClone(state); (next.proposals ??= []).push(proposal); await save(next); deps.changed(); return receipt(proposal);
      });
    },
    reminder: (sessionId: string, key: string, input: unknown) => {
      const epoch = reminderEpoch, source = deps.host(), turnId = deps.getReminderTurn?.(sessionId, key);
      return serial(() => reminderCommand(sessionId, key, input, false, epoch, source, turnId));
    },
    reminderFromUi: (raw: unknown) => serial(async () => {
      await load();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid reminder command");
      const { requestId, ...input } = raw as Record<string, unknown>;
      if (requestId !== undefined && (typeof requestId !== "string" || !requestId || requestId.length > 256)) throw Error("Invalid reminder request ID");
      if (input.action === "listReminderSeriesPolicies") {
        if (Object.keys(raw).length !== 1) throw Error("Invalid series policy query");
        return listSeriesPolicies(feedbackPorts());
      }
      if (input.action === "setReminderSeriesPolicy") {
        followUps.invalidate();
        return setSeriesPolicy(feedbackPorts(), raw as Record<string, unknown>);
      }
      if (input.action === "listReminderCheckIns" || input.action === "setReminderCheckIn" || input.action === "setReminderFollowUp") {
        if (input.action !== "listReminderCheckIns") followUps.invalidate();
        return readCheckIns(feedbackPorts(), raw as Record<string, unknown>);
      }
      if (input.action === "create" && !requestId) throw Error("Reminder registration request ID required");
      return reminderCommand(state.primarySessionId!, typeof requestId === "string" ? requestId : randomUUID(), input, true);
    }),
    managementStatus: (sessionId: string, raw: unknown = {}) => serial(async () => {
      await load();
      const source = state.sessions.find(s => s.sessionId === sessionId);
      if (!source) throw Error("PERMISSION_DENIED: not a registered assistant session");
      const lookup = parseStatus(raw);
      if (lookup.sessionQuery !== undefined) {
        const sessionLookup = await host().call("memory.assistantSessions", { sessionId, sessionQuery: lookup.sessionQuery, offset: lookup.offset });
        return { sessionLookup };
      }
      if (lookup.projectPath !== undefined) {
        const projectPath = await resolveProject(lookup.projectPath);
        const { items, ...pagination } = page(lookup, await readGitProjectWorktrees(projectPath));
        return { workspaceLookup: { projectPath, worktrees: items.map(({path, branch, bare, prunable}) => ({path, branch, bare, prunable})), ...pagination } };
      }
      function select<T>(rows: T[], project: (row: T) => unknown) {
        if (lookup.countOnly) return { count: rows.length };
        const { items, ...pagination } = page(lookup, rows);
        return { [lookup.view]: items.map(project), ...pagination };
      }
      switch (lookup.view) {
        case "projects": {
          const { projects } = await host().call<{projects:{path:string;name?:string}[]}>("projects.list");
          return select(projects.filter(p => p.path !== source?.projectPath), ({path, name}) => ({path, name}));
        }
        case "pending": return select(state.registrations.filter(r => r.input.sourceSessionId === sessionId && !r.activated).reverse(),
          r => ({id:r.input.requestId, title:r.input.title, status:r.cancelled ? "cancelled" : "registering", reason:r.error?.slice(0,400)}));
        case "reports": return select(state.reports.filter(r => r.sourceSessionId === sessionId).reverse(),
          r => ({taskId:r.taskId, state:r.state, observedAt:r.observedAt, reason:r.reason?.slice(0,400), summary:r.summary?.slice(0,400)}));
        case "proposals": return select((state.proposals ?? []).filter(p => p.input.sourceSessionId === sessionId && !p.cancelled &&
          !state.registrations.some(r => r.input.requestId === p.input.requestId)).reverse(),
          p => ({id:p.input.requestId, title:p.input.title, projectPath:p.input.projectPath, status:"awaiting_user_confirmation"}));
        case "tasks": return core.status(sessionId, lookup);
      }
    }),
    remoteSnapshot: () => serial(async () => {
      const current = await snapshot();
      let reminderCheckIns: import("@asterdesk/shared").AssistantReminderCheckIn[] = [];
      if (current.primarySessionId && current.reminders.some(row => row.state === "delivered" && !row.reportTarget)) {
        try {
          ({ entries: reminderCheckIns } = await readCheckIns({
            sessionId: current.primarySessionId, verify: assertReminderOwner, host: reminderHost,
            list: async () => current.reminders, changed: panelChanged, now,
          }, { action: "listReminderCheckIns" }));
        } catch {
          console.warn("Assistant check-ins unavailable for remote snapshot");
        }
      }
      let reminderSeriesPolicies: import("@asterdesk/shared").AssistantSeriesPolicyView[] = [];
      if (current.primarySessionId) {
        try {
          ({ policies: reminderSeriesPolicies } = await listSeriesPolicies({ ...feedbackPorts(), list: async () => current.reminders }));
        } catch {
          console.warn("Assistant series policies unavailable for remote snapshot");
        }
      }
      return { ...current, reminderCheckIns, reminderSeriesPolicies };
    }),
    snapshot: () => serial(snapshot),
    restart: (input: { requestId: string; confirmed: true }) => {
      restartDepth++;
      wake.invalidate();
      naturalFollowUps.invalidate();
      return serial(async () => {
        try {
          if (!input || input.confirmed !== true || !restartId(input.requestId) || Object.keys(input).some(key => !["requestId", "confirmed"].includes(key))) throw Error("重启助手需要明确确认，且不能指定会话或路径");
          await loadState();
          const pending = await readIntent();
          if (pending && !pending.completed && !pending.rejected) {
            if (pending.requestId !== input.requestId) throw Error("上一次助手重启尚未完成，请重试原请求");
            return await finishRestart(pending);
          }
          const prior = pending?.completed && pending.requestId === input.requestId ? pending.receipt : await readOptional(receiptPath(input.requestId));
          if (prior !== undefined) {
            if (!validReceipt(prior) || state.restartRequestId !== input.requestId || state.primarySessionId !== prior.sessionId) throw Error("助手重启请求已过期，请刷新后重新确认");
            return prior as RestartReceipt;
          }
          await load();
          if (state.registrations.some(r => (!r.activated && !r.cancelled) || (r.cancelled && r.grant && !r.revoked))) throw Error("请先在任务与汇报中完成或取消待登记任务，并等待撤销完成，再重启助手");
          await core.exclusiveRestart(async ledger => {
            if (state.primarySessionId && (await reminders.list(state.primarySessionId)).some(r => ["scheduled", "delivering"].includes(r.state))) throw Error("Cancel or finish pending reminders before resetting assistant identity");
            const backup = { requestId: input.requestId, controller: state, ledger };
            await writeDurable(backupPath(input.requestId), backup);
            await writeDurable(restartPath, { version: 1, requestId: input.requestId, confirmed: true, backupHash: digest(backup) });
          });
          return await finishRestart((await readIntent())!);
        } finally { restartDepth--; }
      });
    },
    open: async (_projectPath?: string) => {
      // Fast-path opening an already-loaded primary assistant so clicking the
      // sidebar entry never stalls behind a slow background tick/drain, while
      // still fencing behind any active restart.
      if (loaded && loadHealthy && restartDepth === 0) {
        const existing = state.sessions.find(s => s.sessionId === state.primarySessionId);
        if (existing) {
          try {
            const value = await host().call<{ session?: { id: string } }>("session.get", { id: existing.sessionId, summaryOnly: true });
            if (value.session && loadHealthy && restartDepth === 0 && state.primarySessionId === existing.sessionId) {
              await host().call("session.assistant.register", { sessionId: existing.sessionId });
              if (loadHealthy && restartDepth === 0 && state.primarySessionId === existing.sessionId) {
                return openedAssistant(existing);
              }
            }
          } catch {
            // Fall through to the serialized path if restart or state transition raced the fast-path.
          }
        }
      }
      return serial(async () => {
        await load();
        const existing = state.sessions.find(s => s.sessionId === state.primarySessionId);
        if (existing) { const value = await host().call<{ session?: { id: string } }>("session.get", { id: existing.sessionId, summaryOnly: true }); if (value.session) { await host().call("session.assistant.register", {sessionId:existing.sessionId}); return openedAssistant(existing); } throw Error("助手会话已被删除；请先处理关联任务，暂不自动创建替代会话"); }
        const { session } = await host().call<{ session: { id: string } }>("session.create", { title: "个人助手", mode: "agent", permissionMode: "ask" });
        if (!session?.id) throw Error("创建助手会话失败");
        await host().call("session.assistant.register", {sessionId:session.id});
        const next = structuredClone(state), entry = { sessionId: session.id }; next.primarySessionId = session.id; next.sessions.push(entry); await save(next); deps.changed(); return openedAssistant(entry);
      });
    },
    create: (raw: Input) => serial(async () => {
      await load();
      const recurrence = raw?.recurrence === null ? undefined : parseOptionalRecurrence(raw?.recurrence);
      const startAt = raw?.startAt === null ? undefined : parseScheduledStartAt(raw?.startAt, now(), Boolean(recurrence));
      if (recurrence && startAt === undefined) throw Error("设置周期派工时必须同时提供首次触发时间");
      const targetSessionId = raw?.sessionId == null ? null : clean(raw.sessionId, 200);
      const modelKey = targetSessionId || raw?.modelKey === undefined || raw?.modelKey === null || raw?.modelKey === "" ? undefined : clean(raw.modelKey, 512);
      const thinkingLevel = targetSessionId ? undefined : parseOptionalThinkingLevel(raw?.thinkingLevel);
      const hasProjectPath = raw?.projectPath !== undefined && raw?.projectPath !== null && (typeof raw.projectPath !== "string" || raw.projectPath.trim() !== "");
      let resolvedProjectPath = hasProjectPath ? await resolveProject(raw.projectPath) : undefined;
      if (!resolvedProjectPath && targetSessionId && startAt !== undefined) {
        const { sessions } = await host().call<{ sessions: { id: string; projectPath?: string }[] }>("session.list");
        const target = sessions.find(s => s.id === targetSessionId);
        if (target?.projectPath && target.projectPath.trim()) {
          resolvedProjectPath = await resolveProject(target.projectPath);
        }
      }
      const input: Input = {
        requestId: clean(raw?.requestId, 80),
        sourceSessionId: clean(raw?.sourceSessionId, 200),
        sessionId: targetSessionId,
        ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
        title: clean(raw?.title, 200),
        objective: clean(raw?.objective, 16000),
        acceptance: clean(raw?.acceptance, 8000),
        ...(raw?.directMessage === true && targetSessionId && startAt !== undefined ? { directMessage: true } : {}),
        ...(startAt !== undefined ? { startAt } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(modelKey ? { modelKey } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(raw?.reportAt !== undefined ? { reportAt: raw.reportAt } : {}),
      };
      const proposal = (state.proposals ?? []).find(p => p.input.requestId === input.requestId);
      if (input.requestId.startsWith("proposal-") && !proposal) throw Error("提案不存在");
      if (proposal && (proposal.cancelled || !sameInput(proposal.input,input,false))) throw Error("提案已丢弃或确认内容不一致");
      if (startAt === undefined && input.sourceSessionId === state.primarySessionId && !input.projectPath) throw Error("请指定本次任务的项目目录");
      const prior = state.registrations.find(r => r.input.requestId === input.requestId);
      if (prior) { if (!sameInput(prior.input,input)) throw Error("任务登记编号已用于其他内容"); return snapshot(); }
      if (!state.sessions.some(s => s.sessionId === input.sourceSessionId)) throw Error("请选择个人助手会话");
      const currentTasks = await tasks();
      if (state.registrations.length >= 950) {
        const terminalIds = new Set(currentTasks.filter(terminal).map(t => t.id));
        const settled = state.registrations.filter(r => r.cancelled || (r.activated && terminalIds.has(r.input.requestId)));
        if (settled.length > 200) {
          const drop = new Set(settled.slice(0, settled.length - 200).map(r => r.input.requestId));
          const pruned = structuredClone(state);
          pruned.registrations = pruned.registrations.filter(r => !drop.has(r.input.requestId));
          await save(pruned);
        }
      }
      if (state.registrations.length >= 1000) throw Error("任务登记已达上限，请先导出整理");
      if (currentTasks.filter(t => !terminal(t)).length + state.registrations.filter(r => !r.activated && !r.cancelled).length >= MAX_ACTIVE_TASKS) throw Error(`最多同时管理 ${MAX_ACTIVE_TASKS} 个未完成任务`);
      if (input.reportAt !== undefined && (!Number.isFinite(input.reportAt) || input.reportAt <= now() || input.reportAt > now()+86400000)) throw Error("汇报时间须在未来 24 小时内");
      await validateSelection(input);
      const expiresAt = Math.min((startAt ?? now()) + 86_400_000, now() + MAX_SCHEDULE_HORIZON_MS);
      const r: Registration = { input, expiresAt }; const next = structuredClone(state); next.registrations.push(r); await save(next);
      try { await activate(r); } catch (error) { await updateRegistration(input.requestId, { error: String(error).slice(0,2000), retryAt: now()+60000 }); }
      deps.changed(); return snapshot();
    }),
    control: (input: AssistantControlInput) => {
      const release = typeof input?.id === "string" && input.id.startsWith("wake-") && input.id.length <= 80 && (input.action === "cancel" || input.action === "pause") ? wake.hold() : () => {};
      return serial(async () => {
      await load(); const id = clean(input?.id,80); if (!["pause","resume","cancel","run_now","reschedule"].includes(input.action)) throw Error("未知任务操作");
      const wakeTask = (await tasks()).find(t => t.id === id && t.kind === "wake");
      if (wakeTask) {
        if (input.action === "cancel") await core.updateWake(id, "cancelled", "Owner cancelled wake");
        else if (input.action === "pause") await wake.configure({ paused: true });
        else if (input.action === "run_now") throw Error("Use confirmed native wake.runNow");
        else throw Error("Schedule a fresh wake after resume or reschedule");
        deps.changed(); return snapshot();
      }
      const r = state.registrations.find(r => r.input.requestId === id);
      if (!r) { const p = (state.proposals ?? []).find(p => p.input.requestId === id); if (!p || input.action !== "cancel") throw Error("任务不存在或提案尚未确认"); const next = structuredClone(state); next.proposals!.find(p => p.input.requestId === id)!.cancelled = true; await save(next); deps.changed(); return snapshot(); }
      if (!r.activated) { if (input.action !== "cancel") throw Error("任务尚在登记"); await updateRegistration(id,{cancelled:true}); if (r.grant) { await deps.collaboration.cancelDesktopTask(r.grant.id); await updateRegistration(id,{revoked:true}); } deps.changed(); return snapshot(); }
      const task = (await core.list(r.input.sourceSessionId)).find(t => t.id === id); if (!task) throw Error("任务不存在");
      if (input.action === "pause") await core.pause(task.sourceSessionId,id);
      else if (input.action === "reschedule") {
        const nextRecurrence = input.recurrence === undefined
          ? undefined
          : input.recurrence === null
            ? null
            : parseOptionalRecurrence(input.recurrence);
        const effectiveRecurring = nextRecurrence === undefined ? Boolean(task.recurrence) : Boolean(nextRecurrence);
        const nextStart = parseScheduledStartAt(input.startAt, now(), effectiveRecurring);
        if (nextStart === undefined) throw Error("请指定新的未来派工时间");
        if (!effectiveRecurring && r.grant && nextStart >= r.grant.expiresAt - 60_000) {
          throw Error(`改期时间不能晚于本次任务授权有效期（${new Date(r.grant.expiresAt).toLocaleString()}），如需更晚时间请取消后重新预约`);
        }
        await core.confirm(task.sourceSessionId, id, {
          action: "reschedule",
          startAt: nextStart,
          ...(nextRecurrence !== undefined ? { recurrence: nextRecurrence } : {}),
          note: "用户在桌面面板修改了定时派工时间",
        });
        if (nextRecurrence !== undefined) {
          const updatedInput: Input = { ...r.input };
          if (nextRecurrence === null) delete updatedInput.recurrence;
          else updatedInput.recurrence = nextRecurrence;
          await updateRegistration(id, { input: updatedInput });
        }
      } else {
        await core.confirm(task.sourceSessionId,id,{
          action:input.action,
          sessionId:input.sessionId,
          note:input.action === "run_now" ? "用户触发立即派工"
            : "用户在桌面任务面板确认操作",
        });
        // Stop barrier is persisted before revoking the Host grant. Running receipt is cancelled by the core.
        if (input.action === "cancel") {
          try { await cancelTask(task); }
          catch (error) { deps.log(error); } // The durable stop barrier owns retries.
        }
      }
      deps.changed();
      const snap = await snapshot();
      if (input.action === "run_now") {
        queueMicrotask(() => { void api.tick().catch(deps.log); });
      }
      return snap;
      }).finally(release);
    },
    async settle(sessionId: string, turnId: string) {
      // Ordinary collaboration settlement must never depend on assistant storage.
      await deps.collaboration.settle(sessionId, turnId);
      await serial(async () => {
        if (stopped || !turnId || !deps.available() || !deps.host()) return;
        await load();
        const current = { changed: false, drain: Promise.resolve() };
        batch = current;
        try {
          for (const receipt of await core.activeReceipts(sessionId)) {
            const { message } = await host().call<{ message?: { turnId?: string } }>("session.collaboration.message", { messageId: receipt.messageId });
            if (message?.turnId !== turnId) continue;
            const result = await core.settle(receipt);
            for (const error of result.errors) deps.log(error);
          }
        } finally {
          batch = undefined;
          if (current.changed) deps.changed();
        }
      });
    },
    tick: () => serial(async () => {
      if (stopped || !deps.host()) return;
      await load();
      const current = { changed: false };
      batch = current;
      try {
        await reminders.tick();
        await followUps.tick();
        const available = deps.available();
        if (available) {
          const primary = state.primarySessionId;
          const activeHost = deps.host();
          if (primary && activeHost) void daily?.tick(primary, activeHost, now(), () =>
            !stopped && !restartDepth && state.primarySessionId === primary && deps.available() && deps.host() === activeHost);
          for (const r of state.registrations.filter(r => !r.activated && !r.cancelled && (r.retryAt ?? 0) <= now())) {
            try {
              if (r.expiresAt <= now()) {
                const reason = "登记授权已过期，请取消后重新登记";
                await updateRegistration(r.input.requestId, { error: reason, retryAt: Number.MAX_SAFE_INTEGER });
                if (r.error !== reason) panelChanged();
                continue;
              }
              await activate(r); panelChanged();
            } catch (error) {
              const reason = String(error).slice(0, 2000);
              await updateRegistration(r.input.requestId, { error: reason, retryAt: now() + 60000 });
              if (r.error !== reason) panelChanged();
            }
          }
          for (const r of state.registrations.filter(r => !r.activated && r.cancelled && r.grant && !r.revoked)) {
            try { await deps.collaboration.cancelDesktopTask(r.grant!.id); await updateRegistration(r.input.requestId,{revoked:true}); }
            catch(error) { deps.log(error); }
          }
        }
        const result = await core.tick(available ? "run" : "reports");
        for (const error of result.errors) deps.log(error);
        if (available && (state.wake || deps.generateWake)) await wake.tick();
      } finally {
        batch = undefined;
        if (current.changed) deps.changed();
      }
    }),
    start() { if (timer || stopped) return; const next = () => { timer=setTimeout(()=>{timer=undefined;void api.tick().catch(deps.log).finally(()=>{if(!stopped)next()})},3000); timer.unref?.(); }; next(); },
    async stop() { stopped=true;wake.invalidate();naturalFollowUps.invalidate();if(timer)clearTimeout(timer);timer=undefined;await daily?.stop();await tail; },
  };
  return api;
}
