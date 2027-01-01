import type { AssistantReminder, AssistantReminderCommand, AssistantReminderRecurrence, UiMessage } from "@asterdesk/shared";
import type { WakeContext } from "./assistant-wake-schedule";
import { nextRecurringDueAt, normalizeRecurrence } from "./assistant-reminders";

type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Receipt = { seq: number; messageId: string; turnId: string; ownerOrigin: string; createdAt: number };
const refusal = () => Error("Explicit current owner reminder request required. Copy the entire latest owner command into ownerRequest; use e.g. '21点提醒我提交报销' or '把提交报销的提醒改到明天21点'; reports require e.g. '1分钟后汇报项目进展' or '把项目进展的汇报改到明天21点'. Unsupported/ambiguous requests must be clarified in chat or entered manually in the reminder UI. Model-initiated check-ins belong to native idle chat, never an alarm, memory or worker fallback.");
const tidy = (text: string) => text.trim().replace(/[。.!！]$/, "");
const validContext = (c: WakeContext) => c && Number.isSafeInteger(c.ownerSeq) && c.ownerSeq > 0 && Number.isSafeInteger(c.latestOwnerSeq) && c.latestOwnerSeq >= c.ownerSeq && typeof c.historyRevision === "string" && !!c.historyRevision && Array.isArray(c.messages);
const sameContext = (a: WakeContext, b: WakeContext) => validContext(b) && a.ownerSeq === b.ownerSeq && a.latestOwnerSeq === b.latestOwnerSeq && a.historyRevision === b.historyRevision;

