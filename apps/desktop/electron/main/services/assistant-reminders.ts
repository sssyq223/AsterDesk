import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AssistantReminder, AssistantReminderInput, AssistantReminderCommand } from "@asterdesk/shared";

function validReportTarget(value: unknown): value is NonNullable<AssistantReminderInput["reportTarget"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  return Object.keys(target).length === 2 && ["sessionId", "messageId"].every(key => typeof target[key] === "string" && (target[key] as string).trim().length > 0 && (target[key] as string).length <= 200);
}

export function parseReminderCommand(raw: unknown): AssistantReminderCommand {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid reminder command");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !["action", "text", "dueAt", "id", "revision", "reportTarget"].includes(key))) throw Error("Reminder commands accept only text, time and reminder identity");
  if (typeof value.action !== "string" || !["list", "create", "update", "cancel"].includes(value.action)) throw Error("Invalid reminder action");
  for (const key of ["text", "dueAt", "id"]) if (value[key] !== undefined && typeof value[key] !== "string") throw Error("Invalid reminder field: " + key);
  if (value.action === "create" && (typeof value.text !== "string" || typeof value.dueAt !== "string")) throw Error("Reminder text and time required");
  if (["update", "cancel"].includes(value.action) && (typeof value.id !== "string" || !value.id || !Number.isInteger(value.revision) || (value.revision as number) < 1)) throw Error("Reminder ID and current revision required");
  if (value.reportTarget !== undefined && (value.action !== "create" || !validReportTarget(value.reportTarget))) throw Error("Report target requires a session and task receipt, and can only be set on create");
  return value as AssistantReminderCommand;
}

