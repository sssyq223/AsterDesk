import { useEffect, useRef, useState } from "react";
import { CentralDialog } from "./CentralDialog";
import { Markdown } from "./Markdown";
import { PersonalProfileDocument } from "./PersonalProfileDocument";
import { PROFILE_SECTIONS, loadProfileDocument } from "./personal-profile";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useTranslation } from "react-i18next";
import { api, type DurableMemory, type DurableMemoryStatus, type MemoryCandidate, type MemoryOrigin, type MemoryManagementResult } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { Button, Input, Textarea } from "./ui";
import "../styles/memory-manager.css";

type Scope = DurableMemory["scope"] | "";
type StatusFilter = "" | "hot" | "cold" | DurableMemoryStatus;
type Item = DurableMemory | MemoryCandidate;
const MEMORY_STATUSES: DurableMemoryStatus[] = ["active", "waiting", "done", "abandoned", "reference"];
const isCandidate = (item: Item | null): item is MemoryCandidate => !!item && "sessionId" in item;
const PAGE_SIZE = 10;
const emptyResult: MemoryManagementResult = { memories: [], candidates: [], origins: [], sources: [], partitions: [], total: 0, candidateTotal: 0 };

/** Desktop user management: independent of model tools and of a live conversation. */
export function UnifiedMemoryManager({
  sessionId,
  candidateId,
  initialQuery,
  onClose,
}: {
  sessionId?: string;
  candidateId?: string;
  initialQuery?: string;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const renderTimestamp = (value: number) => {
    // The Host contract uses UTC milliseconds; never infer seconds from magnitude.
    const timestamp = Number.isFinite(value) ? new Date(value) : null;
    return timestamp && Number.isFinite(timestamp.getTime())
      ? <time dateTime={timestamp.toISOString()}>{timestamp.toLocaleString(i18n.resolvedLanguage ?? i18n.language, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
      : <span>{t("memoryManager.dateUnavailable")}</span>;
  };
  const [scope, setScope] = useState<Scope>("");
  const [source, setSource] = useState(sessionId ?? "");
  const [partition, setPartition] = useState("");
  const [date, setDate] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("");
  const [query, setQuery] = useState(initialQuery ?? "");
  const [search, setSearch] = useState(initialQuery ?? "");
  const [deleted, setDeleted] = useState(false);
  const [tab, setTab] = useState<"memories" | "profile" | "candidates" | "audit">(candidateId ? "candidates" : "memories");
  const profile = tab === "profile";
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState(emptyResult);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Item | null>(null);
  const [origin, setOrigin] = useState<MemoryOrigin | null>(null);
  const [draft, setDraft] = useState<{ title: string; content: string; kind: string; status: DurableMemoryStatus; topicKey: string; projectTag: string; profileSection: NonNullable<DurableMemory["profileSection"]>; confidence: string; pinned: boolean }>({ title: "", content: "", kind: "fact", status: "active", topicKey: "", projectTag: "", profileSection: "personal", confidence: "", pinned: false });
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [confirmClearFiltered, setConfirmClearFiltered] = useState(false);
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
  const [editing, setEditing] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const mounted = useRef(true);
  const selectionIntent = useRef(0);
  const deepLinkPending = useRef(!!candidateId);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const previousDetailOpen = useRef(false);
  const viewContext = useRef({ sessionId, candidateId });
  if (viewContext.current.sessionId !== sessionId || viewContext.current.candidateId !== candidateId) {
    viewContext.current = { sessionId, candidateId };
  }
  const profileOwner = useRef<typeof viewContext.current | null>(null);
  const leavingProfile = profile && profileOwner.current !== viewContext.current;
  const sessions = useAppStore((state) => state.sessions);
  const liveSession = sessionId && sessions.some((s) => s.id === sessionId);
  const labelScope = (s: string) => ({ daily: t("memoryManager.scopeDaily"), project: t("memoryManager.scopeProject"), session: t("memoryManager.scopeSession"), global: t("memoryManager.scopeGlobal") } as Record<string, string>)[s] ?? t("memoryManager.scopeAll");
  const labelKind = (s: string) => ({ fact: t("memoryManager.kindFact"), preference: t("memoryManager.kindPreference"), decision: t("memoryManager.kindDecision"), procedure: t("memoryManager.kindProcedure"), constraint: t("memoryManager.kindConstraint") } as Record<string, string>)[s] ?? t("memoryManager.kindOther");
  const labelStatus = (s?: string) => ({ active: t("memoryManager.statusActive"), waiting: t("memoryManager.statusWaiting"), done: t("memoryManager.statusDone"), abandoned: t("memoryManager.statusAbandoned"), reference: t("memoryManager.statusReference") } as Record<string, string>)[s ?? "active"] ?? t("memoryManager.statusActive");
  const labelProfileSection = (s?: string) => ({ work_learning: t("memoryManager.profileWorkLearning"), personal: t("memoryManager.profilePersonal"), stable_preferences: t("memoryManager.profileStablePreferences"), current_focus: t("memoryManager.profileCurrentFocus"), recent_activity: t("memoryManager.profileRecentActivity") } as Record<string, string>)[s ?? "personal"] ?? t("memoryManager.profilePersonal");
  const profileSectionOrder = selected?.scope === "session"
    ? PROFILE_SECTIONS.filter((section) => section === "current_focus" || section === "recent_activity")
    : PROFILE_SECTIONS;
  const labelOrigin = (o?: MemoryOrigin | null) => o ? `${o.title || t("memoryManager.untitledConversation")}${o.deleted ? t("memoryManager.deletedConversationSuffix") : ""}` : t("memoryManager.sourceUnavailable");
  // A daily key's second element is the partition day, not the record's creation time.
  const labelDay = (key: string) => {
    try {
      const parsed: unknown = JSON.parse(key);
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(parsed[1])) return "";
      const day = new Date(`${parsed[1]}T00:00:00Z`);
      return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === parsed[1] ? parsed[1] : "";
    } catch { return ""; }
  };
  const labelPartition = (s: string, key: string) => {
    if (s === "global") return labelScope(s);
    if (s === "daily") return labelDay(key) || t("memoryManager.dailyPartition");
    if (s === "session") return labelOrigin(data.sources.find((o) => o.sessionId === key));
    return key || t("memoryManager.noProject");
  };
  const days = Array.from(new Set(data.partitions.filter((p) => p.scope === "daily").map((p) => labelDay(p.scopeKey)).filter(Boolean))).sort().reverse();
  const dayFilter = scope === "" || scope === "daily";
  const partitionsOf = (s: Scope) => data.partitions.filter((p) => p.scope === s && (!date || p.scope !== "daily" || labelDay(p.scopeKey) === date));
  const pickDay = (value: string) => {
    setDate(value);
    if (partition && labelDay(partition) !== value) setPartition("");
    // A chosen day is a daily-memory question, so it also selects that scope
    // instead of leaving an "all memories" heading over a daily-only list.
    if (value && !scope) setScope("daily");
  };
  const choose = (item: Item, o?: MemoryOrigin | null, openDetail = true, keepNotice = false) => {
    selectionIntent.current++;
    setCreating(false); setSelected(item); setOrigin(o ?? null); setConfirmDelete(false);
    if (openDetail && !keepNotice) setNotice("");
    setEditing(false); setDetailOpen(openDetail);
    const mem = isCandidate(item) ? null : item;
    setDraft({
      title: item.title,
      content: item.content,
      kind: item.kind,
      status: mem?.status ?? "active",
      topicKey: mem?.topicKey ?? "",
      projectTag: mem?.projectTag ?? "",
      profileSection: mem?.profileSection ?? "personal",
      confidence: item.confidence == null ? "" : String(item.confidence),
      pinned: mem ? mem.pinned : false,
    });
  };
  const fail = () => setError(t("memoryManager.operationFailed"));
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current++; selectionIntent.current++; };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      if (mounted.current) setNotice("");
    }, 3500);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    void api.memorySettingsGet(sessionId ?? "").then((result) => { if (!cancelled) setSettings(result); }).catch(() => { if (!cancelled) fail(); });
    return () => { cancelled = true; };
  }, [sessionId]);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus();
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !operationInFlight.current) { e.preventDefault(); onClose(); }
      if (e.key !== "Tab") return;
      const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]') ?? []).filter((node) => node.getClientRects().length > 0);
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (!first) { e.preventDefault(); return; }
      if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current || !dialog.current?.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !dialog.current?.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, [onClose]);
  useEffect(() => {
    if (profile && !editing && profileLoaded) {
      dialog.current?.querySelector<HTMLElement>("#memory-profile-title")?.focus();
    } else if (detailOpen) {
      const field = editing ? dialog.current?.querySelector<HTMLInputElement>('.memory-manager-fields input') : null;
      (field ?? detailHeading.current)?.focus();
    } else if (previousDetailOpen.current) {
      const target = dialog.current?.querySelector<HTMLElement>('.memory-manager-row.active')
        ?? dialog.current?.querySelector<HTMLElement>('.memory-manager-categories [aria-current="page"]');
      (target ?? dialog.current)?.focus();
    }
    previousDetailOpen.current = detailOpen;
  }, [detailOpen, selected?.id, creating, editing, profile, profileLoaded]);
  useEffect(() => {
    if (leavingProfile) {
      setTab(candidateId ? "candidates" : "memories");
      setScope(""); setSource(sessionId ?? ""); setQuery(""); setSearch(""); setOffset(0);
      setData(emptyResult); clearSelection();
      return;
    }
    const id = ++request.current;
    const context = viewContext.current;
    const intent = selectionIntent.current;
    setLoading(true); setError("");
    const filters = profile
      ? { profileSessionId: sessionId, status: "active", includeDeleted: false }
      : { scope, sourceSessionId: source, ...(partition ? { scopeKey: partition } : {}), ...(date ? { date } : {}), ...(statusFilter && tab === "memories" ? { status: statusFilter } : {}), includeDeleted: deleted };
    if (profile) setProfileLoaded(false);
    const isCurrent = () => id === request.current && mounted.current && context === viewContext.current;
    const fetchPage = (pageOffset: number) => api.manageMemory({ action: tab === "audit" ? "audit" : "list", ...filters, query: search, offset: pageOffset });
    void (profile ? loadProfileDocument(fetchPage, isCurrent) : fetchPage(offset)).then((result) => {
      if (!result || !isCurrent()) return;
      if (profile) setProfileLoaded(true);
      const next = { ...emptyResult, ...result };
      setData((previous) => tab === "audit" ? { ...previous, entries: result.entries ?? [] } : next);
      const count = tab === "audit" ? (next.entries ?? []).length : tab === "candidates" ? next.candidateTotal : next.total;
      if (offset > 0 && offset >= count) { setOffset(Math.max(0, Math.ceil(count / PAGE_SIZE) - 1) * PAGE_SIZE); return; }
      // The server returns at most 50 entries starting at offset; display only this page.
      const first = (tab === "candidates" ? next.candidates : next.memories)[0];
      if (profile && intent === selectionIntent.current && !editing) {
        if (selected && !next.memories.some((item) => item.id === selected.id)) clearSelection();
      } else if (tab === "memories" && !selected && !creating && !deepLinkPending.current && intent === selectionIntent.current && first) {
        choose(first, next.origins.find((o) => o.entityId === first.id), false);
      }
    }).catch(() => { if (id === request.current && mounted.current && context === viewContext.current) fail(); }).finally(() => { if (id === request.current && mounted.current && context === viewContext.current) setLoading(false); });
    return () => { request.current++; };
  }, [scope, source, partition, date, statusFilter, search, deleted, offset, tab, revision, sessionId, candidateId]);
  useEffect(() => {
    deepLinkPending.current = !!candidateId;
    if (!candidateId) return;
    let cancelled = false;
    const intent = selectionIntent.current;
    const context = viewContext.current;
    void api.manageMemory({ action: "candidate", id: candidateId }).then((result) => {
      if (cancelled || !mounted.current || context !== viewContext.current || intent !== selectionIntent.current) return;
      if (result.candidate?.status === "pending") choose(result.candidate, result.origin);
      else setNotice(t("memoryManager.candidateProcessed"));
    }).catch(() => { if (!cancelled && mounted.current && context === viewContext.current && intent === selectionIntent.current) fail(); }).finally(() => { if (!cancelled) deepLinkPending.current = false; });
    return () => { cancelled = true; };
  }, [candidateId]);
  const clearSelection = () => {
    selectionIntent.current++; deepLinkPending.current = false;
    setCreating(false); setSelected(null); setOrigin(null); setEditing(false); setDetailOpen(false); setConfirmDelete(false); setNotice("");
    setCheckedIds([]); setConfirmBatchDelete(false); setConfirmClearFiltered(false);
  };
  const filter = (fn: () => void) => {
    if (operationInFlight.current) return;
    request.current++; setLoading(true); fn(); setOffset(0); clearSelection();
    // Repeating the same filter still reloads and selects its first result.
    setRevision((n) => n + 1);
  };
  const openProfile = () => filter(() => {
    profileOwner.current = viewContext.current;
    setTab("profile"); setScope("global"); setSource(""); setPartition(""); setDate("");
    setStatusFilter(""); setDeleted(false); setBatchMode(false); setQuery(""); setSearch("");
    setData(emptyResult);
  });
  // Send only this dialog's own field. The host keeps the fields it owns, so
  // enrolling cannot undo a pause or drop another conversation.
  const saveSettings = async (patch: { sessionEnrollment: { id: string; enrolled: boolean } } | { assistantEnabled: boolean } | { assistantCrossProjectRead: boolean }) => {
    if (operationInFlight.current) return;
    operationInFlight.current = true; setBusy(true); setError("");
    const context = viewContext.current;
    try {
      await api.memorySettingsSet(patch);
      if (!mounted.current || context !== viewContext.current) return;
      const next = await api.memorySettingsGet(sessionId ?? "");
      if (mounted.current && context === viewContext.current) setSettings(next);
    } catch { if (mounted.current && context === viewContext.current) fail(); } finally { operationInFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const mutate = async (action: "save" | "accept" | "reject" | "update" | "forget" | "restore") => {
    if (operationInFlight.current || (!selected && !creating)) return;
    const confidence = draft.confidence.trim() ? Number(draft.confidence) : undefined;
    if (["save", "accept", "update"].includes(action) && (!draft.title.trim() || !draft.content.trim() || (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)))) {
      setError(t("memoryManager.invalidDraft")); return;
    }
    operationInFlight.current = true; selectionIntent.current++; request.current++;
    setBusy(true); setLoading(false); setError("");
    const context = viewContext.current;
    try {
      const structuredFields = creating || !isCandidate(selected)
        ? {
            status: draft.status,
            ...(draft.topicKey.trim() || action === "update" ? { topicKey: draft.topicKey.trim() || null } : {}),
            ...(draft.projectTag.trim() || action === "update" ? { projectTag: draft.projectTag.trim() || null } : {}),
            ...(profile || action === "update" ? { profileSection: draft.profileSection } : {}),
          }
        : {};
      const result = await api.manageMemory({ action, id: selected?.id, scope: scope || "global", scopeKey: partition, sourceSessionId: source, title: draft.title, content: draft.content, kind: draft.kind, confidence: confidence ?? null, pinned: draft.pinned, ...structuredFields, ...(selected && "revision" in selected ? { revision: selected.revision } : {}) });
      if (!mounted.current || context !== viewContext.current) return;
      if (profile) {
        setLoading(true);
        if (result.memory?.status === "active") choose(result.memory, result.origin ?? origin);
        else clearSelection();
      } else if (result.memory) { choose(result.memory, result.origin ?? origin); setTab("memories"); setQuery(""); setSearch(""); setOffset(0); }
      else clearSelection();
      setConfirmDelete(false); setNotice(result.exportWarning ? t("memoryManager.exportWarning") : action === "reject" ? t("memoryManager.candidateRejectedNotice") : t("memoryManager.changesSaved"));
      setRevision((n) => n + 1);
      void useAppStore.getState?.()?.refreshNotifications?.().catch(() => undefined);
    } catch { if (mounted.current && context === viewContext.current) fail(); } finally { operationInFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const runBatch = async (action: "forgetBatch" | "archiveBatch" | "forgetFiltered") => {
    if (operationInFlight.current) return;
    if (action !== "forgetFiltered" && !checkedIds.length) return;
    operationInFlight.current = true; selectionIntent.current++; request.current++;
    setBusy(true); setLoading(false); setError("");
    const context = viewContext.current;
    try {
      const payload = action === "forgetFiltered"
        ? { action, scope, sourceSessionId: source, ...(partition ? { scopeKey: partition } : {}), ...(date ? { date } : {}), ...(statusFilter ? { status: statusFilter } : {}), query: search }
        : action === "archiveBatch"
          ? { action, ids: checkedIds, status: "done" }
          : { action, ids: checkedIds };
      const result = await api.manageMemory(payload);
      if (!mounted.current || context !== viewContext.current) return;
      clearSelection();
      const count = action === "archiveBatch" ? (result.updatedCount ?? checkedIds.length) : (result.forgottenCount ?? checkedIds.length);
      setNotice(action === "archiveBatch" ? t("memoryManager.batchArchivedNotice", { count }) : t("memoryManager.batchDeletedNotice", { count }));
      setRevision((n) => n + 1);
    } catch { if (mounted.current && context === viewContext.current) fail(); } finally { operationInFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const candidate = isCandidate(selected);
  const selectedMemory = selected && !isCandidate(selected) ? selected : null;
  const isDeleted = !!selectedMemory && !!selectedMemory.deletedAt;
  const saveCrossProjectRead = (checked: boolean) => saveSettings({ assistantCrossProjectRead: checked });
  // This dialog owns one conversation. It only enrolls or removes that
  // conversation; the feature-level switch belongs to Settings and is passed
  // through unchanged so the dialog never flips state for other sessions.
  const enrolled = !!settings && !!sessionId && settings.sessionIds.includes(sessionId);
  // The control answers "is this conversation enrolled", which stays true while the
  // feature is paused globally; the paused notice explains the missing effect.
  const switchOn = settings?.assistant ? settings.assistantEnabled !== false : enrolled;
  const toggleActive = (next: boolean) => {
    if (!settings) return;
    if (settings.assistant) { void saveSettings({ assistantEnabled: next }); return; }
    if (!sessionId) return;
    // Submit this conversation's membership only; the host merges it into the
    // stored list so two dialogs cannot overwrite each other.
    void saveSettings({ sessionEnrollment: { id: sessionId, enrolled: next } });
  };
  const items = profile && !profileLoaded ? [] : (tab === "candidates" ? data.candidates : data.memories).slice(0, PAGE_SIZE);
  const displayItems = items;
  const total = tab === "audit" ? (data.entries ?? []).length : tab === "candidates" ? data.candidateTotal : data.total;
  const canClearFiltered = tab === "memories" && !deleted && total > 0 && !!(scope || source || partition || date || statusFilter || search);
  const changePage = (next: number) => {
    if (operationInFlight.current || loading) return;
    request.current++; clearSelection(); setLoading(true); setOffset(next);
  };
  const addMemory = () => {
    if (operationInFlight.current) return;
    if (scope && scope !== "global" && !partition) { setError(t("memoryManager.partitionRequired")); return; }
    selectionIntent.current++; deepLinkPending.current = false;
    setTab("memories"); setSelected(null); setOrigin(null); setConfirmDelete(false); setNotice("");
    setDraft({ title: "", content: "", kind: "fact", status: "active", topicKey: "", projectTag: "", profileSection: "personal", confidence: "", pinned: false });
    setCreating(true); setEditing(true); setDetailOpen(true); setError("");
  };
  const pageIds = tab === "memories" ? items.map((item) => item.id) : [];
  const allPageChecked = pageIds.length > 0 && pageIds.every((id) => checkedIds.includes(id));
  const toggleCheck = (id: string) => {
    setConfirmBatchDelete(false);
    setCheckedIds((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]);
  };
  const toggleSelectPage = () => {
    setConfirmBatchDelete(false);
    setCheckedIds(allPageChecked ? [] : pageIds);
  };
  const pages = <nav className="memory-manager-pages" aria-label={t("memoryManager.pages")}>
    <Button variant="ghost" disabled={busy || loading || offset === 0} onClick={() => changePage(Math.max(0, offset - PAGE_SIZE))}>{t("memoryManager.previous")}</Button>
    <span>{total ? `${Math.floor(offset / PAGE_SIZE) + 1} / ${Math.ceil(total / PAGE_SIZE)}` : "0 / 0"}</span>
    <Button variant="ghost" disabled={busy || loading || offset + PAGE_SIZE >= total} onClick={() => changePage(offset + PAGE_SIZE)}>{t("memoryManager.next")}</Button>
  </nav>;
  if (leavingProfile) return null;
  return <CentralDialog onClose={() => { if (!operationInFlight.current) onClose(); }}>
    <section className="dialog memory-manager-dialog" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("memoryManager.title")} onClick={(e) => e.stopPropagation()}>
      <header className="dialog-header">
        <div><h2>{t("memoryManager.title")}</h2><p>{t("memoryManager.description")}</p></div>
        <div className="memory-manager-header-actions" role="group" aria-label={t("memoryManager.settings")}>
          {settings && (settings.assistant || liveSession) ? <label className="memory-manager-switch" title={settings.assistant ? t("memoryManager.crossProjectHelp") : t("memoryManager.activeMemoryHelp")}><input type="checkbox" role="switch" disabled={busy} checked={switchOn} onChange={(e) => void toggleActive(e.target.checked)} />{settings.assistant ? t("memoryManager.assistantMemory") : t("memoryManager.sessionMemory")}</label> : null}
          {settings && !settings.assistant && !settings.enabled ? <span className="memory-manager-paused">{enrolled ? t("memoryManager.pausedEnrolled") : t("memoryManager.paused")}</span> : null}
          {settings?.assistant ? <label className="memory-manager-switch"><input type="checkbox" disabled={busy} checked={!!settings.assistantCrossProjectRead} onChange={(e) => void saveCrossProjectRead(e.target.checked)} />{t("memoryManager.crossProjectRead")}</label> : null}
          <Button variant="ghost" disabled={busy} onClick={() => { if (!operationInFlight.current) onClose(); }}>{t("memoryManager.close")}</Button>
        </div>
      </header>
      <div className="memory-manager-toolbar">
        {profile ? <p className="memory-profile-help">{t("memoryManager.profileHelp")}</p> : tab !== "audit" ? <div className="memory-manager-filters">
          <select title={source ? labelOrigin(data.sources.find((item) => item.sessionId === source)) : t("memoryManager.allConversations")} aria-label={t("memoryManager.sourceConversation")} value={source} disabled={busy} onChange={(e) => filter(() => setSource(e.target.value))}><option value="">{t("memoryManager.allConversations")}</option>{source && !data.sources.some((s) => s.sessionId === source) ? <option value={source}>{t("memoryManager.selectedConversation")}</option> : null}{data.sources.map((o) => <option key={o.sessionId} value={o.sessionId}>{labelOrigin(o)}</option>)}</select>
          {scope && scope !== "global" && scope !== "daily" ? <select aria-label={t("memoryManager.partition")} value={partition} disabled={busy} onChange={(e) => filter(() => setPartition(e.target.value))}><option value="">{t("memoryManager.allPartitions")}</option>{partitionsOf(scope).map((p) => <option key={p.scopeKey} value={p.scopeKey}>{labelPartition(p.scope, p.scopeKey)}</option>)}</select> : null}
          {dayFilter && days.length ? <select aria-label={t("memoryManager.day")} value={date} disabled={busy} onChange={(e) => filter(() => pickDay(e.target.value))}><option value="">{t("memoryManager.allDays")}</option>{days.map((day) => <option key={day} value={day}>{day}</option>)}</select> : null}
          {tab === "memories" ? <select aria-label={t("memoryManager.statusFilter")} value={statusFilter} disabled={busy} onChange={(e) => filter(() => setStatusFilter(e.target.value as StatusFilter))}>
            <option value="">{t("memoryManager.statusAll")}</option>
            <option value="hot">{t("memoryManager.statusHot")}</option>
            <option value="cold">{t("memoryManager.statusCold")}</option>
            {MEMORY_STATUSES.map((s) => <option key={s} value={s}>{labelStatus(s)}</option>)}
          </select> : null}
          <label><input type="checkbox" checked={deleted} disabled={busy} onChange={(e) => filter(() => { setDeleted(e.target.checked); if (e.target.checked) setBatchMode(false); })} />{t("memoryManager.showDeleted")}</label>
        </div> : <div />}
        <div className="memory-manager-toolbar-actions">
          <div className="memory-manager-search"><Input disabled={busy || loading} aria-label={t("memoryManager.searchPlaceholder")} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") filter(() => setSearch(query.trim())); }} placeholder={t("memoryManager.searchPlaceholder")} /><Button variant="ghost" disabled={busy} onClick={() => filter(() => setSearch(query.trim()))}>{t("memoryManager.search")}</Button></div>
          <Button variant="ghost" disabled={busy} onClick={() => { if (!operationInFlight.current) setRevision((n) => n + 1); }}>{t("memoryManager.refresh")}</Button>
          {!profile && <Button disabled={busy} onClick={addMemory}>{t("memoryManager.add")}</Button>}
        </div>
      </div>
      {error ? <div className="memory-manager-toast" role="alert"><span>{error}</span><button type="button" className="memory-manager-toast-close" aria-label={t("memoryManager.close")} onClick={() => setError("")}>×</button></div> : null}
      {!error && notice ? <div className="memory-manager-toast" role="status"><span>{notice}</span><button type="button" className="memory-manager-toast-close" aria-label={t("memoryManager.close")} onClick={() => setNotice("")}>×</button></div> : null}
      <div className={`memory-manager-body${profile ? " memory-manager-profile-open" : ""}${detailOpen && tab !== "audit" && (!profile || editing) ? " memory-manager-detail-open" : ""}`}>
        <nav className="memory-manager-categories" aria-label={t("memoryManager.categories")}>
          <span className="memory-manager-eyebrow">{t("memoryManager.library")}</span>
          {settings?.assistant && sessionId && <button type="button" disabled={busy} aria-current={profile ? "page" : undefined} onClick={openProfile}>{t("memoryManager.profile")}</button>}
          {(["", "global", "project", "daily", "session"] as Scope[]).map((s) => <button type="button" key={s || "all"} disabled={busy} aria-current={tab === "memories" && scope === s ? "page" : undefined} onClick={() => filter(() => { setTab("memories"); setScope(s); setPartition(""); if (s !== "" && s !== "daily") setDate(""); })}>{s ? labelScope(s) : t("memoryManager.allMemories")}</button>)}
          <span className="memory-manager-eyebrow">{t("memoryManager.activity")}</span>
          <button type="button" disabled={busy} aria-current={tab === "candidates" ? "page" : undefined} onClick={() => filter(() => setTab("candidates"))}>{t("memoryManager.pending")}<span>{data.candidateTotal}</span></button>
          <button type="button" disabled={busy} aria-current={tab === "audit" ? "page" : undefined} onClick={() => filter(() => setTab("audit"))}>{t("memoryManager.audit")}</button>
        </nav>
        {profile && !editing && <PersonalProfileDocument
          memories={profileLoaded ? data.memories : []} origins={data.origins} loading={loading} loaded={profileLoaded} busy={busy}
          labelSection={labelProfileSection} labelOrigin={labelOrigin} renderTimestamp={renderTimestamp}
          onEdit={(memory) => { if (operationInFlight.current) return; choose(memory, data.origins.find((o) => o.entityId === memory.id)); setEditing(true); }}
        />}
        {!profile && <div className={`memory-manager-list-pane${tab === "audit" ? " memory-manager-audit-pane" : ""}`}>
          <div className="memory-manager-list-heading">
            <h3>{tab === "audit" ? t("memoryManager.audit") : tab === "candidates" ? t("memoryManager.pending") : scope ? labelScope(scope) : t("memoryManager.allMemories")}</h3>
            <div className="memory-manager-list-heading-actions">
              <span>{total}</span>
              {tab === "memories" && !deleted && total > 0 ? <Button variant="ghost" disabled={busy} onClick={() => { setBatchMode((on) => !on); setCheckedIds([]); setConfirmBatchDelete(false); setConfirmClearFiltered(false); }}>{batchMode ? t("memoryManager.batchDone") : t("memoryManager.batchMode")}</Button> : null}
            </div>
          </div>
          {batchMode && tab === "memories" && !deleted ? <div className="memory-manager-batch-bar">
            <Button variant="ghost" disabled={busy || !pageIds.length} onClick={toggleSelectPage}>{allPageChecked ? t("memoryManager.batchClearSelection") : t("memoryManager.batchSelectPage")}</Button>
            {checkedIds.length > 0 ? <>
              <Button variant="ghost" disabled={busy} onClick={() => void runBatch("archiveBatch")}>{t("memoryManager.batchArchive", { count: checkedIds.length })}</Button>
              <Button variant="ghost" className={confirmBatchDelete ? "memory-manager-danger-confirm" : undefined} disabled={busy} onClick={() => { if (confirmBatchDelete) void runBatch("forgetBatch"); else setConfirmBatchDelete(true); }}>{confirmBatchDelete ? t("memoryManager.batchConfirmDelete", { count: checkedIds.length }) : t("memoryManager.batchDelete", { count: checkedIds.length })}</Button>
            </> : canClearFiltered ? <Button variant="ghost" className={confirmClearFiltered ? "memory-manager-danger-confirm" : undefined} disabled={busy} onClick={() => { if (confirmClearFiltered) void runBatch("forgetFiltered"); else setConfirmClearFiltered(true); }}>{confirmClearFiltered ? t("memoryManager.confirmClearFiltered", { count: total }) : t("memoryManager.clearFiltered", { count: total })}</Button> : null}
          </div> : null}
          <div className="memory-manager-list" aria-busy={loading}>
            {loading ? <p role="status">{t("memoryManager.loading")}</p> : tab === "audit" ? <div className="memory-manager-audit">{(data.entries ?? []).slice(offset, offset + PAGE_SIZE).map((e) => <article key={e.id}><strong>{({ memory_candidate_saved: t("memoryManager.auditCandidateSaved"), memory_candidate_created: t("memoryManager.auditCandidateCreated"), memory_candidate_rejected: t("memoryManager.auditCandidateRejected"), memory_updated: t("memoryManager.auditMemoryUpdated"), memory_forgotten: t("memoryManager.auditMemoryDeleted"), memory_restored: t("memoryManager.auditMemoryRestored") } as Record<string, string>)[e.kind] ?? t("memoryManager.auditOperation")}</strong>{renderTimestamp(e.ts)}</article>)}{!total && <p>{t("memoryManager.empty")}</p>}</div> : <>
              {displayItems.map((item) => {
                const mem = isCandidate(item) ? null : item;
                const rowButton = <button disabled={busy} key={item.id} type="button" aria-current={selected?.id === item.id ? "true" : undefined} className={`memory-manager-row ${selected?.id === item.id ? "active" : ""}`} onClick={() => { if (!operationInFlight.current) choose(item, data.origins.find((o) => o.entityId === item.id)); }}>
                  <strong>{item.title}</strong>
                  <small>
                    <span>{labelScope(item.scope)}{mem?.deletedAt ? t("memoryManager.deletedSuffix") : ""}</span>
                    {mem?.status ? <span className="memory-manager-badge" data-status={mem.status}>{labelStatus(mem.status)}</span> : null}
                    {mem?.projectTag ? <span className="memory-manager-badge">{mem.projectTag}</span> : null}
                  </small>
                </button>;
                return batchMode && tab === "memories" && !deleted
                  ? <div key={item.id} className="memory-manager-row-select"><input type="checkbox" aria-label={item.title} disabled={busy} checked={checkedIds.includes(item.id)} onChange={() => toggleCheck(item.id)} />{rowButton}</div>
                  : rowButton;
              })}
              {!items.length ? <p>{t("memoryManager.empty")}</p> : null}
            </>}
          </div>
          {pages}
        </div>}
        {tab !== "audit" && (!profile || editing) && <div className="memory-manager-editor">
          {!profile && <button type="button" className="memory-manager-back" disabled={busy || editing || creating} onClick={() => { if (operationInFlight.current || editing || creating) return; setDetailOpen(false); }}>{t("memoryManager.back")}</button>}
          {selected || creating ? <>
            <div className="memory-manager-detail-header"><span className="memory-manager-eyebrow">{candidate ? t("memoryManager.confirmCandidate") : creating ? t("memoryManager.add") : t("memoryManager.savedMemory")}</span><h3 ref={detailHeading} tabIndex={-1}>{creating ? t("memoryManager.add") : selected?.title}</h3><p className="memory-manager-meta">{labelScope(selected?.scope ?? (scope || "global"))}{selectedMemory?.status ? ` · ${labelStatus(selectedMemory.status)}` : ""}{selectedMemory?.projectTag ? ` · ${selectedMemory.projectTag}` : ""}{isDeleted ? t("memoryManager.deletedSuffix") : ""}</p></div>
            {candidate && <p className="memory-manager-candidate-notice">{t("memoryManager.candidateReview")}</p>}
            {editing || creating ? <fieldset disabled={busy || isDeleted} className="memory-manager-fields">
              <label>{t("memoryManager.titleField")}<Input aria-label={t("memoryManager.titleField")} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
              <label>{t("memoryManager.content")}<Textarea aria-label={t("memoryManager.content")} rows={10} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} /></label>
              <div className="memory-manager-fields-extra">
                <label>{t("memoryManager.kind")}<select aria-label={t("memoryManager.kind")} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>{["fact", "preference", "decision", "procedure", "constraint"].map((k) => <option key={k} value={k}>{labelKind(k)}</option>)}</select></label>
                {!candidate ? <label>{t("memoryManager.statusFilter")}<select aria-label={t("memoryManager.statusFilter")} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as DurableMemoryStatus })}>{MEMORY_STATUSES.map((s) => <option key={s} value={s}>{labelStatus(s)}</option>)}</select></label> : null}
                {profile ? <label>{t("memoryManager.profileSection")}<select aria-label={t("memoryManager.profileSection")} value={draft.profileSection} onChange={(e) => setDraft({ ...draft, profileSection: e.target.value as NonNullable<DurableMemory["profileSection"]> })}>{profileSectionOrder.map((section) => <option key={section} value={section}>{labelProfileSection(section)}</option>)}</select></label> : null}
                {!candidate ? <label>{t("memoryManager.topicKey")}<Input aria-label={t("memoryManager.topicKey")} placeholder={t("memoryManager.topicKeyPlaceholder")} value={draft.topicKey} onChange={(e) => setDraft({ ...draft, topicKey: e.target.value })} /></label> : null}
                {!candidate ? <label>{t("memoryManager.projectTag")}<Input aria-label={t("memoryManager.projectTag")} placeholder={t("memoryManager.projectTagPlaceholder")} value={draft.projectTag} onChange={(e) => setDraft({ ...draft, projectTag: e.target.value })} /></label> : null}
                <label>{t("memoryManager.confidence")}<Input type="number" min="0" max="1" step="0.1" value={draft.confidence} onChange={(e) => setDraft({ ...draft, confidence: e.target.value })} /></label>
                {!candidate ? <label className="memory-manager-check"><input type="checkbox" checked={draft.pinned} onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })} />{t("memoryManager.pin")}</label> : null}
              </div>
            </fieldset> : <div className="memory-manager-reading"><Markdown source={selected?.content ?? ""} /></div>}
            {!editing && !creating && selected && <dl className="memory-manager-facts">
              <div className="memory-manager-fact-wide"><dt>{t("memoryManager.sourceConversation")}</dt><dd>{labelOrigin(origin)}</dd></div>
              <div><dt>{t("memoryManager.createdAt")}</dt><dd>{renderTimestamp(selected.createdAt)}</dd></div>
              <div><dt>{t("memoryManager.updatedAt")}</dt><dd>{renderTimestamp(selected.updatedAt)}</dd></div>
              {selected.scope === "daily" && labelDay(selected.scopeKey) ? <div><dt>{t("memoryManager.partitionDate")}</dt><dd>{labelDay(selected.scopeKey)}</dd></div> : null}
              {profile && selectedMemory ? <div><dt>{t("memoryManager.profileSection")}</dt><dd>{labelProfileSection(selectedMemory.profileSection)}</dd></div> : null}
              <div><dt>{t("memoryManager.kind")}</dt><dd>{labelKind(selected.kind)}</dd></div>
              {selectedMemory ? <div><dt>{t("memoryManager.statusFilter")}</dt><dd>{labelStatus(selectedMemory.status)}</dd></div> : null}
              {selectedMemory?.topicKey ? <div><dt>{t("memoryManager.topicKey")}</dt><dd>{selectedMemory.topicKey}</dd></div> : null}
              {selectedMemory?.projectTag ? <div><dt>{t("memoryManager.projectTag")}</dt><dd>{selectedMemory.projectTag}</dd></div> : null}
              <div><dt>{t("memoryManager.confidence")}</dt><dd>{selected.confidence ?? t("memoryManager.notSpecified")}</dd></div>
              <div><dt>{t("memoryManager.source")}</dt><dd>{selected.source}</dd></div>
              <div><dt>{selected.scope === "daily" ? t("memoryManager.partitionDate") : t("memoryManager.partition")}</dt><dd>{labelPartition(selected.scope, selected.scopeKey)}</dd></div>
              {"revision" in selected && <><div><dt>{t("memoryManager.revision")}</dt><dd>{selected.revision}</dd></div><div><dt>{t("memoryManager.pin")}</dt><dd>{selected.pinned ? t("memoryManager.yes") : t("memoryManager.no")}</dd></div></>}
            </dl>}
            <div className="memory-manager-actions">
              {creating ? <Button disabled={busy} onClick={() => void mutate("save")}>{t("memoryManager.saveCreate")}</Button> : candidate ? <><Button disabled={busy} onClick={() => void mutate("accept")}>{t("memoryManager.confirmSave")}</Button><Button variant="ghost" disabled={busy} onClick={() => void mutate("reject")}>{t("memoryManager.reject")}</Button></> : isDeleted ? <Button disabled={busy} onClick={() => void mutate("restore")}>{t("memoryManager.restore")}</Button> : <>
                {editing ? <Button disabled={busy} onClick={() => void mutate("update")}>{t("memoryManager.saveUpdate")}</Button> : <Button disabled={busy} onClick={() => { if (!operationInFlight.current) { selectionIntent.current++; setEditing(true); setConfirmDelete(false); } }}>{t("memoryManager.edit")}</Button>}
                <Button variant="ghost" disabled={busy} onClick={() => { if (!operationInFlight.current) { if (confirmDelete) void mutate("forget"); else setConfirmDelete(true); } }}>{confirmDelete ? t("memoryManager.confirmDelete") : t("memoryManager.delete")}</Button>
              </>}
              {candidate && !editing && <Button variant="ghost" disabled={busy} onClick={() => { if (!operationInFlight.current) setEditing(true); }}>{t("memoryManager.edit")}</Button>}
              {(editing || creating) && <Button variant="ghost" disabled={busy} onClick={() => { if (operationInFlight.current) return; if (selected) choose(selected, origin); else clearSelection(); }}>{t("memoryManager.cancel")}</Button>}
            </div>
          </> : <div className="memory-manager-empty"><h3>{t("memoryManager.emptyTitle")}</h3><p>{t("memoryManager.emptyHelp")}</p></div>}
        </div>}
      </div>
    </section>
  </CentralDialog>;
}
