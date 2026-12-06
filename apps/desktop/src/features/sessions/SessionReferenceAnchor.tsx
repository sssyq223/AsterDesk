import type { ComponentProps } from "react";
import type { SessionLink } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/app-store";
import { IconChat } from "../../components/icons";

export function SessionReferenceAnchor({ link, ...props }: ComponentProps<"a"> & { link: SessionLink }) {
  const { t } = useTranslation();
  const open = async () => {
    // selectSession owns async navigation intent and ignores stale results.
    try { await useAppStore.getState().selectSession(link.sessionId, { requireExisting: true }); }
    catch (error) {
      useAppStore.getState().showToast(error instanceof Error ? error.message : t("sessionCollaboration.sessionMissing"), { variant: "error" });
    }
  };
  return <a {...props} href={link.url} className="chat-session-reference" title={link.title}
    onAuxClick={(event) => event.preventDefault()}
    onClick={(event) => { event.preventDefault(); void open(); }}>
    <IconChat size={13} aria-hidden />{link.title}
  </a>;
}
