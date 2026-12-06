import { formatSessionLink, type SessionSummary } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { IconCopy, IconFolder } from "../../components/icons";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

export function SidebarSessionLinks({ session, developerMode, closeMenus, reportError }: {
  session: SessionSummary;
  developerMode: boolean;
  closeMenus: (restoreFocus?: boolean) => void;
  reportError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t("chat.copied"));
    } catch (error) { reportError(error); }
    closeMenus();
  };
  const openSessionPath = async () => {
    closeMenus(false);
    try { await api.openSessionScratchPath(session.id); }
    catch (error) { reportError(error); }
  };
  return <>
    {session.source !== "pi-native" ? <button type="button" role="menuitem" data-action="copy-session-link"
      onClick={() => void copy(formatSessionLink(session.id, session.title || t("nav.conversation")))}>
      <IconCopy size={14} />{t("nav.copySessionLink")}
    </button> : null}
    <button type="button" role="menuitem" data-action="copy-conversation-id" onClick={() => void copy(session.id)}>
      <IconCopy size={14} />{t("nav.copyConversationId")}
    </button>
    {developerMode ? <button type="button" role="menuitem" data-action="open-session-path" onClick={() => void openSessionPath()}>
      <IconFolder size={14} />{t("nav.openSessionPath")}
    </button> : null}
  </>;
}
