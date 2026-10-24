import { createContext, useEffect, useState } from "react";
import { api } from "./api";
export const AssistantPresentationContext = createContext(false);
/** Identity comes only from the durable controller, never a display title. */
export function useAssistantPresentation(sessionId?: string) {
  const [identified, setIdentified] = useState<string>();
  useEffect(() => {
    let disposed = false;
    if (sessionId) void api.assistantSnapshot().then(snapshot => {
      if (!disposed) setIdentified(snapshot.sessions.some(s => s.sessionId === sessionId) ? sessionId : undefined);
    }).catch(() => { if (!disposed) setIdentified(undefined); });
    return () => { disposed = true; };
  }, [sessionId]);
  return Boolean(sessionId && identified === sessionId);
}
