import { useEffect, useMemo, useRef, useState } from "react";
import type { RemoteAssistantChat, RemoteAssistantCommand } from "@asterdesk/shared";
import type { AssistantMemoryTag } from "@asterdesk/chat-ui/assistant-memory";
import {
  extractAssistantQuickReplies,
  formatSnoozeTimeLabel,
  parseDeliveredReminderMessage,
  SNOOZE_PRESETS,
} from "@asterdesk/chat-ui/assistant-reminder";
import { isHistoricalWork, assistantReceiptState, assistantWorkMeta, assistantWorkTitle, type AssistantWorkLink } from "@asterdesk/chat-ui/assistant-work";
import { ProposalCard } from "./assistant";

type Receipt = RemoteAssistantChat["receipts"][number];
type Proposal = RemoteAssistantChat["proposals"][number];
export type ChatAccess = {
  selection: number;
  read(ids: string[]): Promise<RemoteAssistantChat>;
  command(input: RemoteAssistantCommand): Promise<void>;
  send?(text: string): Promise<boolean>;
  openProfile?(): void;
  open(id: string): void;
  session(id: string): { title?: string; modelId?: string } | undefined;
};

const CHECKIN_STORAGE_KEY = "asterdesk.assistant.reminderCheckins.v1";
const MAX_STORED_CHECKINS = 400;
type CheckInLedger = {
  doneKeys: Record<string, { text: string; checkedAt: number }>;
  countsByText: Record<string, number>;
};
function normalizeReminderKeyText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}
function readCheckInLedger(): CheckInLedger {
  try {
    const raw = globalThis.localStorage?.getItem(CHECKIN_STORAGE_KEY);
    if (!raw) return { doneKeys: {}, countsByText: {} };
    const parsed = JSON.parse(raw) as Partial<CheckInLedger>;
    const doneKeys: CheckInLedger["doneKeys"] = {};
    const countsByText: CheckInLedger["countsByText"] = {};
    if (parsed?.doneKeys && typeof parsed.doneKeys === "object") {
      for (const [k, v] of Object.entries(parsed.doneKeys)) {
        if (k && v && typeof v.text === "string" && typeof v.checkedAt === "number") {
          doneKeys[k] = { text: v.text, checkedAt: v.checkedAt };
        }
      }
    }
    if (parsed?.countsByText && typeof parsed.countsByText === "object") {
      for (const [k, v] of Object.entries(parsed.countsByText)) {
        if (k && typeof v === "number" && Number.isFinite(v) && v > 0) {
          countsByText[k] = Math.floor(v);
        }
      }
    }
    return { doneKeys, countsByText };
  } catch {
    return { doneKeys: {}, countsByText: {} };
  }
}
function toggleCheckIn(entryKey: string, text: string): { checked: boolean; count: number } {
  const ledger = readCheckInLedger();
  const normalized = normalizeReminderKeyText(text);
  const doneKeys = { ...ledger.doneKeys };
  const countsByText = { ...ledger.countsByText };
  const wasChecked = Boolean(doneKeys[entryKey]);
  if (wasChecked) {
    delete doneKeys[entryKey];
    if (normalized) {
      const next = Math.max(0, (countsByText[normalized] ?? 1) - 1);
      if (next > 0) countsByText[normalized] = next;
      else delete countsByText[normalized];
    }
  } else {
    doneKeys[entryKey] = { text: normalized, checkedAt: Date.now() };
    if (normalized) countsByText[normalized] = (countsByText[normalized] ?? 0) + 1;
  }
  const entries = Object.entries(doneKeys);
  const bounded = entries.length > MAX_STORED_CHECKINS ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_CHECKINS)) : doneKeys;
  try { globalThis.localStorage?.setItem(CHECKIN_STORAGE_KEY, JSON.stringify({ doneKeys: bounded, countsByText })); } catch {}
  return { checked: !wasChecked, count: normalized ? countsByText[normalized] ?? 0 : 0 };
}