/** Local, model-free one-shot reminders. Never executes user-supplied actions. */
export class AssistantReminders {
  private tail: Promise<unknown> = Promise.resolve();
  private rows: AssistantReminder[] | undefined;
  private readonly ports: {
    path: string; now: () => number;
    deliver: (reminder: AssistantReminder) => Promise<void>;
    prepareReport?: (reminder: AssistantReminder) => Promise<string>;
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
        typeof r.text !== "string" || !r.text.trim() || r.text.length > 2000 || !r.sourceSessionId || !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt) || !Number.isFinite(r.dueAt) || (r.reportTarget !== undefined && !validReportTarget(r.reportTarget)) || (r.reportContent !== undefined && (!r.reportTarget || typeof r.reportContent !== "string" || !r.reportContent || r.reportContent.length > 6000 || !Number.isFinite(r.reportObservedAt))) || !Number.isInteger(r.revision) || r.revision < 1 ||
        !["scheduled", "delivering", "delivered", "cancelled", "failed"].includes(r.state) ||
        !Number.isInteger(r.failures) || r.failures < 0 || r.failures > 5 || typeof r.registrationKey !== "string" || !r.registrationKey ||
        typeof r.requestFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(r.requestFingerprint) || r.messageId !== `assistant-reminder:${r.id}` ||
        (r.deliveryStartedAt !== undefined && !Number.isFinite(r.deliveryStartedAt)) ||
        (r.deliveredAt !== undefined && !Number.isFinite(r.deliveredAt)) ||
        (["delivering", "delivered", "failed"].includes(r.state) && !Number.isFinite(r.deliveryStartedAt)) ||
        (r.retryAt !== undefined && !Number.isFinite(r.retryAt)))) throw Error("Invalid reminder ledger; recovery required");
      if (new Set(data.reminders.map((r: AssistantReminder) => r.id)).size !== data.reminders.length) throw Error("Duplicate reminder IDs");
      if (new Set(data.reminders.map((r: AssistantReminder) => JSON.stringify([r.sourceSessionId, r.registrationKey]))).size !== data.reminders.length) throw Error("Duplicate reminder registration identities");
      this.rows = data.reminders;
    } catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") this.rows = []; else throw error; }
  }
  private async save(rows: AssistantReminder[]) {
    await mkdir(dirname(this.ports.path), { recursive: true });
    const tmp = `${this.ports.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(tmp, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ version: 1, reminders: rows })); await file.sync(); }
      finally { await file.close(); }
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
  create(source: string, registrationKey: string, input: AssistantReminderInput) {
    return this.serial(async () => {
      await this.load();
      if (typeof source !== "string" || !source || typeof registrationKey !== "string" || !registrationKey || registrationKey.length > 256) throw Error("Reminder registration identity required");
      // Check retries before validating future time: a lost registration reply may be retried after its deadline.
      const fingerprint = createHash("sha256").update(JSON.stringify({ text: input.text, dueAt: input.dueAt, ...(input.reportTarget ? { reportTarget: { sessionId: input.reportTarget.sessionId, messageId: input.reportTarget.messageId } } : {}) })).digest("hex");
      const prior = this.rows!.find(r => r.sourceSessionId === source && r.registrationKey === registrationKey);
      if (prior) { if (prior.requestFingerprint !== fingerprint) throw Error("Registration ID already used for different reminder"); return structuredClone(prior); }
      if (input.reportTarget !== undefined && !validReportTarget(input.reportTarget)) throw Error("Invalid report target");
      const value = this.normalize(input);
      if (this.rows!.filter(r => r.sourceSessionId === source && ["scheduled", "delivering"].includes(r.state)).length >= 100) throw Error("Too many active reminders");
      const id = randomUUID(), now = this.ports.now();
      const row: AssistantReminder = { ...(input.reportTarget ? { reportTarget: structuredClone(input.reportTarget) } : {}), id, sourceSessionId: source, registrationKey, requestFingerprint: fingerprint,
        messageId: `assistant-reminder:${id}`, ...value, revision: 1, state: "scheduled", failures: 0, createdAt: now, updatedAt: now };
      await this.save([...this.rows!, row]); return structuredClone(row);
    });
  }
  change(source: string, id: string, revision: number, input: { action: "update" | "cancel"; text?: string; dueAt?: string }) {
    return this.serial(async () => {
      await this.load(); const rows = structuredClone(this.rows!), row = rows.find(r => r.id === id && r.sourceSessionId === source);
      if (!row) throw Error("Reminder not found");
      if (input.action === "cancel" && row.state === "cancelled") return structuredClone(row);
      if (row.revision !== revision) throw Error("Reminder changed; refresh before editing");
      if (row.state !== "scheduled") throw Error("Only a pending reminder can be changed or cancelled");
      if (input.action === "update") Object.assign(row, this.normalize({ text: input.text ?? row.text, dueAt: input.dueAt ?? new Date(row.dueAt).toISOString() }));
      else if (input.action === "cancel") row.state = "cancelled";
      else throw Error("Unknown reminder operation");
      row.revision++; row.updatedAt = this.ports.now(); await this.save(rows); return structuredClone(row);
    });
  }
  tick() {
    return this.serial(async () => {
      await this.load();
      for (const id of this.rows!.filter(r => (r.state === "scheduled" && r.dueAt <= this.ports.now()) || (r.state === "delivering" && (r.retryAt ?? 0) <= this.ports.now())).map(r => r.id)) {
        let rows = structuredClone(this.rows!), row = rows.find(r => r.id === id)!;
        // Commit delivery intent before calling the idempotent message sink.
        if (row.state === "scheduled") {
          row.state = "delivering"; row.revision++; row.deliveryStartedAt = this.ports.now(); row.updatedAt = this.ports.now();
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
          await this.ports.deliver(structuredClone(row));
        }
        catch (error) {
          try { this.ports.log?.(error); } catch { /* Diagnostics cannot prevent durable retry settlement. */ }
          rows = structuredClone(this.rows!); row = rows.find(r => r.id === id)!;
          row.failures++; row.updatedAt = this.ports.now();
          if (row.failures >= 5) row.state = "failed";
          else row.retryAt = this.ports.now() + Math.min(15 * 60_000, 30_000 * 2 ** (row.failures - 1));
          await this.save(rows); continue;
        }
        rows = structuredClone(this.rows!); row = rows.find(r => r.id === id)!;
        row.state = "delivered"; row.deliveredAt = this.ports.now(); row.updatedAt = this.ports.now(); delete row.retryAt;
        await this.save(rows);
      }
    });
  }
}
