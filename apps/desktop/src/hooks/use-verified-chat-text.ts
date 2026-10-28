import type { MessageAttachment } from "@asterdesk/shared";
import { useMemo } from "react";
import { splitChatText } from "../lib/chat-links";
import { verifiedChatSegments } from "../lib/verified-chat-files";
import { useAppStore } from "../stores/app-store";

/**
 * User prose has a stable first paint: only explicit @ refs and structured
 * attachments become chips. Never promote a bare path after an async lookup:
 * that changes line wrapping/height on mount, session switch and history reload.
 * File existence and permissions are still checked by the opener on click.
 */
export function useVerifiedChatText(text: string, attachments?: readonly MessageAttachment[]) {
  const workspacePath = useAppStore((s) => s.workspace?.path);
  return useMemo(() => verifiedChatSegments(
    splitChatText(text, workspacePath),
    new Set(attachments?.map((attachment) => attachment.ref)),
  ), [text, workspacePath, attachments]);
}
