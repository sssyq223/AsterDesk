import { useStore } from "zustand";
import { createAskDraftStore } from "../stores/ask-draft-store";
import { useTranslation } from "react-i18next";
import { QuestionCard } from "@asterdesk/chat-ui/transcript";
import type { PendingAsk } from "../lib/pending-asks";
import { useAppStore } from "../stores/app-store";
// Renderer-memory only; the app-store subscription owns cleanup even while no card is mounted.
const askDrafts = createAskDraftStore(useAppStore);

export function AskToolCard({ request, queued = 0, presentation = "inline" }: { request: PendingAsk; queued?: number; presentation?: "inline" | "comparison" }) {
  const { t } = useTranslation();
  const resolveAsk = useAppStore(state => state.resolveAsk);
  const showToast = useAppStore(state => state.showToast);
  const entry = useStore(askDrafts.store, state => askDrafts.entry(state, request));
  if (!entry) return null;
  return <QuestionCard key={JSON.stringify([request.sessionId, request.requestId, entry.generation])} request={request} queued={queued} t={t} presentation={presentation}
    draft={entry?.draft} onDraftChange={update => askDrafts.update(request, update)} disabled={entry?.resolving}
    onSubmit={answers => askDrafts.submit(request, () => resolveAsk(request.sessionId, { requestId: request.requestId, sessionId: request.sessionId, answers }))}
    onError={error => showToast(error instanceof Error ? error.message : String(error), { variant: "error" })} />;
}
