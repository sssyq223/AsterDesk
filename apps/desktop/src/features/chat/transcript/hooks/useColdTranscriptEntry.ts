import { useCallback, useLayoutEffect, useState } from "react";

/** Show a status only during the first empty durable-history read. Never re-arm. */
export function useColdTranscriptEntry({
  hasRows,
  sessionLoading,
  settleInitial,
  readingWindow,
  searching,
}: {
  hasRows: boolean;
  sessionLoading: boolean;
  settleInitial: boolean;
  readingWindow: boolean;
  searching: boolean;
}) {
  const [pending, setPending] = useState(() =>
    !hasRows && sessionLoading && settleInitial && !readingWindow && !searching,
  );
  const finishColdEntry = useCallback(() => setPending(false), []);
  // Navigation takes ownership immediately, and returning to latest cannot re-arm.
  useLayoutEffect(() => {
    if (hasRows || !sessionLoading || readingWindow || searching) finishColdEntry();
  }, [hasRows, sessionLoading, readingWindow, searching, finishColdEntry]);
  return {
    coldEntryLoading: pending && !hasRows && sessionLoading && !readingWindow && !searching,
    finishColdEntry,
  };
}
