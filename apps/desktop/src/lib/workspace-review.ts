// Keep desktop consumers on the same mutation evidence rules as the Host.
export {
  type ReviewChangeEntry,
  type ReviewChangesSummary,
  reviewChangeFromMessage,
  type ChangeLineCounts,
  changeLineCountsFromMessage,
  reviewChangesFromMessages,
  summarizeReviewChanges,
  withReviewChangeState,
  type ReviewFileSummary,
  summarizeActiveReviewFiles,
  type SessionFileSummary,
  summarizeSessionFileChanges,
} from "@asterdesk/shared";
