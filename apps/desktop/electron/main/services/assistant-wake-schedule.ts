import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { AssistantWakeCommand, AssistantWakeFailure, AssistantWakeSnapshot, AssistantWakeState, UiMessage } from "@asterdesk/shared";
import { normalizeAssistantWakeFailure as safeFailure } from "@asterdesk/shared";
import type { AssistantWakeDecisionContext, AssistantWakeDispatchContext } from "@asterdesk/agent-runtime";
import type { AssistantTask, AssistantTasks } from "./assistant-tasks";

export type WakeContext = { messages: UiMessage[]; ownerSeq: number; latestOwnerSeq: number; historyRevision: string; ownerReceivedAt?: number };
export type WakeGenerationInput = { sessionId: string; prompt: string; now: number; messages: UiMessage[]; dispatchContext?: AssistantWakeDispatchContext };
export type WakeGenerationResult = {
  text: string | null;
  error?: string;
  failure?: AssistantWakeFailure;
  usage?: Usage;
  accounting?: { modelRequests: number; responses: number; readToolCalls: number; unreportedRequests: number };
};
export type WakeState = AssistantWakeState & {
  ownerSeq?: number; latestOwnerSeq?: number; reservedTaskId?: string;
  ownerSessionId?: string; ownerReceivedAt?: number; armedAt?: number;
};
export type WakeDependencies = {
  generateWake?: (input: WakeGenerationInput, signal: AbortSignal) => Promise<WakeGenerationResult>;
  /** Preserve accounting even for failed, aborted or stale generations. */
  wakeGenerated?: (sessionId: string, result: WakeGenerationResult) => void;
  /** Host-verified owner receipt, never role=user alone. */
  readWakeContext?: (sessionId: string) => Promise<WakeContext>;
  appendWakeMessage?: (input: { sessionId: string; expectedOwnerSeq: number; expectedReceiptSeq: number; expectedHistoryRevision: string; message: UiMessage; isCurrent: () => boolean }) => Promise<boolean>;
  wakeDelivered?: (sessionId: string, message: UiMessage) => void;
};
type Ports = WakeDependencies & {
  now(): number; sessionId(): string | undefined; state(): WakeState | undefined;
  save(state: WakeState): Promise<void>;
  tasks: Pick<AssistantTasks, "list" | "createWake" | "updateWake">;
  listTasks(): Promise<AssistantTask[]>;
  active(): boolean; busy(sessionId: string): boolean; changed(): void; log(error: unknown): void;
};
const terminal = (task: AssistantTask) => task.state === "completed" || task.state === "cancelled";
const sameOwner = (a: WakeContext, b: WakeContext) => a.ownerSeq === b.ownerSeq && a.latestOwnerSeq === b.latestOwnerSeq && a.historyRevision === b.historyRevision;
const minutes = (n: number) => n * 60_000;
const boundedInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const IDLE_PROMPT = "The owner has been quiet. Read the latest completed conversation and current task/reminder data as needed. Within this already admitted check, if a clearly unfinished current activity makes a specific progress question or concrete offer of help useful now, prefer one brief, natural message. No explicit check-in request is required. Prefer silence for vague or distant plans, a question already asked with no new value, or no concrete reason to speak now. Newer completion, cancellation or a request not to follow up overrides earlier unfinished work. Do not assume work is still unfinished just because time passed, repeat an unanswered check-in or fill a quota. Silence is still valid. This is not an appointment or an exact-time reminder. Do not promise future checks, schedule work, write memory or reminders, or dispatch workers.";
function localClock(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  return { day: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}
export function defaultWakeState(now: number): WakeState {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { enabled: false, paused: false, waiting: false, silentCount: 0, revision: 0, day: localClock(now, timeZone).day, timeZone, used: 0, policy: "idle-v1", idleMinutes: 45, intervalMinutes: 120, cycleChecks: 0 };
}
export function validateWakeState(value: WakeState | undefined) {
  if (value === undefined) return;
  if (!value || [value.enabled, value.paused, value.waiting].some(v => typeof v !== "boolean") ||
      [value.silentCount, value.revision, value.used].some(v => !boundedInt(v, 0, Number.MAX_SAFE_INTEGER)) ||
      typeof value.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || typeof value.timeZone !== "string" ||
      (value.policy !== undefined && value.policy !== "idle-v1") ||
      (value.reservedTaskId !== undefined && (typeof value.reservedTaskId !== "string" || !value.reservedTaskId || value.reservedTaskId.length > 80)) ||
      [value.lastRunAt, value.ownerReceivedAt, value.armedAt, value.nextCheckAt, value.lastOutcomeAt].some(v => v !== undefined && !boundedInt(v, 0, Number.MAX_SAFE_INTEGER)) ||
      [value.ownerSeq, value.latestOwnerSeq, value.cycleChecks].some(v => v !== undefined && !boundedInt(v, 0, Number.MAX_SAFE_INTEGER)) ||
      (value.idleMinutes !== undefined && !boundedInt(value.idleMinutes, 5, 720)) ||
      (value.intervalMinutes !== undefined && !boundedInt(value.intervalMinutes, 5, 1440)) ||
      (value.lastOutcome !== undefined && !["sent", "silent", "skipped", "failed", "interrupted"].includes(value.lastOutcome)) ||
      (value.lastFailure !== undefined && !safeFailure(value.lastFailure)) ||
      (value.ownerSessionId !== undefined && (typeof value.ownerSessionId !== "string" || !value.ownerSessionId))) throw Error("Invalid assistant wake state");
  localClock(0, value.timeZone);
}
export function parseWakeCommand(raw: unknown): AssistantWakeCommand {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid wake command");
  const input = raw as Record<string, unknown>;
  if (input.kind === "wake.snapshot" && Object.keys(input).length === 1) return { kind: "wake.snapshot" };
  if (!boundedInt(input.expectedRevision, 0, Number.MAX_SAFE_INTEGER)) throw Error("Invalid wake revision");
  const expectedRevision = input.expectedRevision;
  if (input.kind === "wake.configure" && Object.keys(input).every(k => ["kind", "expectedRevision", "enabled", "paused", "policy", "idleMinutes", "intervalMinutes"].includes(k)) &&
      ["enabled", "paused", "idleMinutes", "intervalMinutes"].some(k => Object.hasOwn(input, k)) &&
      (!Object.hasOwn(input, "enabled") || typeof input.enabled === "boolean") && (!Object.hasOwn(input, "paused") || typeof input.paused === "boolean") &&
      (!Object.hasOwn(input, "policy") || input.policy === "idle-v1") &&
      (!Object.hasOwn(input, "idleMinutes") || boundedInt(input.idleMinutes, 5, 720)) && (!Object.hasOwn(input, "intervalMinutes") || boundedInt(input.intervalMinutes, 5, 1440))) {
    return { kind: "wake.configure", expectedRevision, ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}), ...(typeof input.paused === "boolean" ? { paused: input.paused } : {}), ...(input.policy === "idle-v1" ? { policy: input.policy } : {}), ...(typeof input.idleMinutes === "number" ? { idleMinutes: input.idleMinutes } : {}), ...(typeof input.intervalMinutes === "number" ? { intervalMinutes: input.intervalMinutes } : {}) };
  }
  if (input.kind === "wake.runNow" && Object.keys(input).length === 3 && input.confirmed === true) return { kind: "wake.runNow", expectedRevision, confirmed: true };
  throw Error("Invalid wake command fields or confirmation");
}
/** Shared projection for ordinary turns and isolated admitted checks; never mutates state. */
function projectDecisionContext(sessionId: string, value: WakeState, now: number, freshOwner = false): AssistantWakeDecisionContext {
  const clock = localClock(now, value.timeZone);
  return { sessionId, observedAt: new Date(now).toISOString(), enabled: value.policy === "idle-v1" && value.enabled, paused: value.paused, waiting: freshOwner ? false : value.waiting, silentCount: freshOwner ? 0 : Math.min(2, value.silentCount), remainingAutomaticRuns: value.day === clock.day ? Math.max(0, 4 - value.used) : 4, timeZone: value.timeZone, pending: null };
}
/** Uses the controller's only queue/timer and the existing task ledger. Models
 * cannot create appointments, successors, grants, notifications or side effects. */
