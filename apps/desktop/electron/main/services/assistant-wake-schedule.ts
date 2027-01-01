import type { Usage } from "@earendil-works/pi-ai";
import type { AssistantWakeCommand, AssistantWakeSnapshot, AssistantWakeState, UiMessage } from "@asterdesk/shared";
import type { AssistantWakeDecisionContext } from "@asterdesk/agent-runtime";
import type { AssistantTask, AssistantTasks } from "./assistant-tasks";

export const WAKE_MIN_DELAY_MS = 30 * 60_000;
export const WAKE_MAX_LATENESS_MS = 2 * 60 * 60_000;
export type WakeContext = { messages: UiMessage[]; ownerSeq: number; latestOwnerSeq: number; historyRevision: string };
export type WakeGenerationInput = { sessionId: string; prompt: string; now: number; messages: UiMessage[] };
export type WakeGenerationResult = {
  text: string | null;
  nextWake: { startAt: string; prompt: string } | null;
  error?: string;
  usage?: Usage;
  accounting?: { modelRequests: number; responses: number; readToolCalls: number; unreportedRequests: number };
};
export type WakeState = AssistantWakeState & { ownerSeq?: number; latestOwnerSeq?: number; reservedTaskId?: string };
export type WakeDependencies = {
  generateWake?: (input: WakeGenerationInput, signal: AbortSignal) => Promise<WakeGenerationResult>;
  /** Observe usage/accounting even for failed, aborted or stale generations. */
  wakeGenerated?: (sessionId: string, result: WakeGenerationResult) => void;
  /** Must use Host-verified owner provenance, never role=user or snapshot revision. */
  readWakeContext?: (sessionId: string) => Promise<WakeContext>;
  /** Atomically compare owner input and deduplicate message.id at the Host.
   * isCurrent must also hold immediately before submitting the native call. */
  appendWakeMessage?: (input: { sessionId: string; expectedOwnerSeq: number; expectedReceiptSeq: number; expectedHistoryRevision: string; message: UiMessage; isCurrent: () => boolean }) => Promise<boolean>;
  wakeDelivered?: (sessionId: string, message: UiMessage) => void;
};
type Ports = WakeDependencies & {
  now(): number;
  sessionId(): string | undefined;
  state(): WakeState | undefined;
  save(state: WakeState): Promise<void>;
  tasks: Pick<AssistantTasks, "list" | "createWake" | "updateWake">;
  active(): boolean;
  busy(sessionId: string): boolean;
  changed(): void;
  log(error: unknown): void;
};
const terminal = (task: AssistantTask) => task.state === "completed" || task.state === "cancelled";
const sameOwner = (a: WakeContext, b: WakeContext) => a.ownerSeq === b.ownerSeq && a.latestOwnerSeq === b.latestOwnerSeq && a.historyRevision === b.historyRevision;
function localClock(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  return { day: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}
export function defaultWakeState(now: number): WakeState {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { enabled: false, paused: false, waiting: false, silentCount: 0, revision: 0, day: localClock(now, timeZone).day, timeZone, used: 0 };
}
export function validateWakeState(value: WakeState | undefined) {
  if (value === undefined) return;
  if (!value || [value.enabled, value.paused, value.waiting].some(v => typeof v !== "boolean") ||
      [value.silentCount, value.revision, value.used].some(v => !Number.isSafeInteger(v) || v < 0) ||
      typeof value.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || typeof value.timeZone !== "string" ||
      (value.reservedTaskId !== undefined && (typeof value.reservedTaskId !== "string" || !value.reservedTaskId || value.reservedTaskId.length > 80)) ||
      (value.lastRunAt !== undefined && !Number.isFinite(value.lastRunAt)) ||
      [value.ownerSeq, value.latestOwnerSeq].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) throw Error("Invalid assistant wake state");
  localClock(0, value.timeZone);
}
export function parseWakeStart(value: unknown, now: number): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw Error("Wake startAt requires ISO time with offset");
  const [year, month, day, hour, minute, second = "0"] = value.slice(0, 19).split(/[-T:]/);
  if (+month < 1 || +month > 12 || +day < 1 || +day > new Date(Date.UTC(+year, +month, 0)).getUTCDate() || +hour > 23 || +minute > 59 || +second > 59) throw Error("Invalid wake calendar time");
  const start = Date.parse(value);
  if (!Number.isFinite(start) || start < now + WAKE_MIN_DELAY_MS || start > now + 7 * 86_400_000) throw Error("Wake must be 30 minutes to 7 days in the future");
  return start;
}
function text(value: unknown, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw Error("Invalid wake text");
  return value.trim();
}
export function wakeEligibility(state: AssistantWakeState, startAt: number, now: number, manual = false): "run" | "defer" | "expired" {
  if (!state.enabled || state.paused || state.waiting || state.silentCount >= 2) return "defer";
  if (manual) return "run";
  if (now - startAt > WAKE_MAX_LATENESS_MS) return "expired";
  const clock = localClock(now, state.timeZone);
  return now < startAt || clock.hour < 8 || clock.hour >= 22 || (state.day === clock.day && state.used >= 4) ? "defer" : "run";
}
export function parseWakeCommand(raw: unknown): AssistantWakeCommand {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid wake command");
  const input = raw as Record<string, unknown>;
  if (input.kind === "wake.snapshot" && Object.keys(input).length === 1) return { kind: "wake.snapshot" };
  if (typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw Error("Invalid wake revision");
  const expectedRevision = input.expectedRevision;
  if (input.kind === "wake.configure" && Object.keys(input).every(k => ["kind", "expectedRevision", "enabled", "paused"].includes(k)) &&
      (Object.hasOwn(input, "enabled") || Object.hasOwn(input, "paused")) &&
      (!Object.hasOwn(input, "enabled") || typeof input.enabled === "boolean") && (!Object.hasOwn(input, "paused") || typeof input.paused === "boolean")) {
    return { kind: "wake.configure", expectedRevision, ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}), ...(typeof input.paused === "boolean" ? { paused: input.paused } : {}) };
  }
  if (input.kind === "wake.runNow" && Object.keys(input).length === 3 && input.confirmed === true) return { kind: "wake.runNow", expectedRevision, confirmed: true };
  throw Error("Invalid wake command fields or confirmation");
}
/** One lifecycle owner, sharing the controller queue, task array and clock. No
 * timers, grants, workers, notifications, automatic retries or model side effects. */
