import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MessageCircle, RefreshCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AssistantWakeCommand, AssistantWakeFailure, AssistantWakeSnapshot } from "@asterdesk/shared";
import { normalizeAssistantWakeFailure } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { CentralDialog } from "./CentralDialog";
import { Button } from "./ui";
import "./assistant-wake-panel.css";

const ns = "assistantWake";
const validMinutes = (value: string, max: number) => value.trim() !== "" &&
  Number.isInteger(Number(value)) && Number(value) >= 5 && Number(value) <= max;

function FailureDetails({ failure }: { failure: AssistantWakeFailure }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return <div className="assistant-wake-failure">
    <Button type="button" variant="ghost" aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(value => !value)}>{t(`${ns}.failureDetails`)}</Button>
    <div id={detailsId} hidden={!expanded}>
      {expanded && <>
        <p>{t(`${ns}.failureMessages.${failure.code}`)}</p>
        <dl>
          <dt>{t(`${ns}.failurePhase`)}</dt><dd>{t(`${ns}.failurePhases.` + failure.phase)}</dd>
          <dt>{t(`${ns}.failureRequest`)}</dt><dd>{failure.request}</dd>
          <dt>{t(`${ns}.failureCode`)}</dt><dd>{failure.code}</dd>
          {failure.status !== undefined && <><dt>{t(`${ns}.failureStatus`)}</dt><dd>{failure.status}</dd></>}
          {failure.reason !== undefined && <><dt>{t(`${ns}.failureReason`)}</dt><dd>{t(`${ns}.failureReasons.${failure.reason}`)}</dd></>}
          {failure.stopReason !== undefined && <><dt>{t(`${ns}.failureStopReason`)}</dt><dd>{failure.stopReason}</dd></>}
          {failure.endTurn !== undefined && <><dt>{t(`${ns}.failureEndTurn`)}</dt><dd>{t(`${ns}.${failure.endTurn ? "failureBooleanTrue" : "failureBooleanFalse"}`)}</dd></>}
          {failure.textChars !== undefined && <><dt>{t(`${ns}.failureTextChars`)}</dt><dd>{failure.textChars}</dd></>}
        </dl>
      </>}
    </div>
  </div>;
}

