import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MessageCircle, RefreshCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AssistantNaturalFollowUpInput, AssistantNaturalFollowUpSnapshot } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { CentralDialog } from "./CentralDialog";
import { Button } from "./ui";
import "./assistant-natural-follow-ups.css";

const namespace = "assistantNaturalFollowUps";

/** The toolbar entry stays mounted so closing the dialog can restore focus. */
export function AssistantNaturalFollowUps({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className="assistant-topbar-icon-btn"
      aria-label={t(`${namespace}.title`)} title={t(`${namespace}.title`)}
      aria-haspopup="dialog" aria-expanded={open} data-open={open}
      onClick={() => setOpen(true)}>
      <MessageCircle size={16} aria-hidden="true" />
    </button>
    {open && <NaturalFollowUpDialog key={sessionId} sessionId={sessionId}
      onClose={() => setOpen(false)} restoreFocus={() => trigger.current?.focus()} />}
  </>;
}

function NaturalFollowUpDialog({ sessionId, onClose, restoreFocus }: {
  sessionId: string;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const { t, i18n } = useTranslation();
  useBlockingOverlay();
  const headingId = useId();
  const helpId = useId();
  const dialog = useRef<HTMLElement>(null);
  const alive = useRef(false);
  const locked = useRef(false);
  const [snapshot, setSnapshot] = useState<AssistantNaturalFollowUpSnapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const restore = useRef(restoreFocus);
  restore.current = restoreFocus;

  useLayoutEffect(() => {
    alive.current = true;
    dialog.current?.focus();
    return () => {
      alive.current = false;
      restore.current();
    };
  }, []);

  // A single in-flight request owns this mounted session. Closing or switching
  // sessions invalidates callbacks; the bridge does not support cancellation.
  const request = useCallback(async (input: AssistantNaturalFollowUpInput) => {
    if (!alive.current || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    const accept = (next: AssistantNaturalFollowUpSnapshot) => {
      if (next.sessionId !== sessionId) {
        setSnapshot(null);
        setError("sessionChanged");
        return false;
      }
      setSnapshot(next);
      return true;
    };
    try {
      const next = await api.assistantNaturalFollowUp(input);
      if (alive.current) accept(next);
    } catch {
      if (!alive.current) return;
      if (input.action === "snapshot") {
        setSnapshot(null);
        setError("loadError");
      } else {
        // In particular, a CAS conflict must re-read, never replay the mutation.
        try {
          const latest = await api.assistantNaturalFollowUp({ action: "snapshot" });
          if (alive.current && accept(latest)) setError("saveError");
        } catch {
          if (alive.current) {
            setSnapshot(null);
            setError("loadError");
          }
        }
      }
    } finally {
      if (alive.current) {
        locked.current = false;
        setBusy(false);
        if (document.activeElement === document.body) dialog.current?.focus();
      }
    }
  }, [sessionId]);

  useEffect(() => { void request({ action: "snapshot" }); }, [request]);

  const formatTime = (value: number, timeZone?: string) => {
    // Host Local may persist a fixed offset rather than an IANA identifier.
    const offset = timeZone?.match(/^(?:UTC)?([+-])(\d{2}):(\d{2})$/);
    const minutes = offset && Number(offset[2]) <= 23 && Number(offset[3]) < 60
      ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "-" ? -1 : 1)
      : null;
    try {
      return new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
        dateStyle: "medium", timeStyle: "short", timeZone: minutes !== null ? "UTC" : timeZone,
      }).format(value + (minutes ?? 0) * 60_000);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // Preserve the instant explicitly if this browser cannot resolve a stored zone.
      return new Date(value).toISOString();
    }
  };
  const items = snapshot ? [...snapshot.items].sort((a, b) => b.createdAt - a.createdAt || b.sourceSeq - a.sourceSeq) : [];

  return <CentralDialog onClose={onClose}>
    <section ref={dialog} className="dialog assistant-natural-follow-ups" role="dialog" aria-modal="true"
      aria-labelledby={headingId} aria-describedby={helpId} tabIndex={-1}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault(); event.stopPropagation(); onClose();
        }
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
      <header className="natural-follow-ups-header">
        <h2 id={headingId}>{t(`${namespace}.title`)}</h2>
        <Button type="button" variant="ghost" aria-label={t(`${namespace}.close`)} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </Button>
      </header>
      <div className="natural-follow-ups-body">
        <div id={helpId} className="natural-follow-ups-explanation">
          <p>{t(`${namespace}.scope`)}</p>
          <p>{t(`${namespace}.timing`)}</p>
          <p>{t(`${namespace}.feedback`)}</p>
          <p>{t(`${namespace}.limits`)}</p>
        </div>
        <div className="natural-follow-ups-controls">
          <span className="natural-follow-ups-state" role="status">
            {busy ? t(`${namespace}.refreshing`) : snapshot ? t(`${namespace}.${snapshot.enabled ? "enabled" : "disabled"}`) : t(`${namespace}.unavailable`)}
          </span>
          <div className="natural-follow-ups-actions">
            {snapshot && <Button type="button" variant={snapshot.enabled ? "secondary" : "primary"} disabled={busy}
              onClick={() => void request({ action: "setEnabled", enabled: !snapshot.enabled, expectedRevision: snapshot.revision })}>
              {t(`${namespace}.${snapshot.enabled ? "disable" : "enable"}`)}
            </Button>}
            <Button type="button" variant="ghost" disabled={busy} aria-label={t(`${namespace}.refresh`)}
              title={t(`${namespace}.refreshHelp`)} onClick={() => void request({ action: "snapshot" })}>
              <RefreshCw size={14} aria-hidden="true" /> {t(`${namespace}.refresh`)}
            </Button>
          </div>
        </div>
        {error && <div className="natural-follow-ups-error" role="alert">
          <p>{t(`${namespace}.${error}`)}</p>
          <Button type="button" disabled={busy} onClick={() => void request({ action: "snapshot" })}>{t(`${namespace}.retry`)}</Button>
        </div>}
        {snapshot && <div aria-busy={busy}>
          {snapshot.enabled && snapshot.nextCheckAt !== null && <p className="natural-follow-ups-meta">
            {t(`${namespace}.nextCheck`, { time: formatTime(snapshot.nextCheckAt) })}
          </p>}
          {snapshot.rateLimit && <div className="natural-follow-ups-rate-limit">
            <p>{t(`${namespace}.rateUsage`, { used: snapshot.rateLimit.deliveredToday, limit: snapshot.rateLimit.dailyLimit })}</p>
            <p>{t(`${namespace}.rateGap`, { minutes: snapshot.rateLimit.minGapMinutes })}</p>
            {snapshot.rateLimit.nextAllowedAt !== null && <p>{t(`${namespace}.rateNext`, { time: formatTime(snapshot.rateLimit.nextAllowedAt) })}</p>}
          </div>}
          <h3>{t(`${namespace}.latest`)}</h3>
          {items.length === 0 ? <p className="natural-follow-ups-empty">{t(`${namespace}.empty`)}</p> :
            <ul className="natural-follow-ups-list">{items.map(item => <li key={item.id}>
              <strong>{item.summary}</strong>
              <blockquote>{item.quote}</blockquote>
              <div className="natural-follow-ups-item-footer">
                <div className="natural-follow-ups-meta">
                  <span>{t(`${namespace}.statuses.${item.status}`)}</span>
                  {item.targetDate && <time dateTime={item.targetDate}>{t(`${namespace}.targetDate`, { date: item.targetDate })}</time>}
                  <span>{item.windowEndsAt !== undefined
                    ? t(`${namespace}.window`, { start: formatTime(item.dueAt, item.timeZone), end: formatTime(item.windowEndsAt, item.timeZone) })
                    : t(`${namespace}.due`, { time: formatTime(item.dueAt, item.timeZone) })}</span>
                  {item.timeZone && <span>{t(`${namespace}.timeZone`, { zone: item.timeZone, interpolation: { escapeValue: false } })}</span>}
                </div>
                {item.status === "waiting" && <div className="natural-follow-ups-actions">
                  <Button type="button" size="sm" disabled={busy} onClick={() => void request({
                    action: "complete", id: item.id, expectedRevision: item.revision,
                  })}>{t(`${namespace}.complete`)}</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void request({
                    action: "cancel", id: item.id, expectedRevision: item.revision,
                  })}>{t(`${namespace}.cancel`)}</Button>
                </div>}
              </div>
            </li>)}</ul>}
        </div>}
      </div>
    </section>
  </CentralDialog>;
}
