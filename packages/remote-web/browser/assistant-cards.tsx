import { useEffect, useRef, useState } from "react";
import type { RemoteAssistantChat, RemoteAssistantCommand } from "@asterdesk/shared";
import { isHistoricalWork, assistantReceiptState, assistantWorkMeta, assistantWorkTitle, type AssistantWorkLink } from "@asterdesk/chat-ui/assistant-work";
import { ProposalCard } from "./assistant";

type Receipt = RemoteAssistantChat["receipts"][number];
type Proposal = RemoteAssistantChat["proposals"][number];
export type ChatAccess = {
  selection: number;
  read(ids: string[]): Promise<RemoteAssistantChat>;
  command(input: RemoteAssistantCommand): Promise<void>;
  open(id: string): void;
  session(id: string): { title?: string; modelId?: string } | undefined;
};
const labels = { running: "进行中", queued: "排队中", returned: "已反馈", paused: "已暂停",
  interrupted: "已中断", failed: "失败", cancelled: "已取消" };

export function historicalReceipt(link: AssistantWorkLink, receipt?: Receipt) {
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
  const state = valid && assistantReceiptState(valid.status, valid.paused);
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
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      document.removeEventListener("asterdesk:viewchange", resume);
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
