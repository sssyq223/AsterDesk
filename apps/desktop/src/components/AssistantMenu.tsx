import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { Ellipsis, Fingerprint, ListTodo, RotateCcw, UserRound } from "lucide-react";
import { api } from "../lib/api";
import { AnchoredMenu } from "./settings/AnchoredMenu";
import { AssistantPersonaDialog } from "./AssistantPersonaDialog";
import { AssistantRestartDialog } from "./AssistantRestartDialog";
import { AssistantPanel } from "./AssistantPanel";
import { UnifiedMemoryManager } from "./UnifiedMemoryManager";
import "./assistant-menu.css";

type Panel = "persona" | "tasks" | "memory" | "restart" | null;

/** Assistant controls live in the sidebar, not the conversational transcript. */
export function AssistantMenu({ operationBusy = false, beginOperation = () => true, endOperation = () => {}, onRestarted = () => {} }: {
  operationBusy?: boolean; beginOperation?: () => boolean; endOperation?: () => void; onRestarted?: (sessionId: string) => void;
} = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [sessionId, setSessionId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const inFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => {
    const entry = trigger.current?.closest(".sidebar-assistant-entry");
    const contextMenu = (event: Event) => { event.preventDefault(); event.stopPropagation(); setOpen(true); };
    entry?.addEventListener("contextmenu", contextMenu);
    return () => entry?.removeEventListener("contextmenu", contextMenu);
  }, []);
  const closeMenu = useCallback(() => {
    request.current++;
    setOpen(false);
    setError("");
  }, []);
  const closePanel = () => {
    setPanel(null);
    trigger.current?.focus();
  };
  const showPanel = (next: Panel) => {
    if (inFlight.current || operationBusy) return;
    closeMenu();
    setPanel(next);
  };
  const openMemory = async () => {
    if (inFlight.current || operationBusy || !beginOperation()) return;
    inFlight.current = true;
    const current = ++request.current;
    setBusy(true);
    setError("");
    try {
      // Resolve the dedicated assistant, never the currently selected worker.
      const assistant = await api.assistantOpen();
      if (request.current !== current) return;
      setSessionId(assistant.sessionId);
      setBusy(false);
      setOpen(false);
      setPanel("memory");
    } catch (cause) {
      if (request.current !== current) return;
      setBusy(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { inFlight.current = false; setBusy(false); endOperation(); }
  };
  return <>
    <AnchoredMenu open={open} onClose={closeMenu} label={t("assistantPanel.menuLabel")} role="menu"
      menuClassName="assistant-actions-menu" className="assistant-menu-anchor" align="end" restoreFocus={!panel}
      onMenuKeyDown={event => {
        if (event.key === "Tab") { event.preventDefault(); closeMenu(); return; }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
        if (!items.length) return;
        event.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }}
      trigger={ref => <button ref={node => { ref.current = node; trigger.current = node; }} type="button"
        className="sidebar-assistant-tasks assistant-menu-trigger" aria-label={t("assistantPanel.menuLabel")} title={t("assistantPanel.menuLabel")}
        aria-haspopup="menu" aria-expanded={open} onClick={() => open ? closeMenu() : setOpen(true)}
        onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}>
        <Ellipsis size={16} aria-hidden="true" />
      </button>}>
      <button type="button" role="menuitem" disabled={busy || operationBusy} onClick={() => showPanel("persona")}><UserRound size={16} aria-hidden="true" /><span>{t("assistantPanel.settingsLabel")}</span></button>
      <button type="button" role="menuitem" disabled={busy || operationBusy} onClick={() => void openMemory()}><Fingerprint size={16} aria-hidden="true" /><span>{busy ? t("assistantPanel.openingMemory") : t("assistantPanel.memoryLabel")}</span></button>
      <button type="button" role="menuitem" disabled={busy || operationBusy} onClick={() => showPanel("tasks")}><ListTodo size={16} aria-hidden="true" /><span>{t("assistantPanel.tasksLabel")}</span></button>
      <button type="button" role="menuitem" disabled={busy || operationBusy} onClick={() => showPanel("restart")}><RotateCcw size={16} aria-hidden="true" /><span>{t("assistantPanel.restartLabel")}</span></button>
      {error && <p role="alert">{error}</p>}
    </AnchoredMenu>
    {panel === "restart" && <AssistantRestartDialog onClose={closePanel} beginOperation={beginOperation} endOperation={endOperation} onRestarted={onRestarted} />}
    {panel === "persona" && <AssistantPersonaDialog onClose={closePanel} />}
    {panel === "tasks" && <AssistantPanel onClose={closePanel} />}
    {panel === "memory" && sessionId && <UnifiedMemoryManager sessionId={sessionId} onClose={closePanel} />}
  </>;
}
