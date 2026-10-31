import { useEffect, useRef, useState } from "react";
import { CentralDialog } from "./CentralDialog";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useTranslation } from "react-i18next";
import { api, type DurableMemory, type MemoryCandidate, type MemoryOrigin, type MemoryManagementResult } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { Button, Input, Textarea } from "./ui";
import "../styles/memory-manager.css";

type Scope = DurableMemory["scope"] | "";
type Item = DurableMemory | MemoryCandidate;
const emptyResult: MemoryManagementResult = { memories: [], candidates: [], origins: [], sources: [], partitions: [], total: 0, candidateTotal: 0 };

/** Desktop user management: independent of model tools and of a live conversation. */
export function UnifiedMemoryManager({ sessionId, candidateId, onClose }: { sessionId?: string; candidateId?: string; onClose: () => void }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const text = (en: string, cn: string) => zh ? cn : en;
  const [scope, setScope] = useState<Scope>("");
  const [source, setSource] = useState(sessionId ?? "");
  const [partition, setPartition] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [deleted, setDeleted] = useState(false);
  const [tab, setTab] = useState<"memories" | "candidates" | "audit">(candidateId ? "candidates" : "memories");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState(emptyResult);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Item | null>(null);
  const [origin, setOrigin] = useState<MemoryOrigin | null>(null);
  const [draft, setDraft] = useState({ title: "", content: "", kind: "fact", confidence: "", pinned: false });
  const [settings, setSettings] = useState<{ enabled: boolean; sessionIds: string[]; assistantEnabled?: boolean; assistantCrossProjectRead?: boolean; assistant?: boolean } | null>(null);
  useBlockingOverlay();
  const operationInFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const request = useRef(0);
  const dialog = useRef<HTMLElement>(null);
  const sessions = useAppStore((state) => state.sessions);
  const liveSession = sessionId && sessions.some((s) => s.id === sessionId);
  const labelScope = (s: string) => ({ daily: text("Daily memory", "日期记忆"), project: text("Project memory", "项目记忆"), session: text("Session memory", "会话记忆"), global: text("Long-term user memory", "长期用户记忆") } as Record<string, string>)[s] ?? text("All scopes", "全部范围");
  const labelKind = (s: string) => ({ fact: text("Fact", "事实"), preference: text("Preference", "偏好"), decision: text("Decision", "决定"), procedure: text("Procedure", "流程"), constraint: text("Constraint", "约束") } as Record<string, string>)[s] ?? text("Other", "其他");
  const labelOrigin = (o?: MemoryOrigin | null) => o ? `${o.title || text("Untitled conversation", "未命名会话")}${o.deleted ? text(" (deleted)", "（会话已删除）") : ""}` : text("Source unavailable", "来源不可用");
  const labelPartition = (s: string, key: string) => {
    if (s === "global") return labelScope(s);
    if (s === "daily") { try { const [project, date] = JSON.parse(key); return `${date} · ${project || text("No project", "非项目")}`; } catch { return text("Daily partition", "日期分区"); } }
    if (s === "session") return labelOrigin(data.sources.find((o) => o.sessionId === key));
    return key || text("No project", "非项目");
  };
  const choose = (item: Item, o?: MemoryOrigin | null) => {
    setCreating(false); setSelected(item); setOrigin(o ?? null); setConfirmDelete(false); setNotice("");
    setDraft({ title: item.title, content: item.content, kind: item.kind, confidence: item.confidence == null ? "" : String(item.confidence), pinned: "pinned" in item ? item.pinned : false });
  };
  const fail = () => setError(text("The operation failed. Refresh and try again; the record may have changed.", "操作未完成，请刷新后重试；记录可能已被更新。"));
  useEffect(() => { void api.memorySettingsGet(sessionId ?? "").then(setSettings).catch(fail); }, []);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus();
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) { e.preventDefault(); onClose(); }
      if (e.key !== "Tab") return;
      const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []);
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (!first) { e.preventDefault(); return; }
      if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, [onClose, busy]);
  useEffect(() => {
    const id = ++request.current; setLoading(true); setError("");
    void api.manageMemory({ action: tab === "audit" ? "audit" : "list", scope, sourceSessionId: source, ...(partition ? { scopeKey: partition } : {}), query: search, includeDeleted: deleted, offset }).then((result) => {
      if (id === request.current) setData({ ...emptyResult, ...result });
    }).catch(() => { if (id === request.current) fail(); }).finally(() => { if (id === request.current) setLoading(false); });
    return () => { request.current++; };
  }, [scope, source, partition, search, deleted, offset, tab, revision]);
  useEffect(() => {
    if (!candidateId) return;
    let cancelled = false;
    void api.manageMemory({ action: "candidate", id: candidateId }).then((result) => {
      if (cancelled) return;
      if (result.candidate?.status === "pending") choose(result.candidate, result.origin);
      else setNotice(text("This request has already been processed. See saved memories.", "此候选已处理，可在记忆列表查看已保存内容。"));
    }).catch(fail);
    return () => { cancelled = true; };
  }, [candidateId]);
  const filter = (fn: () => void) => { if (operationInFlight.current) return; fn(); setOffset(0); setCreating(false); setSelected(null); setNotice(""); };
  const saveSettings = async (enabled: boolean, sessionIds: string[]) => {
    if (operationInFlight.current) return;
    operationInFlight.current = true; setBusy(true); setError(""); try { await api.memorySettingsSet(settings?.assistant ? { enabled: settings.enabled, sessionIds: settings.sessionIds, assistantEnabled: enabled } : { enabled, sessionIds }); setSettings(await api.memorySettingsGet(sessionId ?? "")); } catch { fail(); } finally { operationInFlight.current = false; setBusy(false); }
  };
  const mutate = async (action: "save" | "accept" | "reject" | "update" | "forget" | "restore") => {
    if (operationInFlight.current || (!selected && !creating)) return;
    const confidence = draft.confidence.trim() ? Number(draft.confidence) : undefined;
    if (["save", "accept", "update"].includes(action) && (!draft.title.trim() || !draft.content.trim() || (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)))) {
      setError(text("Enter a title, content, and confidence between 0 and 1.", "请填写标题和正文；可信度应在 0 到 1 之间。")); return;
    }
    operationInFlight.current = true; setBusy(true); setError("");
    try {
      const result = await api.manageMemory({ action, id: selected?.id, scope: scope || "global", scopeKey: partition, sourceSessionId: source, title: draft.title, content: draft.content, kind: draft.kind, confidence: confidence ?? null, pinned: draft.pinned, ...( selected && "revision" in selected ? { revision: selected.revision } : {}) });
      if (result.memory) { choose(result.memory, result.origin ?? origin); setTab("memories"); setQuery(""); setSearch(""); setOffset(0); }
      else setSelected(null);
      setConfirmDelete(false); setNotice(result.exportWarning ? text("Saved to the database; project MEMORY.md could not be updated.", "已保存到数据库，但项目 MEMORY.md 未能同步。") : action === "reject" ? text("Candidate rejected.", "已拒绝候选记忆。") : text("Changes saved.", "操作已保存。"));
      setRevision((n) => n + 1);
      void useAppStore.getState().refreshNotifications().catch(() => undefined);
    } catch { fail(); } finally { operationInFlight.current = false; setBusy(false); }
  };
  const candidate = selected && "status" in selected;
  const saveCrossProjectRead = async (checked: boolean) => {
    if (operationInFlight.current || !settings) return;
    operationInFlight.current = true; setBusy(true); setError("");
    try {
      await api.memorySettingsSet({ enabled: settings.enabled, sessionIds: settings.sessionIds,
        assistantEnabled: settings.assistantEnabled, assistantCrossProjectRead: checked });
      setSettings(await api.memorySettingsGet(sessionId ?? ""));
    } catch { fail(); } finally { operationInFlight.current = false; setBusy(false); }
  };
  const items = tab === "candidates" ? data.candidates : data.memories;
  const total = tab === "candidates" ? data.candidateTotal : data.total;
  return <CentralDialog onClose={() => { if (!operationInFlight.current) onClose(); }}>
    <section className="dialog memory-manager-dialog" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={text("Memory management", "记忆管理")} onClick={(e) => e.stopPropagation()}>
      <header className="dialog-header">
        <div><h2>{text("Memory management", "记忆管理")}</h2><p>{text("Manage memories across conversations. Deleting a conversation does not delete its memories or pending requests.", "统一管理各会话的记忆。删除会话不会删除正式记忆或待确认候选。")}</p></div>
        <div className="memory-manager-header-actions">
{settings?.assistant && <label className="memory-cross-project"><input type="checkbox" disabled={busy} checked={!!settings.assistantCrossProjectRead} onChange={e => void saveCrossProjectRead(e.target.checked)} />{text("Allow read-only search across project and session memories", "允许助理跨项目、跨会话只读检索记忆")}<small>{text("Does not grant edit or execution permission. Takes effect on the next message.", "不授予修改或执行权限，下一条消息生效。")}</small></label>}
                <label className="memory-manager-toggle">{settings?.assistant ? text("Assistant memory", "助理专属记忆") : text("Active memory", "主动记忆")}<input type="checkbox" role="switch" disabled={busy || !settings} checked={settings?.assistant ? settings.assistantEnabled !== false : settings?.enabled ?? false} onChange={(e) => void saveSettings(e.target.checked, settings?.sessionIds ?? [])} /><span className="memory-manager-switch-track" aria-hidden="true" /></label>
          <span className="memory-manager-help"><button type="button" aria-label={text("About active memory", "主动记忆说明")} aria-describedby="memory-manager-help-text">ⓘ</button><span id="memory-manager-help-text" role="tooltip">{text("Still limited to pilot conversations in Agent mode. Disabling does not erase records; user preferences require confirmation.", "目前仍仅对加入试用的 Agent 会话生效；关闭不删除已有记录，长期用户记忆仍需确认。")}</span></span>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{text("Close", "关闭")}</Button>
        </div>
      </header>
      <div className="memory-manager-toolbar">
        <Button variant="ghost" disabled={busy} onClick={() => { if (scope && scope !== "global" && !partition) { setError(text("Select a project/date partition first.", "请先选择要新增到的项目或日期分区。")); return; } setTab("memories"); setSelected(null); setOrigin(null); setDraft({title:"",content:"",kind:"fact",confidence:"",pinned:false}); setCreating(true); setError(""); }}>{text("Add memory", "新增记忆")}</Button>
        <select aria-label={text("Scope", "记忆范围")} value={scope} disabled={busy} onChange={(e) => filter(() => { setScope(e.target.value as Scope); setPartition(""); })}><option value="">{text("All scopes", "全部范围")}</option>{["global", "daily", "project", "session"].map((s) => <option key={s} value={s}>{labelScope(s)}</option>)}</select>
        <select title={data.sources.find((item) => item.sessionId === source) ? labelOrigin(data.sources.find((item) => item.sessionId === source)) : source ? text("Selected conversation", "所选会话") : text("All conversations", "全部会话")} aria-label={text("Source conversation", "来源会话")} value={source} disabled={busy} onChange={(e) => filter(() => setSource(e.target.value))}><option value="">{text("All conversations", "全部会话")}</option>{source && !data.sources.some((s) => s.sessionId === source) ? <option value={source}>{text("Selected conversation", "所选会话")}</option> : null}{data.sources.map((o) => <option key={o.sessionId} value={o.sessionId}>{labelOrigin(o)}</option>)}</select>
        {liveSession && !settings?.assistant ? <label className="memory-manager-pilot"><input type="checkbox" disabled={busy || !settings} checked={settings?.sessionIds.includes(sessionId!) ?? false} onChange={(e) => void saveSettings(settings?.enabled ?? false, e.target.checked ? [...new Set([...(settings?.sessionIds ?? []), sessionId!])] : (settings?.sessionIds ?? []).filter((id) => id !== sessionId))} />{text("Include this conversation in the pilot", "将当前会话加入试用")}</label> : null}
        {scope && scope !== "global" ? <select aria-label={text("Partition", "记忆分区")} value={partition} disabled={busy} onChange={(e) => filter(() => setPartition(e.target.value))}><option value="">{text("All partitions", "全部分区")}</option>{data.partitions.filter((p) => p.scope === scope).map((p) => <option key={p.scopeKey} value={p.scopeKey}>{labelPartition(p.scope, p.scopeKey)}</option>)}</select> : null}
        <Button variant={tab === "memories" ? "primary" : "ghost"} disabled={busy} onClick={() => filter(() => setTab("memories"))}>{text("Memories", "记忆")} ({data.total})</Button><Button variant={tab === "candidates" ? "primary" : "ghost"} disabled={busy} onClick={() => filter(() => setTab("candidates"))}>{text("Awaiting confirmation", "待确认")} ({data.candidateTotal})</Button>
        <Input disabled={busy || loading} aria-label={text("Search memories", "搜索记忆")} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") filter(() => setSearch(query.trim())); }} placeholder={text("Search memories", "搜索记忆")} />
        <Button variant="ghost" disabled={busy} onClick={() => filter(() => setSearch(query.trim()))}>{text("Search", "搜索")}</Button><Button variant="ghost" disabled={busy} onClick={() => setRevision((n) => n + 1)}>{text("Refresh", "刷新")}</Button>
        <label><input type="checkbox" checked={deleted} disabled={busy} onChange={(e) => filter(() => setDeleted(e.target.checked))} />{text("Show deleted", "显示已删除")}</label><Button variant="ghost" disabled={busy} onClick={() => filter(() => setTab("audit"))}>{text("Audit", "审计")}</Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
      {tab === "audit" ? <div className="memory-manager-audit">{(data.entries ?? []).map((e) => <article key={e.id}><strong>{({ memory_candidate_saved: text("Candidate saved", "候选已保存"), memory_candidate_created: text("Submitted for confirmation", "已提交待确认"), memory_candidate_rejected: text("Candidate rejected", "候选已拒绝"), memory_updated: text("Memory updated", "记忆已更新"), memory_forgotten: text("Memory deleted", "记忆已删除"), memory_restored: text("Memory restored", "记忆已恢复") } as Record<string, string>)[e.kind] ?? text("Memory operation", "记忆操作")}</strong><time>{new Date(e.ts).toLocaleString()}</time></article>)}</div> : <div className="memory-manager-body">
        <div className="memory-manager-list-pane"><div className="memory-manager-list" aria-busy={loading}>{loading ? <p>{text("Loading…", "正在加载…")}</p> : null}{items.map((item) => <button disabled={busy} key={item.id} type="button" className={`memory-manager-row ${selected?.id === item.id ? "active" : ""}`} onClick={() => choose(item, data.origins.find((o) => o.entityId === item.id))}><strong>{item.title}</strong><small>{labelScope(item.scope)} · {labelKind(item.kind)}{"deletedAt" in item && item.deletedAt ? text(" · Deleted", " · 已删除") : ""}</small><small>{text("Source", "来源")}：{labelOrigin(data.origins.find((o) => o.entityId === item.id))}</small></button>)}{!loading && !items.length ? <p>{text("No matching records.", "没有符合筛选条件的记录。")}</p> : null}</div><nav className="memory-manager-pages" aria-label={text("Memory pages", "记忆分页")}><Button variant="ghost" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>{text("Previous", "上一页")}</Button><span>{total ? `${Math.floor(offset / 50) + 1} / ${Math.ceil(total / 50)}` : "0 / 0"}</span><Button variant="ghost" disabled={busy || offset + 50 >= total} onClick={() => setOffset(offset + 50)}>{text("Next", "下一页")}</Button></nav></div>
        <div className="memory-manager-editor">{selected || creating ? <><h3>{candidate ? text("Confirm candidate", "确认候选记忆") : creating ? text("Add memory", "新增记忆") : text("Saved memory", "已保存记忆")}</h3><p className="memory-manager-meta">{labelScope(selected?.scope ?? (scope || "global"))} · {text("Source conversation", "来源会话")}：{labelOrigin(origin)}</p><fieldset disabled={busy || (!!selected && "deletedAt" in selected && !!selected.deletedAt)} style={{ border: 0, padding: 0, margin: 0 }}>
          <Input aria-label={text("Title", "标题")} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /><select aria-label={text("Type", "类型")} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>{["fact", "preference", "decision", "procedure", "constraint"].map((k) => <option key={k} value={k}>{labelKind(k)}</option>)}</select><label className="memory-manager-confidence"><span>{text("Confidence (0 to 1)", "可信度（0 至 1）")}</span><Input type="number" min="0" max="1" step="0.1" value={draft.confidence} onChange={(e) => setDraft({ ...draft, confidence: e.target.value })} /></label><Textarea aria-label={text("Content", "记忆正文")} rows={8} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} />{!candidate ? <label><input type="checkbox" checked={draft.pinned} onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })} />{text("Pin memory", "固定记忆")}</label> : null}</fieldset>
          <div className="memory-manager-actions">{creating ? <Button disabled={busy} onClick={() => void mutate("save")}>{text("Save", "保存记忆")}</Button> : candidate ? <><Button disabled={busy} onClick={() => void mutate("accept")}>{text("Confirm and save", "确认并保存")}</Button><Button variant="ghost" disabled={busy} onClick={() => void mutate("reject")}>{text("Reject", "拒绝")}</Button></> : selected && "deletedAt" in selected && selected.deletedAt ? <Button disabled={busy} onClick={() => void mutate("restore")}>{text("Restore", "恢复记忆")}</Button> : <><Button disabled={busy} onClick={() => void mutate("update")}>{text("Save", "保存修改")}</Button><Button variant="ghost" disabled={busy} onClick={() => confirmDelete ? void mutate("forget") : setConfirmDelete(true)}>{confirmDelete ? text("Confirm deletion", "确认删除此条记忆") : text("Delete", "删除记忆")}</Button></>}</div>
        </> : <p>{text("Select a record to view or manage it. Memory remains available after its source conversation is deleted.", "选择记录查看或管理；来源会话删除后，记忆仍保留在这里。")}</p>}</div>
      </div>}
    </section>
  </CentralDialog>;
}
