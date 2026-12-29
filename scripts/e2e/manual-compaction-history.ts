import { flushSync } from "react-dom";
import { contextCompactionMark, type AgentCompactResponse, type AgentEvent, type UiMessage } from "@asterdesk/shared";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** A completed process must keep the reader's disclosure choice during manual work. */
export async function checkManualCompactionHistory({ width, host, seed, begin, emit, painted }: {
  width: number;
  host: HTMLElement;
  seed: (scenario: string) => void;
  begin: () => { operation: Promise<void>; response: { resolve: (value: AgentCompactResponse) => void }; finished: () => boolean };
  emit: (event: AgentEvent) => void;
  painted: () => Promise<void>;
}) {
  const results = [];
  for (const open of [false, true]) {
    seed(`history-${open ? "open" : "folded"}`);
    const state = useAppStore.getState(), sessionId = state.activeSessionId!;
    const oldTurnId = state.latestTurnResults[sessionId].turnId;
    const start = Date.now() - 60_000;
    const message = (id: string, role: UiMessage["role"], content: string, offset: number, extra: Partial<UiMessage> = {}): UiMessage =>
      ({ id, role, content, createdAt: new Date(start + offset).toISOString(), status: "complete", ...extra });
    flushSync(() => useAppStore.setState({ messages: [
      message("history-user", "user", "Review the project", 0),
      message("history-progress", "assistant", "Earlier investigation", 1000),
      message("history-tool", "tool", "Fixture file", 2000, { toolName: "Read", toolCallId: "history-tool", toolStatus: "success" }),
      message("history-answer", "assistant", "Final project review", 3000),
    ] }));
    // Restored history need not have the previous in-memory terminal result.
    if (!open) flushSync(() => useAppStore.setState({ latestTurnResults: {} }));
    await painted();
    const process = host.querySelector<HTMLElement>(".turn-process");
    const answer = host.querySelector<HTMLElement>('[data-message-id="history-answer"]');
    assert(process && answer, "historical process and final answer must render");
    if (open) {
      const title = process.querySelector<HTMLButtonElement>(":scope > button");
      assert(title, "historical disclosure must have a title");
      flushSync(() => title.click());
      await painted();
    }
    const choice = process.classList.contains("open"), answerTop = answer.getBoundingClientRect().top;
    assert(choice === open, "fixture must establish the reader's initial disclosure choice");
    const operation = begin();
    await painted();
    const pending = host.querySelector<HTMLElement>("[data-manual-compaction-pending]");
    assert(pending, "manual admission must show a tail indicator");
    const assertHistory = () => {
      assert(host.querySelector(".turn-process") === process && process.classList.contains("open") === choice,
        "manual compaction must preserve the mounted process and disclosure choice");
      const progress = host.querySelector<HTMLElement>('[data-message-id="history-progress"]')?.closest<HTMLElement>(".turn-process-step");
      assert(progress && progress.hidden === !open, "manual compaction must not reveal folded progress");
      assert(Math.abs(answer.getBoundingClientRect().top - answerTop) < 1, "manual compaction must not move the final answer");
      assert(host.querySelector("[data-manual-compaction-pending]") === pending, "manual progress must retain its tail DOM node");
      assert(pending.getBoundingClientRect().top >= answer.getBoundingClientRect().bottom, "manual progress must remain below the answer");
      assert(!operation.finished(), "manual command must keep awaiting the foreground API");
    };
    assertHistory();
    // A polled idle snapshot can still carry the previous runtime's identity.
    flushSync(() => useAppStore.setState({ agentStatuses: { [sessionId]: {
      sessionId, isRunning: false, currentTurnId: oldTurnId, turnStartedAt: start,
      pendingToolConfirmations: 0, activity: { phase: "compacting", reason: "manual", since: Date.now() },
    } } }));
    const progress = { version: 1 as const, id: `history-slot-${open}`, throughMessageId: "history-progress", phase: "running" as const, attempt: 1 };
    emit({ type: "compaction_start", reason: "manual", progress });
    await painted();
    assertHistory();
    assert(host.querySelectorAll(`[data-compaction-id="${progress.id}"]`).length === 1 &&
      !process.querySelector("[data-compaction-id]"), "manual start must not insert a progress row inside history");
    emit({ type: "compaction_end", reason: "manual", ok: true, willRetry: false,
      mark: contextCompactionMark({ id: `history-checkpoint-${open}`, summary: "Summary", createdAt: new Date().toISOString(),
        throughMessageId: "history-answer", tokensBefore: 1000, details: { manual: true, presentation: progress } }) });
    operation.response.resolve({ accepted: true });
    await operation.operation;
    await painted();
    assert(host.querySelector(".turn-process") === process && process.classList.contains("open") === choice,
      "manual completion must retain the original disclosure choice even before the idle snapshot catches up");
    assert(!host.querySelector("[data-manual-compaction-pending]"), "manual completion must release its tail indicator");
    assert(host.querySelectorAll(`[data-compaction-id="${progress.id}"]`).length === 1, "one completed receipt must remain");
    results.push({ width, scenario: `manual-history-${open ? "open" : "folded"}`, disclosurePreserved: true, tailNodePreserved: true, foregroundAwaited: true });
  }
  return results;
}