/** A deliberately narrow command grammar, not natural-language intent inference. */
function command(request: string, at: number) {
  if (request.length > 512 || /[\r\n<>`"“”‘’]/u.test(request)) throw refusal();
  const source = tidy(request);
  const edit = /^(?:请)?把(.{1,512})的(提醒|汇报)改到(.+)$/u.exec(source);
  const create = /^(?:请)?(.+?)提醒我(.{1,512})$/u.exec(source);
  const english = /^remind me (in \d+ minutes?|(?:today |tomorrow )?at .+?|every day at .+?) to (.{1,512})$/iu.exec(source);
  const report = /^(?:请)?(.+?)汇报(.{1,512})$/u.exec(source);
  if (!edit && !create && !english && !report) throw refusal();
  const isReport = edit ? edit[2] === "汇报" : !create && !english && !!report;
  const text = tidy(edit ? edit[1] : (create ?? english ?? report)![2]);
  if (!/^[\p{L}\p{N} ._+\-/]{1,512}$/u.test(text) || /如果|要是|可能|也许|是否|比如|例如|不用|不必|别再|取消/u.test(text)) throw refusal();
  let time = edit ? edit[3] : (create ?? english ?? report)![1];
  time = time.replace(/^tomorrow at /iu, "明天").replace(/^today at /iu, "今天").replace(/^every day at /iu, "每天").replace(/^at /iu, "").replace(/^in (\d+) minutes?$/iu, "$1分钟后");
  let recurrence: AssistantReminderRecurrence | undefined;
  const weekly = /^每周([一二三四五六日天、,和]+)(.+)$/u.exec(time);
  const monthly = /^每月(\d{1,2}(?:[、,和]\d{1,2})*)[日号](.+)$/u.exec(time);
  if (time.startsWith("每天")) { recurrence = "daily"; time = time.slice(2); }
  else if (weekly) {
    const weekdays = [...weekly[1].replace(/[、,和]/gu, "")].map(day => "一二三四五六日".indexOf(day === "天" ? "日" : day) + 1);
    recurrence = normalizeRecurrence({ frequency: "weekly", weekdays }); time = weekly[2];
  } else if (monthly) {
    recurrence = normalizeRecurrence({ frequency: "monthly", monthDays: monthly[1].split(/[、,和]/u).map(Number) }); time = monthly[2];
  }
  if ((weekly || monthly) && !recurrence) throw refusal();
  const relative = /^(\d{1,6})(分钟|小时)后$/u.exec(time);
  if (relative) {
    if (recurrence || +relative[1] < 1) throw refusal();
    return { action: edit ? "update" : "create", text, report: isReport, dueAt: at + +relative[1] * (relative[2] === "分钟" ? 60_000 : 3600_000), recurrence, tolerance: 1000 };
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/u.exec(time);
  if (iso) {
    const [, y, m, d, h, min, sec = "0"] = iso;
    const dueAt = Date.parse(time);
    if (recurrence || +m < 1 || +m > 12 || +d < 1 || +d > new Date(Date.UTC(+y, +m, 0)).getUTCDate() || +h > 23 || +min > 59 || +sec > 59 || !Number.isFinite(dueAt) || dueAt <= at) throw refusal();
    return { action: edit ? "update" : "create", text, report: isReport, dueAt, recurrence, tolerance: 0 };
  }
  // Local wall-clock times are anchored to Host receipt, not a later retry.
  const match = /^(今天|明天|后天)?(?:(上午|下午|晚上))?(\d{1,2})(?:点(?:(\d{1,2})分?|(半))?|[:：](\d{2}))$/u.exec(time);
  if (!match || (recurrence && match[1])) throw refusal();
  let hour = +match[3];
  const minute = +(match[4] ?? match[6] ?? (match[5] ? 30 : 0));
  if (hour > 23 || minute > 59 || (match[2] && (hour < 1 || hour > 12))) throw refusal();
  if (match[2] === "上午") hour %= 12;
  if (match[2] === "下午" || match[2] === "晚上") hour = hour % 12 + 12;
  const due = new Date(at);
  due.setDate(due.getDate() + (match[1] === "明天" ? 1 : match[1] === "后天" ? 2 : 0));
  due.setHours(hour, minute, 0, 0);
  if (due.getHours() !== hour || due.getMinutes() !== minute) throw refusal();
  let dueAt = due.getTime();
  if (recurrence === "daily" && dueAt <= at) dueAt = nextRecurringDueAt(dueAt, recurrence, at);
  else if (recurrence && recurrence !== "daily") {
    const beforeToday = new Date(due); beforeToday.setDate(beforeToday.getDate() - 1);
    dueAt = nextRecurringDueAt(beforeToday.getTime(), recurrence, at);
  }
  // Bare past times are ambiguous; never silently roll them into tomorrow.
  if (dueAt <= at) throw refusal();
  return { action: edit ? "update" : "create", text, report: isReport, dueAt, recurrence, tolerance: 0 };
}

type OwnerPorts = { host: Host; sessionId: string; turnId: string | undefined; now: number; assertCurrent(): void };

/** Role=user alone is never authority; read the active turn's original receipt. */
async function ownerEvidence(p: OwnerPorts) {
  if (!p.turnId) return;
  const read = () => p.host.call<WakeContext>("session.wakeContext", { sessionId: p.sessionId });
  const context = await read(); p.assertCurrent();
  if (!validContext(context)) return;
  const latest = context.messages.findLast(m => m.role === "user");
  if (!latest || latest.status !== "complete" || latest.displayTruncated || latest.sessionMessage || latest.command || latest.attachments?.length) return;
  const page = await p.host.call<{ inputs: Receipt[] }>("session.listOwnerInputs", { sessionId: p.sessionId, afterSeq: context.ownerSeq - 1, limit: 1 });
  p.assertCurrent();
  const receipt = page?.inputs?.[0];
  if (!receipt || receipt.seq !== context.ownerSeq || receipt.messageId !== latest.id || receipt.turnId !== p.turnId ||
      !["desktop-owner", "remote-owner"].includes(receipt.ownerOrigin) || !Number.isSafeInteger(receipt.createdAt) || receipt.createdAt > p.now) return;
  const original = await p.host.call<{ message?: UiMessage }>("session.getMessage", { id: p.sessionId, messageId: receipt.messageId });
  p.assertCurrent();
  if (!original.message || original.message.id !== latest.id || original.message.role !== "user" || original.message.content !== latest.content || original.message.displayTruncated) return;
  return { receipt, message: original.message, async recheck() {
    const current = await read(); p.assertCurrent();
    if (!sameContext(context, current)) throw Error("Stale owner reminder request; read the latest owner input before retrying");
  } };
}

/** Clock remains available without evidence; only a verified active turn gets an anchor. */
export async function readReminderOwnerTime(p: OwnerPorts) {
  const evidence = await ownerEvidence(p);
  if (!evidence) return;
  await evidence.recheck();
  return new Date(evidence.receipt.createdAt).toISOString();
}

export async function verifyReminderIntent(p: OwnerPorts & {
  ownerRequest: unknown; input: AssistantReminderCommand; rows: AssistantReminder[];
}) {
  if (typeof p.ownerRequest !== "string" || !p.ownerRequest.trim() || p.ownerRequest.length > 512) throw refusal();
  const evidence = await ownerEvidence(p);
  if (!evidence || evidence.message.content.trim() !== p.ownerRequest.trim()) throw refusal();
  const { receipt } = evidence;
  const intent = command(p.ownerRequest.trim(), receipt.createdAt);
  const input = p.input;
  const row = input.action === "update" ? p.rows.find(r => r.id === input.id) : undefined;
  const time = input.dueAt === undefined ? row?.dueAt : Date.parse(input.dueAt);
  const recurrence = input.recurrence === undefined ? row?.recurrence : input.recurrence;
  if (input.action !== intent.action || (input.text ?? row?.text) !== intent.text || time === undefined || !Number.isFinite(time) || Math.abs(time - intent.dueAt) > intent.tolerance ||
      JSON.stringify(normalizeRecurrence(recurrence)) !== JSON.stringify(intent.recurrence) || Boolean(input.reportTarget ?? row?.reportTarget) !== intent.report ||
      (input.action === "update" && (!row || row.text !== intent.text || p.rows.filter(r => r.text === intent.text && Boolean(r.reportTarget) === intent.report && ["scheduled", "failed"].includes(r.state)).length !== 1))) throw refusal();
  return {
    // One owner command is one registration, regardless of new model call IDs.
    key: `owner-reminder:${receipt.seq}:${receipt.messageId}`,
    recheck: evidence.recheck,
  };
}
