import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AlarmClock, RefreshCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AssistantWakeCommand, AssistantWakeSnapshot } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { CentralDialog } from "./CentralDialog";
import { Button } from "./ui";
import "./assistant-wake-panel.css";

const ns = "assistantWake";
type PanelRequest = AssistantWakeCommand | { kind: "cancel"; id: string };

/** Opening this panel reads state only; consent and model use are separate actions. */
export function AssistantWakePanel({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className="assistant-topbar-icon-btn"
      aria-label={t(`${ns}.title`)} title={t(`${ns}.title`)}
      aria-haspopup="dialog" aria-expanded={open} data-open={open} onClick={() => setOpen(true)}>
      <AlarmClock size={16} aria-hidden="true" />
    </button>
    {open && <WakeDialog key={sessionId} sessionId={sessionId} onClose={() => setOpen(false)}
      restoreFocus={() => trigger.current?.focus()} />}
  </>;
}

function WakeDialog({ sessionId, onClose, restoreFocus }: {
  sessionId: string; onClose: () => void; restoreFocus: () => void;
}) {
  const { t, i18n } = useTranslation();
  useBlockingOverlay();
  const headingId = useId(), helpId = useId(), runHelpId = useId();
  const dialog = useRef<HTMLElement>(null);
  const cancelConfirmation = useRef<HTMLButtonElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  const generation = useRef(0);
  const locked = useRef(false);
  const restore = useRef(restoreFocus);
  restore.current = restoreFocus;
  const [snapshot, setSnapshot] = useState<AssistantWakeSnapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [confirmRun, setConfirmRun] = useState(false);

  useLayoutEffect(() => {
    generation.current++;
    locked.current = false;
    dialog.current?.focus();
    return () => { generation.current++; restore.current(); };
  }, []);
  useLayoutEffect(() => {
    if (confirmRun) cancelConfirmation.current?.focus();
    else if (wasConfirming.current) runButton.current?.focus();
    wasConfirming.current = confirmRun;
  }, [confirmRun]);

  const request = useCallback(async (input: PanelRequest) => {
    if (locked.current) return;
    const owner = generation.current;
    const current = () => generation.current === owner;
    locked.current = true;
    setBusy(true);
    setError("");
    const accept = (next: AssistantWakeSnapshot) => {
      if (next.sessionId !== sessionId || (next.pending &&
        (next.pending.sourceSessionId !== sessionId || next.pending.mode !== "wake"))) {
        setSnapshot(null);
        setError("sessionChanged");
        return false;
      }
      setSnapshot(next);
      return true;
    };
    try {
      if (input.kind === "cancel") {
        await api.assistantControl({ id: input.id, action: "cancel" });
        if (!current()) return;
        const next = await api.assistantWake({ kind: "wake.snapshot" });
        if (current()) accept(next);
      } else {
        const next = await api.assistantWake(input);
        if (current()) accept(next);
      }
    } catch {
      if (!current()) return;
      setConfirmRun(false);
      if (input.kind === "wake.snapshot") {
        setSnapshot(null);
        setError("loadError");
      } else {
        // A conflict or an uncertain paid run is never retried automatically.
        try {
          const latest = await api.assistantWake({ kind: "wake.snapshot" });
          if (current() && accept(latest)) setError("saveError");
        } catch {
          if (current()) { setSnapshot(null); setError("loadError"); }
        }
      }
    } finally {
      if (current()) {
        locked.current = false;
        setBusy(false);
        if (document.activeElement === document.body) dialog.current?.focus();
      }
    }
  }, [sessionId]);

  useEffect(() => { void request({ kind: "wake.snapshot" }); }, [request]);

  const formatTime = (value: number) => {
    const zone = snapshot?.state.timeZone;
    const offset = zone?.match(/^(?:UTC)?([+-])(\d{2}):(\d{2})$/);
    const minutes = offset && Number(offset[2]) <= 23 && Number(offset[3]) < 60
      ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "-" ? -1 : 1) : null;
    try {
      return new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
        dateStyle: "medium", timeStyle: "short", timeZone: minutes !== null ? "UTC" : zone,
      }).format(value + (minutes ?? 0) * 60_000);
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      return new Date(value).toISOString();
    }
  };
  const state = snapshot?.state;
  const canRun = Boolean(state?.enabled && !state.paused && !busy);
  const dismissConfirmation = () => { setConfirmRun(false); runButton.current?.focus(); };
  const close = () => { if (confirmRun) dismissConfirmation(); else onClose(); };

  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-wake-panel" role="dialog" aria-modal="true"
      aria-labelledby={headingId} aria-describedby={helpId} tabIndex={-1}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const controls = Array.from(dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
            .filter(node => node.tabIndex !== -1 && !node.closest("[hidden]"));
          const first = controls[0], last = controls.at(-1);
          if (!first || !last) { event.preventDefault(); return; }
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
            event.preventDefault(); last.focus();
          } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) {
            event.preventDefault(); first.focus();
          }
        }
      }}>
      <header className="assistant-wake-header">
        <h2 id={headingId}>{t(`${ns}.${confirmRun ? "confirmTitle" : "title"}`)}</h2>
        <Button type="button" variant="ghost" aria-label={t(`${ns}.close`)} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </Button>
      </header>
      <div className="assistant-wake-body" aria-busy={busy}>
        {confirmRun ? <>
          <p id={helpId}>{t(`${ns}.confirmCost`)}</p>
          <p>{t(`${ns}.confirmPause`)}</p>
          <div className="assistant-wake-actions">
            <Button ref={cancelConfirmation} type="button" variant="secondary" onClick={dismissConfirmation}>
              {t(`${ns}.back`)}
            </Button>
            <Button type="button" disabled={!canRun} onClick={() => {
              if (!snapshot || !canRun) return;
              setConfirmRun(false);
              void request({ kind: "wake.runNow", expectedRevision: snapshot.state.revision, confirmed: true });
            }}>{t(`${ns}.confirmRun`)}</Button>
          </div>
        </> : <>
          <div id={helpId} className="assistant-wake-help">
            <p>{t(`${ns}.scope`)}</p>
            <p>{t(`${ns}.cost`)}</p>
            <p>{t(`${ns}.limits`)}</p>
          </div>
          <div className="assistant-wake-controls">
            <strong role="status">{t(`${ns}.${busy ? "loading" : !state ? "unavailable" :
              !state.enabled ? "off" : state.paused ? "paused" : state.waiting ? "waiting" : "enabled"}`)}</strong>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void request({ kind: "wake.snapshot" })}>
              <RefreshCw size={14} aria-hidden="true" /> {t(`${ns}.refresh`)}
            </Button>
          </div>
          {error && <div className="assistant-wake-error" role="alert">
            <p>{t(`${ns}.${error}`)}</p>
            <Button type="button" disabled={busy} onClick={() => void request({ kind: "wake.snapshot" })}>{t(`${ns}.retry`)}</Button>
          </div>}
          {snapshot && state && <>
            <div className="assistant-wake-actions">
              <Button type="button" variant={state.enabled ? "secondary" : "primary"} disabled={busy}
                onClick={() => void request({ kind: "wake.configure", expectedRevision: state.revision, enabled: !state.enabled })}>
                {t(`${ns}.${state.enabled ? "disable" : "enable"}`)}
              </Button>
              {state.enabled && <Button type="button" variant="secondary" disabled={busy}
                onClick={() => void request({ kind: "wake.configure", expectedRevision: state.revision, paused: !state.paused })}>
                {t(`${ns}.${state.paused ? "resume" : "pause"}`)}
              </Button>}
            </div>
            <p className="assistant-wake-help">{t(`${ns}.pauseHelp`)}</p>
            {state.waiting && <p className="assistant-wake-notice">{t(`${ns}.waitingHelp`)}</p>}
            <div className="assistant-wake-budget">
              <p>{t(`${ns}.budget`, { used: state.used, day: state.day, zone: state.timeZone })}</p>
              <p>{t(`${ns}.silentCount`, { count: state.silentCount })}</p>
              {state.lastRunAt !== undefined && <p>{t(`${ns}.lastRun`, { time: formatTime(state.lastRunAt) })}</p>}
            </div>
            <section className="assistant-wake-pending" aria-label={t(`${ns}.next`)}>
              <h3>{t(`${ns}.next`)}</h3>
              {snapshot.pending ? <>
                <p>{snapshot.pending.startAt !== undefined
                  ? t(`${ns}.nextTime`, { time: formatTime(snapshot.pending.startAt) }) : t(`${ns}.noTime`)}</p>
                <h4>{t(`${ns}.prompt`)}</h4>
                <blockquote>{snapshot.pending.wakePrompt ?? snapshot.pending.objective}</blockquote>
                <Button type="button" variant="secondary" disabled={busy || snapshot.pending.state === "cancelling"}
                  onClick={() => { if (snapshot.pending) void request({ kind: "cancel", id: snapshot.pending.id }); }}>
                  {t(`${ns}.${snapshot.pending.state === "cancelling" ? "cancelling" : "cancelPending"}`)}
                </Button>
              </> : <p className="assistant-wake-help">{t(`${ns}.empty`)}</p>}
            </section>
            <p id={runHelpId} className="assistant-wake-help">{t(`${ns}.runHelp`)}</p>
            <Button ref={runButton} type="button" variant="secondary" disabled={!canRun} aria-describedby={runHelpId}
              onClick={() => setConfirmRun(true)}>{t(`${ns}.runNow`)}</Button>
          </>}
        </>}
      </div>
    </section>
  </CentralDialog>;
}
