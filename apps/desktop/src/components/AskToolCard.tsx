import { useTranslation } from "react-i18next";
import { QuestionCard } from "@asterdesk/chat-ui/transcript";
import type { PendingAsk } from "../lib/pending-asks";
import { useAppStore } from "../stores/app-store";
export function AskToolCard({ request, queued = 0, presentation = "inline" }: { request: PendingAsk; queued?: number; presentation?: "inline" | "comparison" }) {
  const { t } = useTranslation();
  const resolveAsk = useAppStore(state => state.resolveAsk);
  const showToast = useAppStore(state => state.showToast);
  return <QuestionCard key={request.requestId} request={request} queued={queued} t={t} presentation={presentation}
    onSubmit={answers => resolveAsk(request.sessionId, { requestId: request.requestId, sessionId: request.sessionId, answers })}
    onError={error => showToast(error instanceof Error ? error.message : String(error), { variant: "error" })} />;
}
