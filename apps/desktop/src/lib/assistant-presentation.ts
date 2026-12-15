import { createContext, useEffect, useState } from "react";
import { api } from "./api";
export const AssistantPresentationContext = createContext(false);
/** Identity comes only from the durable controller, never a display title. */
export function useAssistantPresentation(sessionId?: string) {
  const [identified, setIdentified] = useState<string>();
  useEffect(() => {
    let disposed = false;
    if (sessionId && typeof api.assistantSnapshot === "function") {
      void api.assistantSnapshot().then(snapshot => {
        const matched = snapshot?.primarySessionId === sessionId || Boolean(snapshot?.sessions?.some(s => s.sessionId === sessionId));
        if (!disposed) setIdentified(matched ? sessionId : undefined);
      }).catch(() => { if (!disposed) setIdentified(undefined); });
    }
    return () => { disposed = true; };
  }, [sessionId]);
  return Boolean(sessionId && identified === sessionId);
}