export function createAssistantWakeSchedule(ports: Ports) {
  let fence = 0, controls = 0, initialized = false, rearm = false;
  let inFlight: AbortController | undefined;
  const invalidate = () => { fence++; inFlight?.abort(); };
  const hold = () => { controls++; invalidate(); return () => { controls--; }; };
  const interrupted = () => { rearm = true; invalidate(); };
  const current = () => {
    const value = structuredClone(ports.state() ?? defaultWakeState(ports.now()));
    value.lastFailure = value.ownerSessionId === ports.sessionId() && value.lastOutcome === "failed" ? safeFailure(value.lastFailure) : undefined;
    return value;
  };
  async function write(value: WakeState) { await ports.save(value); ports.changed(); }
  function plan(value: WakeState) {
    const now = ports.now(), clock = localClock(now, value.timeZone);
    if (value.day !== clock.day) { value.day = clock.day; value.used = 0; }
    value.nextCheckAt = value.enabled && !value.paused && !value.waiting && (value.cycleChecks ?? 0) < 2 && value.ownerReceivedAt !== undefined
      ? Math.max(value.ownerReceivedAt + minutes(value.idleMinutes ?? 45), (value.armedAt ?? now) + minutes(value.idleMinutes ?? 45), value.lastRunAt === undefined ? 0 : value.lastRunAt + minutes(value.intervalMinutes ?? 120)) : undefined;
  }
  async function initialize() {
    if (initialized) return;
    const value = current(), legacy = value.policy !== "idle-v1", now = ports.now();
    // Cancel every old appointment, including retired assistants. A reserved or
    // running invocation is terminal; restart never repeats paid work.
    for (const task of (await ports.listTasks()).filter(t => t.kind === "wake" && !terminal(t))) {
      if (task.state === "running" && value.reservedTaskId !== task.id) {
        const clock = localClock(now, value.timeZone);
        value.used = (value.day === clock.day ? value.used : 0) + 1; value.day = clock.day; value.lastRunAt = now;
      }
      await ports.tasks.updateWake(task.id, "cancelled", "Model-scheduled wake retired; no replay");
    }
    if (value.reservedTaskId) { value.lastOutcome = "interrupted"; value.lastOutcomeAt = now; value.lastFailure = undefined; }
    if (legacy) { value.enabled = false; value.waiting = false; value.silentCount = 0; }
    value.policy = "idle-v1"; value.idleMinutes ??= 45; value.intervalMinutes ??= 120; value.cycleChecks ??= 0;
    value.reservedTaskId = undefined; value.armedAt = now; value.revision++; plan(value);
    await write(value); initialized = true;
  }
  async function observe(id: string, supplied?: WakeContext) {
    const input = supplied ?? await ports.readWakeContext?.(id);
    if (!input) return;
    if (!boundedInt(input.ownerSeq, 0, Number.MAX_SAFE_INTEGER) || !boundedInt(input.latestOwnerSeq, input.ownerSeq, Number.MAX_SAFE_INTEGER) || typeof input.historyRevision !== "string" || !input.historyRevision || !Array.isArray(input.messages) ||
        (input.ownerReceivedAt !== undefined && !boundedInt(input.ownerReceivedAt, 0, ports.now()))) throw Error("Invalid wake owner context");
    const value = current(), changedSession = value.ownerSessionId !== id;
    if (!changedSession && value.ownerSeq === input.ownerSeq && value.latestOwnerSeq === input.latestOwnerSeq && value.ownerReceivedAt === input.ownerReceivedAt && !rearm && value.day === localClock(ports.now(), value.timeZone).day) return;
    invalidate(); const observation = fence;
    if (changedSession || input.ownerSeq > (value.ownerSeq ?? 0)) { value.waiting = false; value.silentCount = 0; value.cycleChecks = 0; }
    if (changedSession || rearm) value.armedAt = ports.now();
    value.ownerSessionId = id; value.ownerSeq = input.ownerSeq; value.latestOwnerSeq = input.latestOwnerSeq; value.ownerReceivedAt = input.ownerReceivedAt;
    value.revision++; plan(value); await write(value); if (fence === observation) rearm = false;
  }
  function status(value: WakeState, manual = false): AssistantWakeSnapshot["status"] {
    if (!value.enabled) return "disabled";
    if (value.paused) return "paused";
    if (value.waiting) return "waiting";
    if ((value.cycleChecks ?? 0) >= 2) return "exhausted";
    if (!value.ownerSeq || value.ownerReceivedAt === undefined) return "no_owner";
    const clock = localClock(ports.now(), value.timeZone);
    if (!manual && value.day === clock.day && value.used >= 4) return "daily_limit";
    if (!manual && (clock.hour < 8 || clock.hour >= 22)) return "quiet_hours";
    const id = ports.sessionId();
    if (!id || ports.busy(id)) return "busy";
    return "scheduled";
  }
  async function snapshot(): Promise<AssistantWakeSnapshot> {
    await initialize();
    const value = current();
    const { ownerSeq: _seq, latestOwnerSeq: _watermark, reservedTaskId: _reserved, ownerSessionId: _session, ownerReceivedAt: _received, armedAt: _armed, ...state } = value;
    return { sessionId: ports.sessionId() ?? "", state, pending: null, status: status(value) };
  }
  /** Advisory reads never mutate or queue behind a paid call. */
  async function decisionContext(sessionId: string): Promise<AssistantWakeDecisionContext | undefined> {
    const value = current(), epoch = fence;
    const valid = () => sessionId === ports.sessionId() && ports.active() && !controls && epoch === fence && value.revision === current().revision;
    if (!valid()) return;
    const input = await ports.readWakeContext?.(sessionId);
    if (!valid()) return;
    const freshOwner = !!input && (value.ownerSessionId !== sessionId || input.ownerSeq > (value.ownerSeq ?? 0));
    return projectDecisionContext(sessionId, value, ports.now(), freshOwner);
  }
  async function configure(input: Omit<Extract<AssistantWakeCommand, { kind: "wake.configure" }>, "kind" | "expectedRevision">) {
    await initialize();
    const value = current();
    if (input.enabled === true && !value.enabled && input.policy !== "idle-v1") throw Error("New idle-v1 policy consent required");
    invalidate();
    if (input.enabled !== undefined) value.enabled = input.enabled;
    if (input.paused !== undefined) value.paused = input.paused;
    if (input.idleMinutes !== undefined) value.idleMinutes = input.idleMinutes;
    if (input.intervalMinutes !== undefined) value.intervalMinutes = input.intervalMinutes;
    // Controls never reset cycle checks or the daily/cooldown budget.
    value.armedAt = ports.now(); value.revision++; plan(value); await write(value);
    const id = ports.sessionId(); if (id && ports.active()) await observe(id);
    return snapshot();
  }
  async function tick(manual = false) {
    await initialize();
    const id = ports.sessionId(); if (!id) return;
    await observe(id);
    if (rearm) return;
    const value = current();
    const gate = status(value, manual);
    if (gate !== "scheduled" || !ports.active() || (!manual && controls)) { if (manual) throw Error(`Proactive chat is ${gate}`); return; }
    const now = ports.now();
    if (!manual && (value.nextCheckAt === undefined || now < value.nextCheckAt)) return;
    if (!ports.generateWake || !ports.readWakeContext || !ports.appendWakeMessage) { if (manual) throw Error("Proactive chat integration unavailable"); return; }
    const generation = fence, context = await ports.readWakeContext(id);
    await observe(id, context);
    if (generation !== fence || !ports.active() || ports.busy(id) || ports.sessionId() !== id || (!manual && controls)) return;
    const reserved = current(), abort = new AbortController(), taskId = `wake-${randomUUID()}`;
    inFlight = abort;
    const valid = () => !abort.signal.aborted && !controls && fence === generation && ports.active() && ports.sessionId() === id;
    reserved.used += manual ? 0 : 1; reserved.lastRunAt = now; reserved.cycleChecks = (reserved.cycleChecks ?? 0) + 1;
    reserved.lastFailure = undefined;
    reserved.reservedTaskId = taskId; reserved.revision++; plan(reserved);
    const dispatchContext: AssistantWakeDispatchContext = { state: projectDecisionContext(id, reserved, now), trigger: manual ? "manual" : "automatic" };
    let rowCreated = false, outcome: NonNullable<AssistantWakeState["lastOutcome"]> = "interrupted";
    let failure: AssistantWakeFailure | undefined;
    try {
      // Reserve the bounded opportunity durably before ledger writes or provider I/O.
      await write(reserved);
      await ports.tasks.createWake({ id: taskId, sourceSessionId: id, title: "Proactive chat check", prompt: IDLE_PROMPT, startAt: now }); rowCreated = true;
      await ports.tasks.updateWake(taskId, "running", "Idle check started");
      if (!valid()) return;
      const result = await ports.generateWake({ sessionId: id, messages: context.messages.filter(m => m.status === "complete"), prompt: IDLE_PROMPT, now, dispatchContext }, abort.signal);
      if (result) try { ports.wakeGenerated?.(id, result); } catch (error) { ports.log(error); }
      if (!valid()) return;
      const latest = await ports.readWakeContext(id); await observe(id, latest);
      if (!valid() || !sameOwner(context, latest) || ports.busy(id)) return;
      if (result?.error !== undefined || result?.failure !== undefined) {
        outcome = "failed"; failure = safeFailure(result.failure); return;
      }
      if (!result || Object.hasOwn(result, "nextWake") || (result.text !== null && (typeof result.text !== "string" || !result.text.trim() || result.text.length > 16000))) throw Error("Invalid proactive chat result");
      if (result.text !== null) {
        const message: UiMessage = { id: `assistant-wake:${taskId}`, role: "assistant", content: result.text, status: "complete", createdAt: new Date(now).toISOString() };
        // Fail closed when an atomic append commits but its response is lost.
        const next = current(); next.waiting = true; next.revision++; plan(next); await write(next);
        const releaseUnsent = async () => {
          const unsent = current();
          if (unsent.reservedTaskId !== taskId || !unsent.waiting) return;
          unsent.waiting = false; if (!controls) unsent.revision++; plan(unsent); await write(unsent);
        };
        if (!valid()) { await releaseUnsent(); return; }
        if (!await ports.appendWakeMessage({ sessionId: id, expectedOwnerSeq: context.latestOwnerSeq, expectedReceiptSeq: context.ownerSeq, expectedHistoryRevision: context.historyRevision, message, isCurrent: valid })) { await releaseUnsent(); return; }
        outcome = "sent";
        try { ports.wakeDelivered?.(id, message); } catch (error) { ports.log(error); }
      } else {
        const next = current(); next.silentCount++; next.revision++; plan(next); await write(next); outcome = "silent";
      }
    } catch { outcome = abort.signal.aborted ? "interrupted" : "failed"; ports.log(Error("Proactive chat orchestration failed; no replay")); }
    finally {
      if (inFlight === abort) inFlight = undefined;
      if (rowCreated) await ports.tasks.updateWake(taskId, "completed", `Idle check ${outcome}; no replay`, outcome === "failed");
      // Do not overwrite newer owner reconciliation or a reservation that failed.
      const next = current();
      if (next.reservedTaskId === taskId) {
        next.reservedTaskId = undefined; next.lastOutcome = outcome; next.lastOutcomeAt = ports.now();
        next.lastFailure = outcome === "failed" && valid() && next.ownerSessionId === id ? failure : undefined;
        // An admitted native control owns its revision until it reaches the queue.
        if (!controls) next.revision++;
        plan(next); await write(next);
      }
      ports.changed();
    }
  }
  function checkRevision(command: AssistantWakeCommand) {
    if (command.kind !== "wake.snapshot" && command.expectedRevision !== current().revision) throw Error("WAKE_REVISION_CONFLICT: refresh wake controls");
  }
  async function request(command: AssistantWakeCommand): Promise<AssistantWakeSnapshot> {
    if (command.kind === "wake.snapshot") return snapshot();
    await initialize(); checkRevision(command);
    if (command.kind === "wake.configure") { const { kind: _kind, expectedRevision: _revision, ...input } = command; return configure(input); }
    await tick(true); return snapshot();
  }
  return { snapshot, decisionContext, configure, tick, invalidate, interrupted, hold, checkRevision, request };
}
