import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import "../styles/memory-manager.css";
import { api, type DurableMemory, type MemoryAuditEntry, type MemoryCandidate } from "../lib/api";
import { Button, Input, Textarea } from "./ui";

const scopes = ["daily", "project", "session", "global"] as const;
type Scope = (typeof scopes)[number];
type Tab = "memories" | "candidates" | "audit";
type Draft = {
  title: string;
  content: string;
  kind: DurableMemory["kind"];
  confidence: string;
  pinned: boolean;
};
const emptyDraft = (): Draft => ({
  title: "",
  content: "",
  kind: "fact",
  confidence: "0.8",
  pinned: false,
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseConfidence(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined;
}

/** Durable-memory management surface. Current conversation context is deliberately not listed here. */
export function MemoryManagerDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { i18n } = useTranslation();
  const chinese = i18n.language.startsWith("zh");
  const text = (en: string, zh: string) => chinese ? zh : en;
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeRef.current(); }
      if (event.key !== "Tab") return;
      const elements = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled)") ?? []);
      const first = elements[0], last = elements.at(-1);
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", handle);
    return () => { document.removeEventListener("keydown", handle); previous?.focus(); };
  }, []);
  const [scope, setScope] = useState<Scope>("daily");
  const [date, setDate] = useState(() => { const now = new Date(); return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10); });
  const viewKey = sessionId + scope + date;
  const currentView = useRef(viewKey);
  currentView.current = viewKey;
  const [settings, setSettings] = useState<{ enabled: boolean; sessionIds: string[] } | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    void api.memorySettingsGet(sessionId).then(value => { if (!cancelled) setSettings(value); })
      .catch(cause => { if (!cancelled) setError(errorMessage(cause)); });
    return () => { cancelled = true; };
  }, [sessionId]);
  async function saveSettings(enabled: boolean, included: boolean) {
    if (!settings || settingsBusy) return;
    setSettingsBusy(true);
    try {
      const sessionIds = settings.sessionIds.filter(id => id !== sessionId);
      if (included) sessionIds.push(sessionId);
      setSettings(await api.memorySettingsSet({ enabled, sessionIds }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSettingsBusy(false); }
  }
  const [tab, setTab] = useState<Tab>("memories");
  const [memories, setMemories] = useState<DurableMemory[]>([]);
  const [candidates, setCandidates] = useState<MemoryCandidate[]>([]);
  const [selected, setSelected] = useState<DurableMemory | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState<MemoryCandidate | null>(null);
  const [query, setQuery] = useState("");
  const [audit, setAudit] = useState<MemoryAuditEntry[]>([]);
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft());
  const [candidateDraft, setCandidateDraft] = useState<Draft>(emptyDraft());
  const noSession = !sessionId.trim();

  const loadMemories = async () => {
    if (noSession) {
      setMemories([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = query.trim()
        ? await api.searchMemories(sessionId, scope, query.trim(), date)
        : await api.listMemories(sessionId, scope, includeDeleted, date);
      if (currentView.current !== viewKey) return;
      setMemories(result.memories as DurableMemory[]);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  };

  const loadCandidates = async () => {
    if (noSession) {
      setCandidates([]);
      return;
    }
    try {
      const result = await api.listMemoryCandidates(sessionId);
      setCandidates(result.candidates.filter((item) => item.scope === scope));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const refreshData = async () => {
    if (noSession) {
      setMemories([]);
      setCandidates([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [memoryResult, candidateResult] = await Promise.all([
        query.trim()
          ? api.searchMemories(sessionId, scope, query.trim(), date)
          : api.listMemories(sessionId, scope, includeDeleted, date),
        api.listMemoryCandidates(sessionId),
      ]);
      if (currentView.current !== viewKey) return;
      setMemories(memoryResult.memories as DurableMemory[]);
      setCandidates(candidateResult.candidates.filter((item) => item.scope === scope));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setSelected(null);
    setMemories([]);
    void refreshData();
    // The refresh function intentionally captures the current scope/query filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, scope, includeDeleted, date]);
  useEffect(() => {
    if (!selected) return;
    setDraft({
      title: selected.title,
      content: selected.content,
      kind: selected.kind,
      confidence: String(selected.confidence ?? 0.8),
      pinned: selected.pinned,
    });
  }, [selected]);
  useEffect(() => {
    if (!selectedCandidate) return;
    setCandidateDraft({
      title: selectedCandidate.title,
      content: selectedCandidate.content,
      kind: selectedCandidate.kind,
      confidence: String(selectedCandidate.confidence ?? 0.97),
      pinned: false,
    });
  }, [selectedCandidate]);

  const saveNew = async () => {
    const confidence = parseConfidence(draft.confidence);
    if (!draft.title.trim() || !draft.content.trim()) return;
    if (confidence === undefined) {
      setError("Confidence must be a number between 0 and 1.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.saveMemory({
        sessionId,
        scope,
        date,
        scopeKey: "",
        title: draft.title.trim(),
        content: draft.content.trim(),
        kind: draft.kind,
        source: "user",
        confidence,
        pinned: draft.pinned,
      });
      setSelected(result.memory);
      setDraft(emptyDraft());
      await loadMemories();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const saveSelected = async () => {
    const confidence = parseConfidence(draft.confidence);
    if (!selected || !draft.title.trim() || !draft.content.trim()) return;
    if (confidence === undefined) {
      setError("Confidence must be a number between 0 and 1.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.updateMemory({
        sessionId,
        scope,
        date,
        id: selected.id,
        expectedRevision: selected.revision,
        title: draft.title.trim(),
        content: draft.content.trim(),
        kind: draft.kind,
        confidence,
        pinned: draft.pinned,
      });
      setSelected(result.memory);
      await loadMemories();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const forgetOrRestore = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      if (selected.deletedAt) await api.restoreMemory(sessionId, scope, selected.id, date);
      else await api.forgetMemory(sessionId, scope, selected.id, date);
      setSelected(null);
      await loadMemories();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const loadAudit = async () => {
    if (noSession) return;
    setLoading(true);
    setError(null);
    try {
      setAudit((await api.listMemoryAudit(sessionId)).entries);
      setTab("audit");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  };

  const acceptCandidate = async () => {
    const confidence = parseConfidence(candidateDraft.confidence);
    if (!selectedCandidate || !candidateDraft.title.trim() || !candidateDraft.content.trim()) return;
    if (confidence === undefined) {
      setError("Confidence must be a number between 0 and 1.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.acceptMemoryCandidate({
        sessionId,
        id: selectedCandidate.id,
        title: candidateDraft.title.trim(),
        content: candidateDraft.content.trim(),
        kind: candidateDraft.kind,
        confidence,
      });
      setSelectedCandidate(null);
      await refreshData();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const rejectCandidate = async () => {
    if (!selectedCandidate) return;
    setBusy(true);
    setError(null);
    try {
      await api.rejectMemoryCandidate(sessionId, selectedCandidate.id);
      setSelectedCandidate(null);
      await loadCandidates();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(
    () => (includeDeleted ? memories : memories.filter((memory) => !memory.deletedAt)),
    [memories, includeDeleted],
  );
  const editorFields = (value: Draft, setValue: (next: Draft) => void) => <>
    <Input placeholder={text("Title", "标题")} value={value.title} onChange={(event) => setValue({ ...value, title: event.target.value })} />
    <select value={value.kind} onChange={(event) => setValue({ ...value, kind: event.target.value as Draft["kind"] })}>
      {(["fact", "preference", "decision", "procedure", "constraint"] as const).map((kind) => <option key={kind} value={kind}>{kind}</option>)}
    </select>
    <Input type="number" min="0" max="1" step="0.01" value={value.confidence} aria-invalid={parseConfidence(value.confidence) === undefined} onChange={(event) => setValue({ ...value, confidence: event.target.value })} />
    <Textarea value={value.content} placeholder={text("Concise verified fact, decision or lesson", "简明、已验证的事实、决定或经验")} onChange={(event) => setValue({ ...value, content: event.target.value })} />
  </>;

  const dialog = <div className="overlay" role="presentation" onClick={onClose}>
    <section ref={dialogRef} tabIndex={-1} aria-label={text("Memory management", "记忆管理")} className="dialog memory-manager-dialog" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
      <header className="dialog-header"><div><h2>{text("Durable memory", "记忆管理")}</h2><p>{text("Active memory is off by default. Only selected test sessions participate. Disabling it preserves existing records. Global memory requires confirmation.", "主动记忆默认关闭，仅用于选中的试用会话。关闭后保留已有记录；长期用户记忆需确认。")}</p></div><Button variant="ghost" onClick={onClose}>{text("Close", "关闭")}</Button></header>
      {noSession ? <p className="memory-manager-error" role="alert">{text("Memory management requires an active session.", "请先选择一个会话。")}</p> : null}
      {error ? <p className="memory-manager-error" role="alert">{error}</p> : null}
      <fieldset disabled={!settings || settingsBusy || noSession}>
        <legend>{text("Active memory trial", "主动记忆试用")}</legend>
        <label><input type="checkbox" checked={settings?.enabled ?? false} onChange={event => void saveSettings(event.target.checked, settings?.sessionIds.includes(sessionId) ?? false)} /> {text("Enable active memory", "启用主动记忆")}</label>
        <label><input type="checkbox" checked={settings?.sessionIds.includes(sessionId) ?? false} onChange={event => void saveSettings(settings?.enabled ?? false, event.target.checked)} /> {text("Include this session", "将当前会话加入试用")}</label>
        <p>{text("Changes to prompts and tools apply on the next turn. Turning off blocks further memory tool operations immediately.", "提示词和工具变更在下一轮生效；关闭后立即阻止后续记忆工具操作。")}</p>
      </fieldset>
      <div className="memory-manager-toolbar">
        {scope === "daily" && <Input type="date" aria-label="Memory date" value={date} disabled={busy} onChange={event => { if (event.target.value) setDate(event.target.value); }} />}
        {scopes.map((item) => <Button key={item} variant={scope === item ? "primary" : "ghost"} disabled={noSession || busy} onClick={() => { setScope(item); setSelected(null); setSelectedCandidate(null); setDraft(emptyDraft()); }}>{text(item, { daily: "日期记忆", project: "项目记忆", session: "会话记忆", global: "长期用户记忆" }[item])}</Button>)}
        <Button variant={tab === "memories" ? "primary" : "ghost"} onClick={() => setTab("memories")}>{text("Memories", "记忆")}</Button>
        <Button variant={tab === "candidates" ? "primary" : "ghost"} onClick={() => setTab("candidates")}>{text("Candidates", "待确认")} ({candidates.length})</Button>
        <Input value={query} disabled={noSession || loading} placeholder={text("Search memory", "搜索记忆")} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void loadMemories(); }} />
        <Button variant="ghost" onClick={() => void refreshData()} disabled={noSession || busy || loading}>{text("Refresh", "刷新")}</Button>
        <Button variant="ghost" onClick={() => void loadMemories()} disabled={noSession || busy || loading}>{text("Search", "搜索")}</Button>
        <Button variant="ghost" onClick={() => setIncludeDeleted((value) => !value)} disabled={noSession || busy}>{includeDeleted ? text("Hide deleted", "隐藏已删除") : text("Show deleted", "显示已删除")}</Button>
        <Button variant="ghost" onClick={() => void loadAudit()} disabled={noSession || busy || loading}>{text("Audit", "审计")}</Button>
      </div>
      {tab === "audit" ? <div className="memory-manager-audit"><Button variant="ghost" onClick={() => setTab("memories")}>{text("Back", "返回")}</Button>{audit.map((entry) => <article key={entry.id}><strong>{entry.kind}</strong><time>{new Date(entry.ts).toLocaleString()}</time><pre>{JSON.stringify(entry.payload, null, 2)}</pre></article>)}{!audit.length && <p>{text("No memory audit entries.", "暂无记忆审计记录。")}</p>}</div> : tab === "candidates" ? <div className="memory-manager-body">
        <div className="memory-manager-list">{candidates.map((candidate) => <button className="memory-manager-row" key={candidate.id} onClick={() => setSelectedCandidate(candidate)}><strong>{candidate.title}</strong><span>{candidate.kind} · confidence {candidate.confidence ?? "n/a"} · {candidate.status}</span></button>)}{!candidates.length && <p>{text("No pending candidates in this scope.", "此作用域暂无待确认候选。")}</p>}</div>
        <div className="memory-manager-editor">{selectedCandidate ? <><h3>{text("Confirm candidate", "确认候选记忆")}</h3><p className="memory-manager-meta">{selectedCandidate.scope} · {selectedCandidate.source}</p>{editorFields(candidateDraft, setCandidateDraft)}<Button variant="primary" onClick={() => void acceptCandidate()} disabled={busy}>{text("Confirm and save", "确认并保存")}</Button><Button variant="secondary" onClick={() => void rejectCandidate()} disabled={busy}>{text("Reject", "拒绝")}</Button></> : <p>{text("Select a candidate to review. It will not become durable memory until confirmed.", "选择候选记忆进行审阅，确认前不会进入长期记忆。")}</p>}</div>
      </div> : <div className="memory-manager-body">
        <div className="memory-manager-list" aria-label={`${scope} memories`}>{visible.map((memory) => <button className="memory-manager-row" key={memory.id} onClick={() => setSelected(memory)}><strong>{memory.title}</strong><span>{memory.kind} · confidence {memory.confidence ?? "n/a"} · rev {memory.revision}{memory.deletedAt ? " · deleted" : ""}</span></button>)}{!visible.length && <p>{loading ? text("Loading memories…", "加载中…") : text("No durable memories in this scope.", "此作用域暂无记忆。")}</p>}</div>
        <div className="memory-manager-editor">{selected ? <><h3>{text("Edit memory", "编辑记忆")}</h3><p className="memory-manager-meta">{selected.scope} · source {selected.source} · revision {selected.revision}</p>{editorFields(draft, setDraft)}<Button variant="primary" onClick={() => void saveSelected()} disabled={busy || noSession}>{text("Save changes", "保存修改")}</Button><Button variant="secondary" onClick={() => void forgetOrRestore()} disabled={busy || noSession}>{selected.deletedAt ? text("Restore", "恢复") : text("Soft-delete", "删除")}</Button></> : <><h3>{text("Add memory", "新增记忆")}</h3>{editorFields(draft, setDraft)}<Button variant="primary" onClick={() => void saveNew()} disabled={busy || noSession || !draft.title.trim() || !draft.content.trim()}>{text("Save", "保存")}</Button></>}</div>
      </div>}
    </section>
  </div>;
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