/** Opening this panel reads state only; consent and model use are separate actions. */
export function AssistantWakePanel({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className="assistant-topbar-icon-btn"
      aria-label={t(`${ns}.title`)} title={t(`${ns}.title`)}
      aria-haspopup="dialog" aria-expanded={open} data-open={open} onClick={() => setOpen(true)}>
      <MessageCircle size={16} aria-hidden="true" />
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
  const idleId = useId(), intervalId = useId(), settingsHelpId = useId(), settingsErrorId = useId();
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
  const [idleMinutes, setIdleMinutes] = useState("45");
  const [intervalMinutes, setIntervalMinutes] = useState("120");
  const [settingsError, setSettingsError] = useState(false);
  const [saved, setSaved] = useState(false);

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

  const request = useCallback(async (input: AssistantWakeCommand) => {
    if (locked.current) return;
    const owner = generation.current;
    const current = () => generation.current === owner;
    locked.current = true;
    setBusy(true);
    setError("");
    setSaved(false);
    const accept = (next: AssistantWakeSnapshot) => {
      if (next.sessionId !== sessionId) {
        setSnapshot(null);
        setError("sessionChanged");
        return false;
      }
      setSnapshot(next);
      setIdleMinutes(String(next.state.idleMinutes ?? 45));
      setIntervalMinutes(String(next.state.intervalMinutes ?? 120));
      setSettingsError(false);
      return true;
    };
    try {
      const next = await api.assistantWake(input);
      if (current() && accept(next) && input.kind === "wake.configure" && input.idleMinutes !== undefined) setSaved(true);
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
  const failure = normalizeAssistantWakeFailure(state?.lastFailure);
  // Legacy appointment consent never authorizes idle checks or manual model use.
  const enabled = Boolean(state?.enabled && state.policy === "idle-v1");
  const status = !enabled ? "disabled" : state?.paused ? "paused" : state?.waiting ? "waiting" :
    (state?.cycleChecks ?? 0) >= 2 ? "exhausted" : snapshot?.status ?? "scheduled";
  const canRun = Boolean(enabled && !busy && !["paused", "waiting", "exhausted", "busy", "no_owner", "disabled"].includes(status));
  const dirty = idleMinutes !== String(state?.idleMinutes ?? 45) || intervalMinutes !== String(state?.intervalMinutes ?? 120);
  const dismissConfirmation = () => { setConfirmRun(false); runButton.current?.focus(); };
  const close = () => { if (confirmRun) dismissConfirmation(); else onClose(); };

  return <CentralDialog onClose={close}>
    <section ref={dialog} className="dialog assistant-wake-panel" role="dialog" aria-modal="true"
      aria-labelledby={headingId} aria-describedby={helpId} tabIndex={-1}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? [])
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
          <p>{t(`${ns}.confirmRules`)}</p>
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
            <p>{t(`${ns}.reminders`)}</p>
          </div>
          <div className="assistant-wake-controls">
            <strong role="status">{t(`${ns}.${busy ? "loading" : !state ? "unavailable" : "statuses." + status}`)}</strong>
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
              <Button type="button" variant={enabled ? "secondary" : "primary"} disabled={busy}
                onClick={() => void request({ kind: "wake.configure", expectedRevision: state.revision,
                  ...(enabled ? { enabled: false } : { enabled: true, policy: "idle-v1" }) })}>
                {t(`${ns}.${enabled ? "disable" : "enable"}`)}
              </Button>
              {enabled && <Button type="button" variant="secondary" disabled={busy}
                onClick={() => void request({ kind: "wake.configure", expectedRevision: state.revision, paused: !state.paused })}>
                {t(`${ns}.${state.paused ? "resume" : "pause"}`)}
              </Button>}
            </div>
            <p className="assistant-wake-help">{t(`${ns}.pauseHelp`)}</p>
            {state.waiting && <p className="assistant-wake-notice">{t(`${ns}.waitingHelp`)}</p>}
            <form className="assistant-wake-settings" noValidate onSubmit={event => {
              event.preventDefault();
              if (busy || !dirty) return;
              if (!validMinutes(idleMinutes, 720) || !validMinutes(intervalMinutes, 1440)) { setSettingsError(true); return; }
              void request({ kind: "wake.configure", expectedRevision: state.revision,
                idleMinutes: Number(idleMinutes), intervalMinutes: Number(intervalMinutes) });
            }}>
              <h3>{t(`${ns}.settings`)}</h3>
              <p id={settingsHelpId} className="assistant-wake-help">{t(`${ns}.settingsHelp`)}</p>
              <div className="assistant-wake-fields">
                <label htmlFor={idleId}>{t(`${ns}.idleMinutes`)}
                  <input id={idleId} type="number" min={5} max={720} step={1} required value={idleMinutes} disabled={busy}
                    aria-describedby={`${settingsHelpId}${settingsError ? " " + settingsErrorId : ""}`}
                    aria-invalid={settingsError && !validMinutes(idleMinutes, 720)}
                    onChange={event => { setIdleMinutes(event.target.value); setSettingsError(false); setSaved(false); }} />
                </label>
                <label htmlFor={intervalId}>{t(`${ns}.intervalMinutes`)}
                  <input id={intervalId} type="number" min={5} max={1440} step={1} required value={intervalMinutes} disabled={busy}
                    aria-describedby={`${settingsHelpId}${settingsError ? " " + settingsErrorId : ""}`}
                    aria-invalid={settingsError && !validMinutes(intervalMinutes, 1440)}
                    onChange={event => { setIntervalMinutes(event.target.value); setSettingsError(false); setSaved(false); }} />
                </label>
              </div>
              {settingsError && <p id={settingsErrorId} role="alert">{t(`${ns}.settingsError`)}</p>}
              <Button type="submit" variant="secondary" disabled={busy || !dirty}>{t(`${ns}.saveSettings`)}</Button>
              {saved && <p role="status" className="assistant-wake-help">{t(`${ns}.saved`)}</p>}
            </form>
            <div className="assistant-wake-budget">
              <p>{t(`${ns}.cycleChecks`, { count: state.cycleChecks ?? 0 })}</p>
              <p>{t(`${ns}.budget`, { used: state.used, day: state.day, zone: state.timeZone })}</p>
              <p>{state.lastOutcome ? t(`${ns}.lastOutcome`, { outcome: t(`${ns}.outcomes.${state.lastOutcome}`) }) : t(`${ns}.noOutcome`)}</p>
              {state.lastOutcomeAt !== undefined && <p>{t(`${ns}.lastOutcomeTime`, { time: formatTime(state.lastOutcomeAt) })}</p>}
            </div>
            {state.lastOutcome === "failed" && failure && <FailureDetails
              key={JSON.stringify([state.lastOutcomeAt, failure])} failure={failure} />}
            <section className="assistant-wake-next" aria-label={t(`${ns}.next`)}>
              <h3>{t(`${ns}.next`)}</h3>
              <p>{status === "scheduled" && state.nextCheckAt !== undefined
                ? t(`${ns}.nextTime`, { time: formatTime(state.nextCheckAt) }) : t(`${ns}.statuses.${status}`)}</p>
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
