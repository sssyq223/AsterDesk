import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AssistantReminder as SharedAssistantReminder, AssistantReminderInput, AssistantReminderCommand, AssistantReminderFrequency, AssistantReminderRecurrence, AssistantReminderRecurrenceRule } from "@asterdesk/shared";

// The original append payload survives manual retry rescheduling.
export type AssistantReminder = SharedAssistantReminder & { deliveryDueAt?: number };

// A failed occurrence can still be retried after its series has already advanced.
export function hasReminderSuccessor(rows: AssistantReminder[], row: AssistantReminder): boolean {
  return !!row.successorPruned || rows.some(r => r.sourceSessionId === row.sourceSessionId && r.registrationKey === `recurrence:${row.id}`);
}

const FREQUENCIES = new Set<AssistantReminderFrequency>(["daily", "weekly", "monthly"]);

function parseDayList(value: unknown, min: number, max: number): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return undefined;
  const unique = new Set<number>();
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < min || item > max) return undefined;
    unique.add(item);
  }
  return [...unique].sort((a, b) => a - b);
}

/** Normalize string shorthand or structured custom recurrence (e.g. Mon/Wed/Sat = weekdays:[1,3,6]). */
export function normalizeRecurrence(value: unknown): AssistantReminderRecurrence | undefined {
  if (typeof value === "string") {
    return FREQUENCIES.has(value as AssistantReminderFrequency) ? (value as AssistantReminderFrequency) : undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).some(key => !["frequency", "interval", "weekdays", "monthDays"].includes(key))) return undefined;
  if (typeof obj.frequency !== "string" || !FREQUENCIES.has(obj.frequency as AssistantReminderFrequency)) return undefined;
  const frequency = obj.frequency as AssistantReminderFrequency;
  let interval = 1;
  if (obj.interval !== undefined) {
    if (typeof obj.interval !== "number" || !Number.isInteger(obj.interval) || obj.interval < 1 || obj.interval > 365) return undefined;
    interval = obj.interval;
  }
  if (obj.weekdays !== undefined && frequency !== "weekly") return undefined;
  if (obj.monthDays !== undefined && frequency !== "monthly") return undefined;
  const weekdays = obj.weekdays !== undefined ? parseDayList(obj.weekdays, 1, 7) : undefined;
  if (obj.weekdays !== undefined && !weekdays) return undefined;
  const monthDays = obj.monthDays !== undefined ? parseDayList(obj.monthDays, 1, 31) : undefined;
  if (obj.monthDays !== undefined && !monthDays) return undefined;
  if (interval === 1 && !weekdays && !monthDays) return frequency;
  const rule: AssistantReminderRecurrenceRule = {
    frequency,
    ...(interval > 1 ? { interval } : {}),
    ...(weekdays ? { weekdays } : {}),
    ...(monthDays ? { monthDays } : {}),
  };
  return rule;
}

function validRecurrence(value: unknown): value is AssistantReminderRecurrence {
  return normalizeRecurrence(value) !== undefined;
}

function toRecurrenceRule(recurrence: AssistantReminderRecurrence): AssistantReminderRecurrenceRule {
  return typeof recurrence === "string" ? { frequency: recurrence, interval: 1 } : { interval: 1, ...recurrence };
}

