import type { SessionExpertBinding, SessionSummary } from "@asterdesk/shared";
import { GraduationCap } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnchoredMenu } from "../../components/settings/AnchoredMenu";
import { api } from "../../lib/api";
import { canUseSessionExperts, isLocalExpertSession } from "../../lib/session-experts";
import { useAppStore } from "../../stores/app-store";
import { useExpertRead } from "./useExpertRead";

export function ExpertPicker({ session, projectPath, assistant }: {
  session?: SessionSummary;
  projectPath: string | null;
  assistant: boolean;
}) {
  const activeId = useAppStore((state) => state.activeSessionId);
  if (!canUseSessionExperts() || assistant || (activeId && (!session || !isLocalExpertSession(session)))) {
    return null;
  }
  return <ProjectExpertPicker key={projectPath} projectPath={projectPath} />;
}

function ProjectExpertPicker({ projectPath }: { projectPath: string | null }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const load = useCallback(() => api.listSessionExperts(projectPath), [projectPath]);
  const { value, failed, loading, retry } = useExpertRead(load);
  const experts = value?.experts ?? [];
  // A failed catalog read does not establish that experts are available.
  if (!open && !experts.length) return null;

  const create = async (binding: SessionExpertBinding) => {
    const state = useAppStore.getState();
    if (creating || loading || (state.activeProjectPath ?? state.workspace?.path ?? null) !== projectPath) return;
    setCreating(true);
    close();
    try {
      await state.newSession({ projectPath, binding });
    } catch (error) {
      console.warn("Could not create expert session", error);
      const current = useAppStore.getState();
      if ((current.activeProjectPath ?? current.workspace?.path ?? null) === projectPath) {
        current.showToast(t("nav.expertCreateFailed"), { variant: "error" });
        retry();
      }
    } finally {
      setCreating(false);
    }
  };
  const label = t("nav.newExpertChat");
  return (
    <AnchoredMenu
      open={open} onClose={close} role="dialog" label={label}
      menuClassName="expert-picker" className="expert-anchor" restoreFocus={!creating}
      trigger={(ref) => (
        <button type="button" ref={ref} className="icon-btn expert-trigger" title={label}
          aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-busy={creating}
          disabled={creating} onClick={() => setOpen(!open)}>
          <GraduationCap size={16} aria-hidden />
        </button>
      )}
    >
      <strong>{label}</strong>
      {loading ? <p role="status">{t("common.loading")}</p> : failed ? (
        <>
          <p role="alert">{t("nav.expertLoadFailed")}</p>
          <button type="button" onClick={retry}>{t("common.retry")}</button>
        </>
      ) : !experts.length ? <p role="status">{t("nav.noExperts")}</p> : (
        experts.map(({ binding, label, description }) => (
          <button type="button" key={JSON.stringify(binding)} onClick={() => void create(binding)}>
            <span>{label}</span>
            {description && <small>{description}</small>}
            <small>{binding.pluginId} · {binding.expertId} · {binding.boundVersion}</small>
          </button>
        ))
      )}
    </AnchoredMenu>
  );
}
