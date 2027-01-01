import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AssistantWakeCommand, AssistantWakeFailure, AssistantWakeSnapshot } from "@asterdesk/shared";
import { normalizeAssistantWakeFailure } from "@asterdesk/shared";
import { api } from "../lib/api";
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
  const { t, i18n } = useTranslation();
  const helpId = useId(), runHelpId = useId();
  const idleId = useId(), intervalId = useId(), settingsHelpId = useId(), settingsErrorId = useId();
  const dialog = useRef<HTMLElement>(null);
  const cancelConfirmation = useRef<HTMLButtonElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  const generation = useRef(0);
  const locked = useRef(false);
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
    return () => { generation.current++; };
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
  return (
    <section ref={dialog} className="assistant-wake-panel" aria-describedby={helpId} tabIndex={-1}
      onKeyDown={event => {
        if (confirmRun && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismissConfirmation();
        }
      }}>
      <div className="assistant-wake-body" aria-busy={busy}>
        {confirmRun ? <>
          <h3>{t(`${ns}.confirmTitle`)}</h3>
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
          <div id={helpId} className="assistant-wake-help">
            <p>{t(`${ns}.cost`)}</p>
            <details className="assistant-preferences">
              <summary>{t("assistantPreferences.rules")} <span>{t("assistantPreferences.hours")}</span></summary>
              <p>{t(`${ns}.scope`)}</p>
              <p>{t(`${ns}.limits`)}</p>
              <p>{t(`${ns}.reminders`)}</p>
              {state && <p>{state.day} · {state.timeZone}</p>}
            </details>
          </div>
          {snapshot && state && <>
            <div className="assistant-wake-meters">
              <label>{t(`${ns}.cycleChecks`, { count: state.cycleChecks ?? 0 })}
                <progress max={2} value={state.cycleChecks ?? 0} />
              </label>
              <label>{t(`${ns}.budget`, { used: state.used })}
                <progress max={4} value={state.used} />
              </label>
            </div>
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
            {enabled && state.paused && <p className="assistant-wake-help">{t(`${ns}.pauseHelp`)}</p>}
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
              <p>{state.lastOutcome ? t(`${ns}.lastOutcome`, { outcome: t(`${ns}.outcomes.${state.lastOutcome}`) }) : t(`${ns}.noOutcome`)}</p>
              {state.lastOutcomeAt !== undefined && <p>{t(`${ns}.lastOutcomeTime`, { time: formatTime(state.lastOutcomeAt) })}</p>}
            </div>
            {state.lastOutcome === "failed" && failure && <FailureDetails
              key={JSON.stringify([state.lastOutcomeAt, failure])} failure={failure} />}
            {status === "scheduled" && <section className="assistant-wake-next" aria-label={t(`${ns}.next`)}>
              <h3>{t(`${ns}.next`)}</h3>
              <p>{state.nextCheckAt !== undefined
                ? t(`${ns}.nextTime`, { time: formatTime(state.nextCheckAt) }) : t(`${ns}.statuses.${status}`)}</p>
            </section>}
            <p id={runHelpId} hidden={!canRun} className="assistant-wake-help">{t(`${ns}.runHelp`)}</p>
            <Button ref={runButton} type="button" variant="secondary" disabled={!canRun} aria-describedby={runHelpId}
              onClick={() => setConfirmRun(true)}>{t(`${ns}.runNow`)}</Button>
          </>}
        </>}
      </div>
    </section>
  );
}