export function createAssistantWakeSchedule(ports: Ports) {
  let fence = 0, controls = 0;
  let inFlight: AbortController | undefined;
  const invalidate = () => { fence++; inFlight?.abort(); };
  const hold = () => { controls++; invalidate(); return () => { controls--; }; };
  const holdProposal = (sessionId: string, toolCallId: string, raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || sessionId !== ports.sessionId() || typeof toolCallId !== "string" || !toolCallId.trim() || toolCallId.length > 256) return () => {};
    const input = raw as Record<string, unknown>;
    const stop = input.mode === "wake" && ["cancel", "pause"].includes(String(input.wakeAction)) && Object.keys(input).every(k => ["mode", "wakeAction", "title", "startAt", "prompt"].includes(k)) &&
      (input.title === undefined || (typeof input.title === "string" && !!input.title.trim() && input.title.length <= 200)) &&
      (input.prompt === undefined || (typeof input.prompt === "string" && !!input.prompt.trim() && input.prompt.length <= 4000)) &&
      (input.startAt === undefined || typeof input.startAt === "string");
    return stop ? hold() : () => {};
  };
  const current = () => structuredClone(ports.state() ?? defaultWakeState(ports.now()));
  const rows = async (id: string) => (await ports.tasks.list(id)).filter(t => t.kind === "wake");
  async function write(value: WakeState) { await ports.save(value); ports.changed(); }
  async function cancelPending(id: string) {
    for (const task of await rows(id)) if (!terminal(task)) await ports.tasks.updateWake(task.id, "cancelled", "Wake cancelled");
  }
  async function observe(id: string, context?: WakeContext) {
    const before = current();
    if (!ports.readWakeContext && !context) return;
    const input = context ?? await ports.readWakeContext!(id);
    if (!Number.isSafeInteger(input.ownerSeq) || input.ownerSeq < 0 || !Number.isSafeInteger(input.latestOwnerSeq) || input.latestOwnerSeq < input.ownerSeq || !Array.isArray(input.messages)) throw Error("Invalid wake context");
    if (before.ownerSeq === input.ownerSeq && before.latestOwnerSeq === input.latestOwnerSeq) return;
    invalidate();
    // A deletion/history edit fences output, but is not a new owner turn.
    if (input.ownerSeq > (before.ownerSeq ?? 0)) { before.waiting = false; before.silentCount = 0; }
    before.ownerSeq = input.ownerSeq; before.latestOwnerSeq = input.latestOwnerSeq; before.revision++;
    await write(before);
  }
  async function snapshot(): Promise<AssistantWakeSnapshot> {
    const sessionId = ports.sessionId() ?? "";
    const value = current();
    const state: AssistantWakeState = { enabled: value.enabled, paused: value.paused, waiting: value.waiting, silentCount: value.silentCount, revision: value.revision, day: value.day, timeZone: value.timeZone, used: value.used, ...(value.lastRunAt !== undefined ? { lastRunAt: value.lastRunAt } : {}) };
    return { sessionId, state, pending: sessionId ? (await rows(sessionId)).find(t => !terminal(t)) ?? null : null };
  }
  /** Advisory turn snapshot; never enters the generation queue or mutates consent. */
  async function decisionContext(sessionId: string): Promise<AssistantWakeDecisionContext | undefined> {
    const value = current(), epoch = fence;
    const valid = () => !!sessionId && sessionId === ports.sessionId() && ports.active() && !controls && epoch === fence && value.revision === current().revision;
    if (!valid()) return undefined;
    const [tasks, input] = await Promise.all([rows(sessionId), ports.readWakeContext?.(sessionId)]);
    if (!valid()) return undefined;
    if (input && (!Number.isSafeInteger(input.ownerSeq) || input.ownerSeq < 0 || !Number.isSafeInteger(input.latestOwnerSeq) || input.latestOwnerSeq < input.ownerSeq)) throw Error("Invalid wake owner context");
    const freshOwner = !!input && input.ownerSeq > (value.ownerSeq ?? 0);
    const now = ports.now(), clock = localClock(now, value.timeZone);
    const pending = tasks.find(task => task.sourceSessionId === sessionId && task.state === "scheduled");
    return {
      sessionId, observedAt: new Date(now).toISOString(), enabled: value.enabled, paused: value.paused,
      waiting: freshOwner ? false : value.waiting, silentCount: freshOwner ? 0 : Math.min(2, value.silentCount),
      remainingAutomaticRuns: value.day === clock.day ? Math.max(0, 4 - value.used) : 4,
      timeZone: value.timeZone,
      pending: pending ? { title: pending.title, startAt: new Date(pending.startAt!).toISOString(), prompt: pending.wakePrompt! } : null,
    };
  }
  async function configure(input: { enabled?: boolean; paused?: boolean }) {
    if (!input || Object.keys(input).some(k => !["enabled", "paused"].includes(k)) ||
        (input.enabled !== undefined && typeof input.enabled !== "boolean") || (input.paused !== undefined && typeof input.paused !== "boolean")) throw Error("Invalid wake configuration");
    invalidate();
    const next = current();
    const wasStopped = !next.enabled || next.paused;
    if (input.enabled !== undefined) next.enabled = input.enabled;
    if (input.paused !== undefined) next.paused = input.paused;
    next.revision++;
    // Persist consent before cancelling. After a crash the gate still blocks work.
    await write(next);
    const id = ports.sessionId();
    if (id && (wasStopped || !next.enabled || next.paused)) await cancelPending(id);
    return snapshot();
  }
  async function propose(sessionId: string, registrationId: string, raw: { title?: unknown; prompt?: unknown; startAt?: unknown; wakeAction?: unknown }) {
    if (!sessionId || sessionId !== ports.sessionId()) throw Error("Wake is bound to the current personal assistant");
    const action = raw.wakeAction ?? "schedule";
    if (action === "cancel") { invalidate(); await cancelPending(sessionId); ports.changed(); return snapshot(); }
    if (action === "pause") return configure({ paused: true });
    if (action !== "schedule") throw Error("Invalid wake action");
    await observe(sessionId);
    const state = current();
    if (!state.enabled || state.paused || state.waiting || state.silentCount >= 2) throw Error("Wake scheduling is disabled, paused or waiting for owner input");
    const title = text(raw.title, 200), prompt = text(raw.prompt, 4000);
    const existing = (await rows(sessionId)).find(t => t.id === registrationId);
    const startAt = existing && typeof raw.startAt === "string" && Date.parse(raw.startAt) === existing.startAt ? existing.startAt! : parseWakeStart(raw.startAt, ports.now());
    invalidate();
    const task = await ports.tasks.createWake({ id: registrationId, sourceSessionId: sessionId, title, prompt, startAt });
    ports.changed();
    return { status: "registered", mode: "wake", taskId: task.id, scheduledFor: new Date(task.startAt!).toISOString() };
  }
  async function tick(manual = false) {
    const id = ports.sessionId();
    if (!id) return;
    // Crashed calls are terminal even with consent off; never replay a paid call.
    const tasks = await rows(id);
    for (const task of tasks) if (task.state === "running" || (task.state === "scheduled" && current().reservedTaskId === task.id)) {
      const interrupted = current();
      if (interrupted.reservedTaskId !== task.id) {
        // Legacy running rows may predate reservation-first persistence.
        const now = ports.now(), clock = localClock(now, interrupted.timeZone);
        interrupted.used = (interrupted.day === clock.day ? interrupted.used : 0) + 1;
        interrupted.day = clock.day; interrupted.lastRunAt = now; interrupted.reservedTaskId = task.id; interrupted.revision++;
        await write(interrupted);
      }
      await ports.tasks.updateWake(task.id, "completed", "Wake interrupted; not retried", true);
    }
    await observe(id);
    const task = (await rows(id)).find(t => t.state === "scheduled");
    if (!task) return;
    const state = current(), now = ports.now(), clock = localClock(now, state.timeZone);
    if (controls || !ports.active()) return;
    const eligibility = wakeEligibility(state, task.startAt!, now, manual);
    if (eligibility === "expired") { await ports.tasks.updateWake(task.id, "cancelled", "Wake deadline missed; no catch-up"); ports.changed(); return; }
    if (eligibility !== "run") return;
    if (ports.busy(id)) return;
    // Missing atomic append integration must not spend a model call.
    if (!ports.generateWake || !ports.readWakeContext || !ports.appendWakeMessage) return;
    const generation = fence;
    const context = await ports.readWakeContext(id);
    await observe(id, context);
    const reserved = current();
    if (generation !== fence || controls || !reserved.enabled || reserved.paused || reserved.waiting || reserved.silentCount >= 2 || !ports.active() || ports.busy(id)) return;
    const abort = new AbortController();
    inFlight = abort;
    const valid = () => !abort.signal.aborted && !controls && fence === generation && ports.active() && ports.sessionId() === id;
    reserved.used = (reserved.day === clock.day ? reserved.used : 0) + (manual ? 0 : 1);
    reserved.day = clock.day; reserved.lastRunAt = now; reserved.reservedTaskId = task.id; reserved.revision++;
    try {
      // Reserve budget and intent first. A crash before the task write is also
      // terminal on recovery, so neither persistence boundary can replay work.
      await write(reserved);
      await ports.tasks.updateWake(task.id, "running", "Wake started");
      if (!valid()) return;
      const result = await ports.generateWake({ sessionId: id, messages: context.messages.filter(m => m.status === "complete"), prompt: task.wakePrompt!, now }, abort.signal);
      if (result) try { ports.wakeGenerated?.(id, result); } catch (error) { ports.log(error); }
      if (result?.error !== undefined) throw Error(`Wake generation failed: ${result.error}`);
      const latest = await ports.readWakeContext(id);
      await observe(id, latest);
      if (!valid() || !sameOwner(context, latest) || ports.busy(id)) return;
      if (!result || (result.text !== null && (typeof result.text !== "string" || !result.text.trim() || result.text.length > 16000))) throw Error("Invalid wake result");
      if (result.text !== null) {
        const message: UiMessage = { id: `assistant-wake:${task.id}`, role: "assistant", content: result.text, status: "complete", createdAt: new Date(now).toISOString() };
        // Fail closed if append commits but its response/state save is lost.
        const next = current(); next.waiting = true; next.revision++;
        await write(next);
        if (!valid() || !await ports.appendWakeMessage({ sessionId: id, expectedOwnerSeq: context.latestOwnerSeq, expectedReceiptSeq: context.ownerSeq, expectedHistoryRevision: context.historyRevision, message, isCurrent: valid })) return;
        try { ports.wakeDelivered?.(id, message); } catch (error) { ports.log(error); }
      } else {
        const next = current();
        const successor = next.silentCount < 1 && result.nextWake !== null
          ? { startAt: parseWakeStart(result.nextWake.startAt, ports.now()), prompt: text(result.nextWake.prompt, 4000) } : null;
        next.silentCount++; next.revision++;
        await write(next);
        if (valid() && successor) {
          await ports.tasks.updateWake(task.id, "completed", "Wake silent");
          await ports.tasks.createWake({ id: `${task.id.replace(/-next$/, "")}-next`, sourceSessionId: id, title: task.title, ...successor });
        }
      }
    } catch (error) {
      ports.log(error);
      await ports.tasks.updateWake(task.id, "completed", "Wake failed; not retried", true);
    } finally {
      if (inFlight === abort) inFlight = undefined;
      const latestTask = (await rows(id)).find(t => t.id === task.id);
      if (latestTask?.state === "running") await ports.tasks.updateWake(task.id, "completed", "Wake finished; not retried");
      ports.changed();
    }
  }
  function checkRevision(command: AssistantWakeCommand) {
    if (command.kind !== "wake.snapshot" && command.expectedRevision !== current().revision) throw Error("WAKE_REVISION_CONFLICT: refresh wake controls");
  }
  async function request(command: AssistantWakeCommand): Promise<AssistantWakeSnapshot> {
    checkRevision(command);
    if (command.kind === "wake.configure") return configure({ ...(command.enabled !== undefined ? { enabled: command.enabled } : {}), ...(command.paused !== undefined ? { paused: command.paused } : {}) });
    if (command.kind === "wake.runNow") {
      const state = current(), id = ports.sessionId();
      if (!state.enabled || state.paused || state.waiting || state.silentCount >= 2) throw Error("Wake is disabled, paused or waiting for owner input");
      if (!id || !ports.active() || ports.busy(id)) throw Error("Wake is unavailable or busy");
      if (!(await snapshot()).pending) throw Error("No pending wake");
      await tick(true);
    }
    return snapshot();
  }
  return { snapshot, decisionContext, configure, propose, tick, invalidate, hold, holdProposal, checkRevision, request };
}
