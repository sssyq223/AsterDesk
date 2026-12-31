import type { SessionSummary } from "@asterdesk/shared";
import { GraduationCap } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { canUseSessionExperts, isLocalExpertSession } from "../../lib/session-experts";
import { useExpertRead } from "./useExpertRead";
import { ExpertConfirmation } from "./ExpertConfirmation";
import { useExpertConfirmation } from "./useExpertConfirmation";

/** Presentation only. The host checks the binding again for each turn. */
export function useSessionExpert(
  session: SessionSummary | undefined, assistant: boolean, running: boolean, stopWithDraft?: () => Promise<void>,
) {
  const { t } = useTranslation();
  const id = session && !assistant && canUseSessionExperts() && isLocalExpertSession(session) ? session.id : null;
  // Moving an existing session can change its project-scoped grants.
  const read = useMemo(() => id ? () => api.resolveSessionExpert(id) : null, [id, session?.projectPath]);
  const { value, failed, retry } = useExpertRead(read);
  const binding = value && value.status !== "unbound" ? value.binding : null;
  const confirmation = useExpertConfirmation(
    session?.mode === "agent" && binding && window.piDesktop?.channels.invoke.expertConfirmationGet ? id : null,
  );
  const pending = confirmation.card?.status === "pending";
  const blockedReason = value?.status === "upgraded"
    ? t("nav.expertUpgraded", { version: value.latestVersion })
    : value?.status === "unavailable" ? t("nav.expertUnavailable") : undefined;
  // Only a resolved binding establishes this session's expert identity.
  const identity = binding ? (
    <div className="session-expert" role={blockedReason || failed ? "alert" : "status"}>
      <GraduationCap size={16} aria-hidden />
      <div>
        {binding && <strong>{t("nav.expertIdentity", { id: binding.expertId, version: binding.boundVersion })} · {binding.pluginId}</strong>}
        {blockedReason && <p>{blockedReason}</p>}
        {failed && <p>{t("nav.expertLoadFailed")} <button type="button" onClick={retry}>{t("common.retry")}</button></p>}
      </div>
    </div>
  ) : null;
  const notice = <>
    {identity}
    <ExpertConfirmation {...confirmation} stopWithDraft={stopWithDraft} />
  </>;
  return {
    blockedReason: blockedReason ?? (pending && !running ? t("chat.expertConfirmation.pending") : undefined),
    notice, pending, isSteeringBlocked: confirmation.isPending,
  };
}
