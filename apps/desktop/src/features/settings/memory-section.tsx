import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cx } from "../../components/ui";
import { api } from "../../lib/api";
import { SettingsRow } from "./primitives";

type State = { profileDigest?: boolean; assistantEnabled?: boolean; enabled: boolean; sessionIds: string[] };

const HELP_ID = "memory-master-help";
const ERROR_ID = "memory-master-error";

/**
 * Application-level memory controls.
 *
 * The memory manager dialog owns one conversation and only enrolls or removes
 * that conversation. The feature-level switch is global state, so it lives
 * here: it pauses every enrolled conversation at once without touching the
 * enrollment list, so resuming restores exactly what the user had chosen.
 *
 * Each switch submits only its own field. The host keeps the enrollment list it owns, so
 * this card cannot drop a conversation another surface just added, and the
 * stored result — including ids the host pruned — becomes the rendered state.
 */
export function MemorySettingsCard({ onOpenManager }: { onOpenManager: () => void }) {
  const { t } = useTranslation();
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    // Only the newest load may publish; a superseded response is dropped.
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const next = await api.memorySettingsGet("");
      if (seq !== loadSeq.current) return;
      setState(next);
      setError("");
    } catch (cause) {
      if (seq !== loadSeq.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (patch: { enabled: boolean } | { profileDigest: boolean }) => {
    // A ref guard, not the rendered `busy` flag: two clicks in one tick both
    // read the same stale render and would otherwise submit twice.
    if (inFlight.current || !state) return;
    // Any in-flight reload is older than this write; it must not publish.
    loadSeq.current++;
    inFlight.current = true;
    setBusy(true);
    setError("");
    const previous = state;
    setState({ ...state, ...patch });
    try {
      const stored = await api.memorySettingsSet(patch);
      setState(stored);
    } catch (cause) {
      setState(previous);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const count = state?.sessionIds.length ?? 0;
  return (
    <>
      <SettingsRow
        title={t("memoryManager.masterSwitch")}
        description={
          <>
            <span id={HELP_ID}>{t("memoryManager.masterSwitchHelp", { count })}</span>
            {error ? (
              <span className="settings-inline-error" id={ERROR_ID} role="alert">
                {error}
                {state ? null : (
                  <Button variant="ghost" disabled={loading} onClick={() => void load()}>
                    {t("common.retry")}
                  </Button>
                )}
              </span>
            ) : null}
          </>
        }
      >
        <button
          type="button"
          className={cx("settings-toggle", state?.enabled && "on")}
          role="switch"
          aria-checked={state?.enabled ?? false}
          aria-label={t("memoryManager.masterSwitch")}
          aria-describedby={error ? `${HELP_ID} ${ERROR_ID}` : HELP_ID}
          aria-busy={loading || busy}
          disabled={busy || !state}
          onClick={() => void toggle({ enabled: !state?.enabled })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </SettingsRow>
      <SettingsRow
        title={t("memoryManager.profileDigest")}
        description={<span id="profile-digest-help">{t("memoryManager.profileDigestHelp")}</span>}
      >
        <button
          type="button"
          className={cx("settings-toggle", state?.profileDigest && "on")}
          role="switch"
          aria-checked={state?.profileDigest ?? false}
          aria-label={t("memoryManager.profileDigest")}
          aria-describedby="profile-digest-help"
          disabled={busy || !state || (state.assistantEnabled === false && !state.profileDigest)}
          onClick={() => void toggle({ profileDigest: !state?.profileDigest })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </SettingsRow>
      <SettingsRow
        title={t("memoryManager.recordsTitle")}
        description={t("chat.memoryTool.managementDescription")}
      >
        <Button variant="secondary" onClick={onOpenManager}>
          {t("memoryManager.manageRecords")}
        </Button>
      </SettingsRow>
    </>
  );
}