/** Advance a local calendar wall-clock timestamp past `afterMs`, supporting custom weekdays/monthDays/intervals. */
export function nextRecurringDueAt(dueAt: number, recurrence: AssistantReminderRecurrence, afterMs: number): number {
  const rule = toRecurrenceRule(recurrence);
  const interval = rule.interval ?? 1;
  const threshold = Math.max(dueAt, afterMs);
  const base = new Date(dueAt);
  const hours = base.getHours();
  const minutes = base.getMinutes();
  const seconds = base.getSeconds();
  const ms = base.getMilliseconds();

  if (rule.frequency === "daily") {
    for (let step = 1; step <= 4000; step++) {
      const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + step * interval, hours, minutes, seconds, ms);
      if (next.getTime() > threshold) return next.getTime();
    }
    return threshold + interval * 86400_000;
  }

  if (rule.frequency === "weekly") {
    if (!rule.weekdays?.length) {
      for (let step = 1; step <= 2000; step++) {
        const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + step * interval * 7, hours, minutes, seconds, ms);
        if (next.getTime() > threshold) return next.getTime();
      }
      return threshold + interval * 7 * 86400_000;
    }
    const baseIsoDay = base.getDay() === 0 ? 7 : base.getDay();
    const mondayDate = base.getDate() - (baseIsoDay - 1);
    for (let weekStep = 0; weekStep <= 2000; weekStep++) {
      const weekOffsetDays = weekStep * interval * 7;
      for (const wd of rule.weekdays) {
        const next = new Date(base.getFullYear(), base.getMonth(), mondayDate + weekOffsetDays + (wd - 1), hours, minutes, seconds, ms);
        if (next.getTime() > threshold) return next.getTime();
      }
    }
    return threshold + 7 * 86400_000;
  }

  const days = rule.monthDays?.length ? rule.monthDays : [base.getDate()];
  for (let monthStep = 0; monthStep <= 1000; monthStep++) {
    const targetMonth = base.getMonth() + monthStep * interval;
    const year = base.getFullYear() + Math.floor(targetMonth / 12);
    const month = ((targetMonth % 12) + 12) % 12;
    const lastDay = new Date(year, month + 1, 0).getDate();
    for (const day of days) {
      const next = new Date(year, month, Math.min(day, lastDay), hours, minutes, seconds, ms);
      if (next.getTime() > threshold) return next.getTime();
    }
  }
  return threshold + 30 * 86400_000;
}

function validReportTarget(value: unknown): value is NonNullable<AssistantReminderInput["reportTarget"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  return Object.keys(target).length === 2 && ["sessionId", "messageId"].every(key => typeof target[key] === "string" && (target[key] as string).trim().length > 0 && (target[key] as string).length <= 200);
}

export function parseReminderCommand(raw: unknown): AssistantReminderCommand {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid reminder command");
  const value = { ...(raw as Record<string, unknown>) };
  if (Object.keys(value).some(key => !["action", "text", "dueAt", "id", "revision", "reportTarget", "recurrence"].includes(key))) throw Error("Reminder commands accept only text, time, recurrence and reminder identity");
  if (typeof value.action !== "string" || !["list", "create", "update", "cancel"].includes(value.action)) throw Error("Invalid reminder action");
  for (const key of ["text", "dueAt", "id"]) if (value[key] !== undefined && typeof value[key] !== "string") throw Error("Invalid reminder field: " + key);
  if (value.action === "create" && (typeof value.text !== "string" || typeof value.dueAt !== "string")) throw Error("Reminder text and time required");
  if (["update", "cancel"].includes(value.action) && (typeof value.id !== "string" || !value.id || !Number.isInteger(value.revision) || (value.revision as number) < 1)) throw Error("Reminder ID and current revision required");
  if (value.reportTarget !== undefined && (value.action !== "create" || !validReportTarget(value.reportTarget))) throw Error("Report target requires a session and task receipt, and can only be set on create");
  if (value.recurrence !== undefined) {
    if (value.action === "create") {
      const normalized = normalizeRecurrence(value.recurrence);
      if (!normalized) throw Error("Recurrence must be daily/weekly/monthly or a valid {frequency, interval?, weekdays?, monthDays?} rule");
      value.recurrence = normalized;
    } else if (value.action === "update") {
      if (value.recurrence !== null) {
        const normalized = normalizeRecurrence(value.recurrence);
        if (!normalized) throw Error("Recurrence must be daily/weekly/monthly, a valid rule object, or null");
        value.recurrence = normalized;
      }
    } else {
      throw Error("Recurrence is only valid on create or update");
    }
  }
  if (value.reportTarget !== undefined && value.recurrence !== undefined) throw Error("Scheduled progress reports cannot be recurring");
  return value as AssistantReminderCommand;
}

// Version-one ledgers link occurrences by registration key. Resolve retained
// chains in memory, even when reordered. Never infer a plan by matching text.
function restoreReminderSeries(rows: AssistantReminder[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of rows) {
    // An older writer can drop recurrence without knowing about seriesId.
    if (!row.recurrence) { delete row.seriesId; continue; }
    if (row.seriesId) continue;
    const chain = new Set<AssistantReminder>();
    let root = row;
    while (!root.seriesId && root.registrationKey.startsWith("recurrence:")) {
      if (chain.has(root)) throw Error("Cyclic reminder series");
      chain.add(root);
      const parent = byId.get(root.registrationKey.slice("recurrence:".length));
      if (!parent?.recurrence || parent.sourceSessionId !== row.sourceSessionId ||
          (parent.state !== "delivered" && parent.state !== "failed")) break;
      root = parent;
    }
    root.seriesId ??= root.id;
    for (const child of chain) child.seriesId = root.seriesId;
  }
}