export function AssistantReminderBubbleActions({
  messageId, content, access,
}: {
  messageId: string; content: string; access?: ChatAccess;
}) {
  const parsed = useMemo(() => parseDeliveredReminderMessage(content), [content]);
  const [checkState, setCheckState] = useState(() => {
    if (!parsed) return { checked: false, count: 0 };
    const ledger = readCheckInLedger();
    const normalized = normalizeReminderKeyText(parsed.text);
    return { checked: Boolean(ledger.doneKeys[messageId]), count: normalized ? ledger.countsByText[normalized] ?? 0 : 0 };
  });
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState("");
  const [errorNote, setErrorNote] = useState("");
  if (!parsed) return null;

  async function snooze(delayMs: number) {
    if (!access || busy || !parsed) return;
    setBusy(true);
    setErrorNote("");
    try {
      const targetMs = Date.now() + delayMs;
      const requestId = "mobile-snooze-" + crypto.getRandomValues(new Uint32Array(4)).join("-");
      await access.command({ action: "createReminder", requestId, text: parsed.text, dueAt: new Date(targetMs).toISOString() });
      setStatusNote(`已延后至 ${formatSnoozeTimeLabel(targetMs)}`);
    } catch {
      setErrorNote("延后失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  const checkLabel = checkState.checked
    ? (parsed.isRecurring || checkState.count > 1) && checkState.count > 0
      ? `✓ 已打卡 · 累计 ${checkState.count} 次`
      : "✓ 已打卡"
    : "已完成打卡";

  return <div className="assistant-bubble-actions" role="group" aria-label="提醒快捷操作">
    {SNOOZE_PRESETS.map(preset => (
      <button key={preset.delayMs} type="button" className="assistant-action-chip" disabled={!access || busy}
        onClick={() => void snooze(preset.delayMs)}>
        {preset.label}
      </button>
    ))}
    <button type="button" className={`assistant-action-chip${checkState.checked ? " is-checked" : ""}`}
      aria-pressed={checkState.checked}
      onClick={() => setCheckState(toggleCheckIn(messageId, parsed.text))}>
      {checkLabel}
    </button>
    {statusNote && <span className="assistant-action-note">{statusNote}</span>}
    {errorNote && <span className="assistant-action-error" role="alert">{errorNote}</span>}
  </div>;
}

export function AssistantQuickReplyBar({
  messageId, content, access,
}: {
  messageId: string; content: string; access?: ChatAccess;
}) {
  const [sentForId, setSentForId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const suggestions = useMemo(() => extractAssistantQuickReplies(content), [content]);
  if (!suggestions.length || !access?.send || sentForId === messageId) return null;

  async function select(label: string) {
    if (sending || !access?.send) return;
    setSending(true);
    try {
      const accepted = await access.send(label);
      if (accepted) setSentForId(messageId);
    } finally {
      setSending(false);
    }
  }

  return <div className="assistant-quick-replies" role="group" aria-label="快捷回复">
    {suggestions.map(label => (
      <button key={label} type="button" className="assistant-action-chip" disabled={sending}
        onClick={() => void select(label)}>
        {label}
      </button>
    ))}
  </div>;
}

function MemoryTagItem({ tag, access }: { tag: AssistantMemoryTag; access?: ChatAccess }) {
  const [undone, setUndone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const prefix = undone
    ? "已撤销记忆"
    : tag.operation === "pending"
      ? "待确认记忆"
      : tag.operation === "updated"
        ? "已更新记忆"
        : "已记住";

  async function toggleUndo() {
    if (!tag.id || !access || busy) return;
    setBusy(true);
    setError("");
    try {
      await access.command({
        action: undone ? "restoreMemory" : "forgetMemory",
        id: tag.id,
        scope: tag.scope,
        ...(tag.date ? { date: tag.date } : {}),
      });
      setUndone(!undone);
    } catch {
      setError(undone ? "恢复失败" : "撤销失败");
    } finally {
      setBusy(false);
    }
  }

  return <div className="assistant-memory-tag" data-undone={undone ? "true" : undefined}>
    <span className="assistant-memory-tag-text">{prefix}：{tag.title}</span>
    {access?.openProfile && <>
      <span className="assistant-memory-tag-sep" aria-hidden="true">·</span>
      <button type="button" className="assistant-memory-tag-link" onClick={() => access.openProfile?.()}>查看</button>
    </>}
    {tag.id && tag.operation !== "pending" && access && <>
      <span className="assistant-memory-tag-sep" aria-hidden="true">/</span>
      <button type="button" className="assistant-memory-tag-link" disabled={busy} onClick={() => void toggleUndo()}>
        {undone ? "恢复" : "撤销"}
      </button>
    </>}
    {error && <span className="assistant-action-error" role="alert">{error}</span>}
  </div>;
}

export function AssistantMemorySavedTags({ tags, access }: { tags?: readonly AssistantMemoryTag[]; access?: ChatAccess }) {
  if (!tags?.length) return null;
  return <div className="assistant-memory-tags" role="status" aria-label="本轮记忆写入">
    {tags.map(tag => <MemoryTagItem key={tag.key} tag={tag} access={access} />)}
  </div>;
}
const labels = {
  waiting_permission: "待审批", retrying: "重试中", running: "进行中", queued: "排队中", returned: "已反馈", paused: "已暂停",
  interrupted: "已中断", failed: "失败", cancelled: "已取消",
};

export function historicalReceipt(link: AssistantWorkLink, receipt?: Receipt) {
  if (link.keepCompleted) return undefined;
  return receipt?.sessionId === link.sessionId && isHistoricalWork(assistantReceiptState(receipt.status, receipt.paused))
    ? receipt : undefined;
}

// The transcript owns live receipts. Only the mounted task page hosts their history.
type HistorySlot = { element: HTMLElement; open(id: string): void };
let historySlot: HistorySlot | null = null;
const listeners = new Set<() => void>();
export function mountHistorySlot(element: HTMLElement, open: HistorySlot["open"]) {
  historySlot = { element, open };
  listeners.forEach(listener => listener());
  return () => {
    if (historySlot?.element !== element) return;
    historySlot = null;
    listeners.forEach(listener => listener());
  };
}
export function subscribeHistorySlot(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const getHistorySlot = () => historySlot;

export function WorkHistory({ records, access }: {
  records: { link: AssistantWorkLink; receipt: Receipt }[]; access?: ChatAccess;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const close = () => setOpen(false);
    document.addEventListener("asterdesk:viewchange", close);
    return () => document.removeEventListener("asterdesk:viewchange", close);
  }, []);
  return <>
    <button type="button" className="work-history-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      委派记录 · {records.length}
    </button>
    {open && <dialog className="work-history" aria-label="委派记录" onClose={() => setOpen(false)}
      ref={node => { if (node && !node.open) node.showModal(); }}>
      <header><strong>委派记录</strong><form method="dialog"><button className="work-history-close">关闭</button></form></header>
      {records.slice().reverse().map(({ link, receipt }) =>
        <WorkCard key={link.messageId} link={link} receipt={receipt} access={access} pending={false} />)}
    </dialog>}
  </>;
}

export function WorkCard({ link, access, receipt, pending }: {
  link: AssistantWorkLink; access?: ChatAccess; receipt?: Receipt; pending: boolean;
}) {
  const session = access?.session(link.sessionId);
  const valid = receipt?.sessionId === link.sessionId ? receipt : undefined;
  const title = assistantWorkTitle(link, valid?.title, session?.title);
  const meta = assistantWorkMeta(title, session);
  const state = valid
    ? valid.waitingPermission ? "waiting_permission"
      : valid.retrying ? "retrying"
      : assistantReceiptState(valid.status, valid.paused)
    : undefined;
  return <button type="button" className="assistant-work-card" disabled={!valid || !access}
    onClick={() => access?.open(link.sessionId)}>
    <span className="work-copy"><strong>{title}</strong>{meta && <small>{meta}</small>}</span>
    <span className="work-status" data-state={state}>{state ? labels[state] : pending ? "读取中" : "状态不可用"}</span>
    {valid && <span aria-hidden="true">›</span>}
  </button>;
}

export function useAssistantCards(access: ChatAccess | undefined, ids: string[], active: boolean) {
  const api = useRef(access);
  api.current = access;
  const [data, setData] = useState<{ receipts: Map<string, Receipt>; proposals: Proposal[] }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [revision, reload] = useState(0);
  const submitting = useRef(false);
  const key = JSON.stringify(ids);
  const enabled = Boolean(access);
  useEffect(() => {
    if (!enabled) { setData(undefined); return; }
    const requested: string[] = JSON.parse(key);
    const settled = new Map<string, Receipt>();
    let disposed = false;
    let reading = false;
    let timer: number;
    const visible = () => !disposed && !document.hidden && document.body.dataset.view === "chat";
    async function refresh() {
      if (reading || !visible() || !api.current || submitting.current) return;
      reading = true;
      window.clearTimeout(timer);
      const receipts = new Map(settled);
      const pending = requested.filter(id => !settled.has(id));
      let proposals: Proposal[] = [];
      try {
        // Start with the newest cards and keep just one bounded request in flight.
        for (let end = pending.length; ; end -= 16) {
          const result = await api.current.read(pending.slice(Math.max(0, end - 16), end));
          if (!visible() || submitting.current) return;
          proposals = result.proposals;
          for (const receipt of result.receipts) {
            receipts.set(receipt.messageId, receipt);
            if (receipt.status !== "queued" && receipt.status !== "running") settled.set(receipt.messageId, receipt);
          }
          if (end <= 16) break;
        }
        setData({ receipts, proposals });
        setFailure(previous => previous === "任务状态暂不可用，请刷新重试。" ? "" : previous);
      } catch (error) {
        if (!visible()) return;
        setData({ receipts, proposals: [] });
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code === "FORBIDDEN" || code === "METHOD_NOT_FOUND" || code === "INVALID_ARGUMENT") {
          disposed = true;
          return;
        }
        setFailure("任务状态暂不可用，请刷新重试。");
      } finally {
        reading = false;
        const live = [...receipts.values()].some(row => row.status === "queued" || row.status === "running");
        if (visible()) timer = window.setTimeout(refresh, live || active || proposals.length ? 5000 : 30000);
      }
    }
    const resume = () => {
      if (visible()) { settled.clear(); void refresh(); }
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    document.addEventListener("asterdesk:viewchange", resume);
    document.addEventListener("asterdesk:assistantchange", resume);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      document.removeEventListener("asterdesk:viewchange", resume);
      document.removeEventListener("asterdesk:assistantchange", resume);
    };
  }, [key, enabled, active, revision]);
  async function execute(input: RemoteAssistantCommand) {
    if (!access || submitting.current) return false;
    submitting.current = true;
    setBusy(true);
    setFailure("");
    try {
      await access.command(input);
      if ("id" in input) setData(previous => previous && {
        ...previous, proposals: previous.proposals.filter(item => item.requestId !== input.id),
      });
      return true;
    } catch {
      setFailure("操作未能确认，请刷新后检查最新状态。");
      return false;
    } finally {
      submitting.current = false;
      setBusy(false);
      reload(value => value + 1);
    }
  }
  return {
    data,
    error: failure && <button className="history-retry" onClick={() => { setFailure(""); reload(value => value + 1); }}>{failure}</button>,
    proposal: (p: Proposal) => <details className="assistant-proposal">
      <summary><strong>{p.title}</strong><small>待确认派工</small></summary>
      <fieldset disabled={busy}><ProposalCard proposal={p} execute={execute} /></fieldset>
    </details>,
  };
}
