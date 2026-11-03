import { useCallback, useLayoutEffect, useState } from "react";

/** A pane may conceal only its first, empty durable-history load. Never re-arm. */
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
    if (readingWindow || searching) finishColdEntry();
  }, [readingWindow, searching, finishColdEntry]);
  return {
    coldEntryLoading: pending && !readingWindow && !searching,
    finishColdEntry,
  };
}