/** Local, model-free one-shot reminders. Never executes user-supplied actions. */
export class AssistantReminders {
  private tail: Promise<unknown> = Promise.resolve();
  private rows: AssistantReminder[] | undefined;
  private readonly ports: {
    path: string; now: () => number;
    deliver: (reminder: AssistantReminder, meta?: { nextScheduled?: boolean }) => Promise<void>;
    prepareReport?: (reminder: AssistantReminder) => Promise<string>;
    isActiveOwner?: (sessionId: string) => boolean;
    beforeSeriesEdit?: (seriesId: string, assertCurrent?: () => void) => Promise<void>;
    changed: () => void;
    log?: (error: unknown) => void;
  };
  constructor(ports: AssistantReminders["ports"]) { this.ports = ports; }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run, run); this.tail = result.catch(() => {}); return result;
  }
  private async load() {
    if (this.rows) return;
    try {
      const data = JSON.parse(await readFile(this.ports.path, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.reminders) || data.reminders.some((r: AssistantReminder) =>
        !r || typeof r.id !== "string" || !r.id || typeof r.sourceSessionId !== "string" ||
        (r.recurrence && r.seriesId !== undefined && (typeof r.seriesId !== "string" || !r.seriesId)) ||
        (r.successorPruned !== undefined && r.successorPruned !== true) ||
        typeof r.text !== "string" || !r.text.trim() || r.text.length > 2000 || !r.sourceSessionId || !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt) || !Number.isFinite(r.dueAt) || (r.reportTarget !== undefined && !validReportTarget(r.reportTarget)) || (r.recurrence !== undefined && !validRecurrence(r.recurrence)) || (r.reportTarget !== undefined && r.recurrence !== undefined) || (r.reportContent !== undefined && (!r.reportTarget || typeof r.reportContent !== "string" || !r.reportContent || r.reportContent.length > 6000 || !Number.isFinite(r.reportObservedAt))) || !Number.isInteger(r.revision) || r.revision < 1 ||
        !["scheduled", "delivering", "delivered", "cancelled", "failed"].includes(r.state) ||
        !Number.isInteger(r.failures) || r.failures < 0 || r.failures > 5 || typeof r.registrationKey !== "string" || !r.registrationKey ||
        typeof r.requestFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(r.requestFingerprint) || r.messageId !== `assistant-reminder:${r.id}` ||
        (r.deliveryStartedAt !== undefined && !Number.isFinite(r.deliveryStartedAt)) ||
        (r.deliveryDueAt !== undefined && !Number.isFinite(r.deliveryDueAt)) ||
        (r.deliveredAt !== undefined && !Number.isFinite(r.deliveredAt)) ||
        (["delivering", "delivered", "failed"].includes(r.state) && !Number.isFinite(r.deliveryStartedAt)) ||
        (r.retryAt !== undefined && !Number.isFinite(r.retryAt)))) throw Error("Invalid reminder ledger; recovery required");
      if (new Set(data.reminders.map((r: AssistantReminder) => r.id)).size !== data.reminders.length) throw Error("Duplicate reminder IDs");
      if (new Set(data.reminders.map((r: AssistantReminder) => JSON.stringify([r.sourceSessionId, r.registrationKey]))).size !== data.reminders.length) throw Error("Duplicate reminder registration identities");
      restoreReminderSeries(data.reminders);
      this.rows = data.reminders;
    } catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") this.rows = []; else throw error; }
  }
  private async save(rows: AssistantReminder[], assertCurrent?: () => void) {
    assertCurrent?.();
    await mkdir(dirname(this.ports.path), { recursive: true }); assertCurrent?.();
    const tmp = `${this.ports.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        assertCurrent?.();
        await file.writeFile(JSON.stringify({ version: 1, reminders: rows })); assertCurrent?.();
        await file.sync(); assertCurrent?.();
      } finally { await file.close(); }
      assertCurrent?.();
      // The final synchronous guard + rename submission is the linearization
      // point. Admissions during staging reject; admissions after submission
      // follow this mutation. Never reject a successful rename as stale after
      // the fact: that would acknowledge failure for already-committed data.
      // Candidates stay detached from this.rows until rename succeeds, so a
      // rejected/failed mutation cannot leak into a later serialized save.
      await rename(tmp, this.ports.path); this.rows = rows;
    } finally { await unlink(tmp).catch(() => {}); }
    try { this.ports.changed(); } catch { /* UI notification failure cannot undo durable storage. */ }
  }
  private normalize(input: AssistantReminderInput) {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || text.length > 2000) throw Error("Reminder text must contain 1–2000 characters");
    const parts = typeof input.dueAt === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(input.dueAt);
    if (!parts) throw Error("Use an ISO timestamp with an explicit timezone offset");
    const [, year, month, day, hour, minute, second = "0"] = parts;
    if (+month < 1 || +month > 12 || +day < 1 || +day > new Date(Date.UTC(+year, +month, 0)).getUTCDate() || +hour > 23 || +minute > 59 || +second > 59) throw Error("Invalid reminder calendar date or time");
    const dueAt = Date.parse(input.dueAt), now = this.ports.now();
    if (!Number.isFinite(dueAt) || dueAt <= now || dueAt > now + 366 * 86400_000) throw Error("Reminder time must be in the future, within 366 days");
    return { text, dueAt };
  }
  list(source: string) { return this.serial(async () => { await this.load(); return structuredClone(this.rows!.filter(r => r.sourceSessionId === source)); }); }
  create(source: string, registrationKey: string, input: AssistantReminderInput, assertCurrent?: () => void) {
    return this.serial(async () => {
      await this.load(); assertCurrent?.();
      if (typeof source !== "string" || !source || typeof registrationKey !== "string" || !registrationKey || registrationKey.length > 256) throw Error("Reminder registration identity required");
      // Check retries before validating future time: a lost registration reply may be retried after its deadline.
      const normalizedRecurrence = input.recurrence !== undefined ? normalizeRecurrence(input.recurrence) : undefined;
      if (input.recurrence !== undefined && !normalizedRecurrence) throw Error("Invalid reminder recurrence");
      const fingerprint = createHash("sha256").update(JSON.stringify({ text: input.text, dueAt: input.dueAt, ...(input.reportTarget ? { reportTarget: { sessionId: input.reportTarget.sessionId, messageId: input.reportTarget.messageId } } : {}), ...(normalizedRecurrence ? { recurrence: normalizedRecurrence } : {}) })).digest("hex");
      const prior = this.rows!.find(r => r.sourceSessionId === source && r.registrationKey === registrationKey);
      if (prior) { if (prior.requestFingerprint !== fingerprint) throw Error("Registration ID already used for different reminder"); return structuredClone(prior); }
      if (input.reportTarget !== undefined && !validReportTarget(input.reportTarget)) throw Error("Invalid report target");
      if (input.reportTarget !== undefined && normalizedRecurrence !== undefined) throw Error("Scheduled progress reports cannot be recurring");
      const value = this.normalize(input);
      if (this.rows!.filter(r => r.sourceSessionId === source && ["scheduled", "delivering"].includes(r.state)).length >= 100) throw Error("Too many active reminders");
      const id = randomUUID(), now = this.ports.now();
      const row: AssistantReminder = { ...(input.reportTarget ? { reportTarget: structuredClone(input.reportTarget) } : {}), ...(normalizedRecurrence ? { recurrence: normalizedRecurrence, seriesId: id } : {}), id, sourceSessionId: source, registrationKey, requestFingerprint: fingerprint,
        messageId: `assistant-reminder:${id}`, ...value, revision: 1, state: "scheduled", failures: 0, createdAt: now, updatedAt: now };
      await this.save([...this.rows!, row], assertCurrent); return structuredClone(row);
    });
  }
  change(source: string, id: string, revision: number, input: { action: "update" | "cancel"; text?: string; dueAt?: string; recurrence?: AssistantReminderRecurrence | null }, assertCurrent?: () => void) {
    return this.serial(async () => {
      await this.load(); assertCurrent?.();
      const rows = structuredClone(this.rows!), row = rows.find(r => r.id === id && r.sourceSessionId === source);
      if (!row) throw Error("Reminder not found");
      if (input.action === "cancel" && row.state === "cancelled") return structuredClone(row);
      if (row.revision !== revision) throw Error("Reminder changed; refresh before editing");
      const recovering = row.state === "failed";
      const previousSeries = row.seriesId && !hasReminderSuccessor(rows, row) ? row.seriesId : undefined;
      const previousDueAt = row.dueAt;
      if (recovering && row.reportTarget && input.action !== "cancel") throw Error("Report reminders require explicit acknowledgement");
      if (row.state !== "scheduled" && !recovering) throw Error("Only a pending reminder can be changed or cancelled");
      if ((recovering || row.deliveryStartedAt !== undefined) && input.action === "update") {
        // A lost append reply may already have committed this message. Retry its identity, not new content.
        if (!input.dueAt || (input.text !== undefined && input.text !== row.text) || input.recurrence !== undefined) throw Error("Failed reminders can only be retried at a new time or cancelled");
        if (rows.filter(r => r.sourceSessionId === source && ["scheduled", "delivering"].includes(r.state)).length >= 100) throw Error("Too many active reminders");
      }
      if (input.action === "update") {
        if (input.recurrence !== undefined) {
          if (row.reportTarget && input.recurrence !== null) throw Error("Scheduled progress reports cannot be recurring");
          if (input.recurrence === null) {
            delete row.recurrence;
            delete row.seriesId;
          }
          else {
            const normalized = normalizeRecurrence(input.recurrence);
            if (!normalized) throw Error("Invalid reminder recurrence");
            row.recurrence = normalized;
            row.seriesId ??= row.id;
          }
        }
        Object.assign(row, this.normalize({ text: input.text ?? row.text, dueAt: input.dueAt ?? new Date(row.dueAt).toISOString() }));
        if (recovering) {
          row.deliveryDueAt ??= previousDueAt; row.state = "scheduled"; row.failures = 0; delete row.retryAt;
        }
      }
      else if (input.action === "cancel") row.state = "cancelled";
      else throw Error("Unknown reminder operation");
      if (previousSeries) { await this.ports.beforeSeriesEdit?.(previousSeries, assertCurrent); assertCurrent?.(); }
      row.revision++; row.updatedAt = this.ports.now(); await this.save(rows, assertCurrent); return structuredClone(row);
    });
  }
  private canScheduleNextOccurrence(rows: AssistantReminder[], row: AssistantReminder): boolean {
    if (!row.recurrence || row.reportTarget || row.successorPruned) return false;
    if (this.ports.isActiveOwner && !this.ports.isActiveOwner(row.sourceSessionId)) return false;
    if (hasReminderSuccessor(rows, row)) return true;
    // Once this row transitions out of delivering into delivered/failed, it frees 1 active slot.
    const remainingActive = rows.filter(r => r.id !== row.id && r.sourceSessionId === row.sourceSessionId && ["scheduled", "delivering"].includes(r.state)).length;
    return remainingActive < 100;
  }
  private scheduleNextOccurrence(rows: AssistantReminder[], row: AssistantReminder, at: number): boolean {
    if (!row.recurrence || row.reportTarget || row.successorPruned) return false;
    if (this.ports.isActiveOwner && !this.ports.isActiveOwner(row.sourceSessionId)) return false;
    const nextKey = `recurrence:${row.id}`;
    if (hasReminderSuccessor(rows, row)) return true;
    const activeCount = rows.filter(r => r.sourceSessionId === row.sourceSessionId && ["scheduled", "delivering"].includes(r.state)).length;
    if (activeCount >= 100) return false;
    // Preserve monthly anchor days (29/30/31) so short months like Feb never permanently drift the day.
    let carriedRecurrence: AssistantReminderRecurrence = row.recurrence;
    const rule = toRecurrenceRule(row.recurrence);
    if (rule.frequency === "monthly" && !rule.monthDays?.length) {
      const anchorDay = new Date(row.dueAt).getDate();
      if (anchorDay >= 29) {
        carriedRecurrence = {
          frequency: "monthly",
          ...(rule.interval && rule.interval > 1 ? { interval: rule.interval } : {}),
          monthDays: [anchorDay],
        };
      }
    }
    const nextDue = nextRecurringDueAt(row.dueAt, carriedRecurrence, at);
    const nextId = randomUUID();
    const nextFingerprint = createHash("sha256").update(JSON.stringify({ text: row.text, dueAt: new Date(nextDue).toISOString(), recurrence: carriedRecurrence })).digest("hex");
    rows.push({
      id: nextId,
      seriesId: row.seriesId ?? row.id,
      sourceSessionId: row.sourceSessionId,
      registrationKey: nextKey,
      requestFingerprint: nextFingerprint,
      messageId: `assistant-reminder:${nextId}`,
      recurrence: carriedRecurrence,
      text: row.text,
      dueAt: nextDue,
      revision: 1,
      state: "scheduled",
      failures: 0,
      createdAt: at,
      updatedAt: at,
    });
    return true;
  }
  private pruneSettled(rows: AssistantReminder[]): AssistantReminder[] {
    const MAX_SETTLED = 300;
    const settled = rows.filter(r => r.state === "delivered" || r.state === "cancelled");
    if (settled.length <= MAX_SETTLED) return rows;
    const dropIds = new Set(
      [...settled]
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, settled.length - MAX_SETTLED)
        .map(r => r.id),
    );
    // A failed predecessor can outlive a cancelled or delivered successor.
    // Retain proof of the link in the same save that removes the child.
    const retained = rows.filter(row => !dropIds.has(row.id));
    const parents = new Map(retained.map(row => [row.id, row]));
    for (const child of settled) {
      if (!dropIds.has(child.id) || !child.registrationKey.startsWith("recurrence:")) continue;
      const parent = parents.get(child.registrationKey.slice("recurrence:".length));
      if (parent?.recurrence && parent.sourceSessionId === child.sourceSessionId) parent.successorPruned = true;
    }
    return retained;
  }
  tick() {
    return this.serial(async () => {
      await this.load();
      // Repair older failed or cap-blocked delivered recurring series for the active owner only;
      // never revive retired assistant sessions' reminders.
      const recovered = structuredClone(this.rows!);
      for (const row of [...recovered]) {
        if (row.state === "failed" || row.state === "delivered") {
          this.scheduleNextOccurrence(recovered, row, this.ports.now());
        }
      }
      if (recovered.length !== this.rows!.length) await this.save(recovered);
      for (const id of this.rows!.filter(r =>
        (!this.ports.isActiveOwner || this.ports.isActiveOwner(r.sourceSessionId)) &&
        ((r.state === "scheduled" && r.dueAt <= this.ports.now()) || (r.state === "delivering" && (r.retryAt ?? 0) <= this.ports.now()))
      ).map(r => r.id)) {
        let rows = structuredClone(this.rows!), row = rows.find(r => r.id === id)!;
        // Commit delivery intent before calling the idempotent message sink.
        if (row.state === "scheduled") {
          row.state = "delivering"; row.revision++; row.deliveryStartedAt ??= this.ports.now(); row.deliveryDueAt ??= row.dueAt; row.updatedAt = this.ports.now();
          await this.save(rows);
        }
        try {
          if (row.reportTarget && row.reportContent === undefined) {
            if (!this.ports.prepareReport) throw Error("Progress reporting unavailable");
            const content = await this.ports.prepareReport(structuredClone(row));
            if (typeof content !== "string" || !content.trim() || content.length > 6000) throw Error("Invalid report snapshot");
            rows = structuredClone(this.rows!); row = rows.find(r => r.id === id)!;
            row.reportContent = content; row.reportObservedAt = this.ports.now(); row.updatedAt = this.ports.now();
            await this.save(rows);
          }
          const delivery = structuredClone(row);
          delivery.dueAt = row.deliveryDueAt ?? row.dueAt;
          const nextScheduled = this.canScheduleNextOccurrence(this.rows!, row);
          await this.ports.deliver(delivery, { nextScheduled });
        }
        catch (error) {
          try { this.ports.log?.(error); } catch { /* Diagnostics cannot prevent durable retry settlement. */ }
          rows = structuredClone(this.rows!); row = rows.find(r => r.id === id)!;
          row.failures++; row.updatedAt = this.ports.now();
          if (row.failures >= 5) {
            row.state = "failed"; delete row.retryAt;
            this.scheduleNextOccurrence(rows, row, this.ports.now());
          }
          else row.retryAt = this.ports.now() + Math.min(15 * 60_000, 30_000 * 2 ** (row.failures - 1));
          await this.save(rows); continue;
        }
        rows = structuredClone(this.rows!); row = rows.find(r => r.id === id)!;
        const settledAt = this.ports.now();
        row.state = "delivered"; row.deliveredAt = settledAt; row.updatedAt = settledAt; delete row.retryAt;
        this.scheduleNextOccurrence(rows, row, settledAt);
        await this.save(this.pruneSettled(rows));
      }
    });
  }
}
