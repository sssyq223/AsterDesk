import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import { contextCompactionMark, type AgentCompactResponse, type AgentEvent, type AgentEventEnvelope, type ContextCompactionProgress, type UiMessage } from "@asterdesk/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { api } from "../../apps/desktop/src/lib/api";
import { runPaletteCommand } from "../../apps/desktop/src/lib/commands";
import { ToastHost } from "../../apps/desktop/src/components/Toast";
import { builtinComposerCommands } from "../../apps/desktop/electron/main/builtin-commands";
import { ManualCompactionComposer } from "./manual-compaction-composer";
import { readEditorValue } from "../../apps/desktop/src/features/chat/composer/editor";
import { checkManualCompactionHistory } from "./manual-compaction-history";

const frame = () => new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error("Renderer did not deliver an animation frame")), 3000);
  requestAnimationFrame(() => { clearTimeout(timeout); resolve(); });
});
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const createdAt = "2026-11-20T00:00:00Z";
const message = (id: string, role: UiMessage["role"], content: string, extra: Partial<UiMessage> = {}): UiMessage =>
  ({ id, role, content, createdAt, ...extra });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function StoreTranscript() {
  const sessionId = useAppStore(state => state.activeSessionId);
  const messages = useAppStore(state => state.messages);
  const isRunning = useAppStore(state => state.isRunning);
  return <>
    <ChatTranscript sessionId={sessionId ?? undefined} messages={messages} isRunning={isRunning} hasMoreBefore={false} />
    <ToastHost />
  </>;
}

async function painted() { await frame(); await frame(); }

/** Exercise the real slash/palette action and store; defer only the host API boundary. */
async function manualCompactionPresentationProbe() {
  const initialState = useAppStore.getState();
  const originalApi = { compact: api.compact, getSession: api.getSession, listQueuedPrompts: api.listQueuedPrompts,
    composerCommands: api.composerCommands };
  const results: Array<Record<string, string | number | boolean>> = [];
  let response = deferred<AgentCompactResponse>();
  const requests: Parameters<typeof api.compact>[0][] = [];
  api.compact = request => { requests.push(request); return response.promise; };
  // Completion refreshes stay inside this fixture's API boundary as well.
  api.getSession = async () => ({ session: null });
  api.listQueuedPrompts = async () => ({ entries: [] });
  api.composerCommands = async () => ({ commands: builtinComposerCommands() });
  try {
    for (const width of [420, 1100]) {
      const host = document.createElement("div");
      host.style.cssText = `width:${width}px;height:750px;position:relative;display:flex;flex-direction:column`;
      document.body.append(host);
      const root = createRoot(host);
      let sessionId = "";
      let oldTurnId = "";
      let inFlight: Promise<void> | undefined;
      const history = [
        message("manual-user", "user", "Review the project"),
        message("manual-answer", "assistant", "The project review is complete."),
      ];
      const seed = (scenario: string) => {
        sessionId = `manual-compaction-${width}-${scenario}`;
        oldTurnId = `${sessionId}-settled`;
        console.info(`[compaction-probe] ${sessionId}`);
        flushSync(() => useAppStore.setState({
          ...initialState,
          activeSessionId: sessionId,
          messages: history,
          retainedTranscripts: {},
          isRunning: false,
          runningSessions: { [sessionId]: false },
          manualCompactions: {},
          latestTurnResults: { [sessionId]: { status: "completed", turnId: oldTurnId, finishedAt: Date.now() - 10_000 } },
          agentStatuses: { [sessionId]: { sessionId, isRunning: false, pendingToolConfirmations: 0 } },
          sessionCompactions: {},
          toasts: [],
        }));
      };
      const emit = (event: AgentEvent, overrides: Partial<Omit<AgentEventEnvelope, "event">> = {}) => {
        const envelope: AgentEventEnvelope = { sessionId, turnId: oldTurnId, ts: Date.now(), ...overrides, event };
        flushSync(() => useAppStore.getState().handleAgentEvent(envelope));
      };
      const progress = (id: string): ContextCompactionProgress => ({
        version: 1, id, throughMessageId: "manual-answer", phase: "running", attempt: 1,
      });
      const begin = (palette = false) => {
        response = deferred<AgentCompactResponse>();
        const currentResponse = response;
        let finished = false;
        let operation!: Promise<void>;
        const countBefore = requests.length;
        flushSync(() => {
          operation = (palette ? runPaletteCommand("builtin.agent.compact") : useAppStore.getState().compactContext())
            .then(() => { finished = true; });
          inFlight = operation;
        });
        assert(requests.length === countBefore + 1 && requests.at(-1)?.sessionId === sessionId,
          "manual compact must issue exactly one request for the active session");
        assert(useAppStore.getState().isRunning && useAppStore.getState().runningSessions[sessionId],
          "manual compact must synchronously set both busy flags");
        const request = useAppStore.getState().manualCompactions[sessionId];
        assert(request && Number.isFinite(request.requestId) && Number.isFinite(request.requestedAt),
          "manual compact must synchronously record the request identity and admission timestamp");
        return { operation, requestedAt: request.requestedAt, response: currentResponse, finished: () => finished };
      };
      const assertPending = () => {
        const pending = host.querySelector<HTMLElement>("[data-manual-compaction-pending]");
        assert(pending && pending.getBoundingClientRect().height > 10 && pending.textContent?.trim(),
          `manual pending indicator missing: ${JSON.stringify({ sessionId, pending: useAppStore.getState().manualCompactions[sessionId], running: useAppStore.getState().isRunning, marks: useAppStore.getState().sessionCompactions[sessionId], html: host.innerHTML.slice(-1700) })}`);
        assert(host.querySelectorAll("[data-manual-compaction-pending]").length === 1,
          "manual compact must render exactly one pending indicator");
        assert(!host.querySelector("[data-compaction-id]"), "pending feedback must not fabricate a checkpoint");
        assert(host.textContent?.includes("The project review is complete."), "pending feedback must preserve prior assistant history");
      };
      const assertCleared = () => {
        const state = useAppStore.getState();
        assert(!state.isRunning && !state.runningSessions[sessionId] && state.manualCompactions[sessionId] === undefined,
          `settled manual compact must clear pending state and both busy flags: ${JSON.stringify({ sessionId, pending: state.manualCompactions[sessionId], running: state.isRunning, sessionRunning: state.runningSessions[sessionId], marks: state.sessionCompactions[sessionId] })}`);
        assert(!host.querySelector("[data-manual-compaction-pending]"), "settled manual compact left a pending indicator");
      };
      try {
        seed("success");
        flushSync(() => root.render(<I18nextProvider i18n={i18n}><StoreTranscript /></I18nextProvider>));
        const terminal = useAppStore.getState().latestTurnResults[sessionId];
        const successful = begin(true);
        console.info(`[compaction-probe] ${sessionId}: admitted`);
        await painted();
        assertPending();
        assert(!successful.finished(), "palette command must await the foreground compact API");
        console.info(`[compaction-probe] ${sessionId}: pending painted`);
        const running = progress("manual-success");
        emit({ type: "compaction_start", reason: "manual", progress: running });
        await painted();
        const row = host.querySelector<HTMLElement>('[data-compaction-id="manual-success"]');
        assert(row && row.getBoundingClientRect().height > 10 && row.matches("[data-manual-compaction-pending]") && row.textContent?.includes("Compacting"),
          "fresh manual start must retain the elapsed tail indicator");
        assert(host.querySelectorAll("[data-manual-compaction-pending]").length === 1 && host.querySelectorAll("[data-compaction-id]").length === 1,
          "manual progress must not create a second row inside history");
        assert(useAppStore.getState().latestTurnResults[sessionId] === terminal && !useAppStore.getState().agentStatuses[sessionId]?.currentTurnId,
          "manual start must preserve the completed turn and must not open a conversational turn");
        console.info(`[compaction-probe] ${sessionId}: running row painted`);
        const mark = contextCompactionMark({
          id: "manual-checkpoint", summary: "Project review summary", tokensBefore: 1000, createdAt,
          throughMessageId: "manual-answer", firstKeptMessageId: "manual-answer", details: { manual: true, presentation: running },
        });
        emit({ type: "compaction_end", reason: "manual", ok: true, willRetry: false, mark });
        await painted();
        assertCleared();
        console.info(`[compaction-probe] ${sessionId}: completion painted`);
        const completedRow = host.querySelector<HTMLElement>('[data-compaction-id="manual-success"]');
        assert(completedRow?.textContent?.includes("compacted") && host.querySelectorAll("[data-compaction-id]").length === 1,
          "manual success must retain one completed row with the same presentation identity");
        assert(!successful.finished(), "runtime completion must not resolve the foreground command before the API returns");
        successful.response.resolve({ accepted: true });
        await successful.operation;
        await painted();
        console.info(`[compaction-probe] ${sessionId}: API returned`);
        assertCleared();
        const completedMarks = useAppStore.getState().sessionCompactions[sessionId];
        emit({ type: "compaction_start", reason: "manual", progress: progress("stale-after-success") }, { ts: successful.requestedAt });
        await painted();
        assertCleared();
        assert(useAppStore.getState().sessionCompactions[sessionId] === completedMarks && host.querySelectorAll("[data-compaction-id]").length === 1,
          "a stale manual start after success must not add a progress mark or reopen the completed operation");
        results.push({ width, scenario: "manual-palette-success", pending: true, foregroundAwait: true, settledTurnPreserved: true, completedIdentityPreserved: true, staleStartFiltered: true });

        seed("error-only-continuation");
        const failedAt = Date.now() - 10_000;
        flushSync(() => useAppStore.setState({
          messages: [
            message("manual-user", "user", "Fix the layout", { createdAt: new Date(failedAt - 38_000).toISOString() }),
            message("manual-answer", "assistant", "", { createdAt: new Date(failedAt).toISOString(), status: "error",
              error: { code: "PROVIDER_REQUEST_INVALID", message: "Fixture request rejected" } }),
          ],
          latestTurnResults: { [sessionId]: { status: "failed", turnId: oldTurnId, finishedAt: failedAt } },
        }));
        await painted();
        const failedHeader = host.querySelector<HTMLElement>(".turn-process-label");
        assert(failedHeader?.textContent?.includes("38s"), "error-only request lost its 38-second clock");
        const originalClock = failedHeader.textContent;
        const compactFailed = begin();
        await painted();
        assert(host.querySelector(".turn-process-label")?.textContent === originalClock,
          "manual admission must not restart the failed request clock");
        const errorProgress = progress("manual-error-slot");
        emit({ type: "compaction_start", reason: "manual", progress: errorProgress });
        await painted();
        const errorRow = host.querySelector<HTMLElement>('[data-compaction-id="manual-error-slot"]');
        assert(errorRow && errorRow.getBoundingClientRect().height > 10 && errorRow.matches("[data-manual-compaction-pending]"),
          "manual progress after a provider rejection must remain in the tail indicator");
        assert(errorRow.getBoundingClientRect().top >= failedHeader.getBoundingClientRect().bottom,
          "manual progress must stay below the failed request clock");
        assert(failedHeader.textContent === originalClock && host.querySelectorAll(".message-error").length === 1,
          "manual progress must preserve one error card and the original clock");
        emit({ type: "compaction_end", reason: "manual", ok: true, willRetry: false,
          mark: contextCompactionMark({ id: "error-checkpoint", summary: "Summary", createdAt, tokensBefore: 1000,
            throughMessageId: "manual-answer", details: { manual: true, presentation: errorProgress } }) });
        compactFailed.response.resolve({ accepted: true });
        await compactFailed.operation;
        await painted();
        const nextTurnId = `${sessionId}-continue`;
        emit({ type: "message_start", message: message("continue-user", "user", "Continue", { createdAt: new Date().toISOString() }) }, { turnId: nextTurnId });
        emit({ type: "agent_start" }, { turnId: nextTurnId });
        await painted();
        assert(host.querySelector(".turn-process-label")?.textContent === originalClock,
          "waiting for the continuation response must preserve the old failed duration");
        emit({ type: "message_start", message: message("continue-answer", "assistant", "Continuing work", { createdAt: new Date().toISOString(), status: "streaming" }) }, { turnId: nextTurnId });
        await painted();
        const continuedRow = host.querySelector<HTMLElement>('[data-compaction-id="manual-error-slot"]');
        const continuedProcess = host.querySelector<HTMLElement>('[data-message-id="continue-answer"]')?.closest(".assistant-turn");
        assert(continuedRow && continuedProcess && !continuedRow.closest(".assistant-turn") &&
          continuedRow.getBoundingClientRect().top >= host.querySelector(".message-error")!.getBoundingClientRect().bottom &&
          continuedRow.getBoundingClientRect().bottom <= host.querySelector('[data-message-id="continue-user"]')!.getBoundingClientRect().top,
          "manual checkpoint must stay between the prior error and the continuation prompt");
        assert(host.querySelector(".turn-process-label")?.textContent === originalClock &&
          host.querySelectorAll(".message-error").length === 1 && host.querySelectorAll('[data-compaction-id="manual-error-slot"]').length === 1,
          "continuation must retain the failed clock and one copy of its error and checkpoint");
        results.push({ width, scenario: "manual-after-provider-rejection", failedClockPreserved: true, progressAtTail: true, receiptBeforeContinuation: true });

        results.push(...await checkManualCompactionHistory({ width, host, seed, begin, emit, painted }));

        seed("no-events");
        const noEvents = begin();
        await painted();
        assertPending();
        assert(!noEvents.finished(), "store action must await the foreground compact API even without runtime events");
        noEvents.response.resolve({ accepted: true });
        await noEvents.operation;
        await painted();
        assertCleared();
        assert(!host.querySelector("[data-compaction-id]"), "no-event success must not leave a fabricated progress mark");
        emit({ type: "compaction_start", reason: "manual", progress: progress("stale-after-no-events") }, { ts: noEvents.requestedAt });
        await painted();
        assertCleared();
        assert(!host.querySelector("[data-compaction-id]"), "a late start after no-event API completion must stay filtered");
        results.push({ width, scenario: "manual-no-event-success", cleared: true, staleStartFiltered: true });

        seed("api-failure");
        const failed = begin();
        await painted();
        assertPending();
        failed.response.reject(new Error("Manual compaction fixture failure"));
        await failed.operation;
        await painted();
        assertCleared();
        assert(document.querySelector('.toast.error[role="alert"]')?.textContent?.includes("Manual compaction fixture failure"),
          "API failure must show the error toast after clearing pending feedback");
        results.push({ width, scenario: "manual-api-failure", cleared: true, errorVisible: true });

        seed("busy");
        flushSync(() => useAppStore.setState({ isRunning: true, runningSessions: { [sessionId]: true } }));
        const beforeBusy = requests.length;
        await runPaletteCommand("builtin.agent.compact");
        await painted();
        assert(requests.length === beforeBusy, "busy manual compact must not issue an API request");
        assert(useAppStore.getState().isRunning && useAppStore.getState().runningSessions[sessionId] && !useAppStore.getState().manualCompactions[sessionId],
          "busy rejection must preserve the existing run without starting a manual operation");
        assert(!host.querySelector("[data-manual-compaction-pending]") && document.querySelector('.toast.info[role="status"]')?.textContent?.includes(i18n.t("errors.AGENT_BUSY")),
          "busy manual compact must show visible informational feedback");
        results.push({ width, scenario: "manual-busy", noRequest: true, feedbackVisible: true });

        seed("session-switch");
        const originalSession = sessionId;
        const switched = begin();
        await painted();
        assertPending();
        const otherSession = `${sessionId}-other`;
        const otherHistory = [message("other-user", "user", "Continue another task"), message("other-answer", "assistant", "Other session output")];
        flushSync(() => useAppStore.setState(state => ({
          activeSessionId: otherSession, messages: otherHistory, isRunning: true,
          runningSessions: { ...state.runningSessions, [otherSession]: true },
          agentStatuses: { ...state.agentStatuses, [otherSession]: { sessionId: otherSession, isRunning: true, currentTurnId: "other-turn", pendingToolConfirmations: 0 } },
        })));
        await painted();
        assert(!host.querySelector("[data-manual-compaction-pending]") && useAppStore.getState().manualCompactions[originalSession] !== undefined,
          "switching sessions must hide the first session's pending indicator without clearing its operation");
        // Returning while the request is deferred restores the same pending feedback.
        flushSync(() => useAppStore.setState({ activeSessionId: originalSession, messages: history, isRunning: true }));
        await painted();
        assertPending();
        flushSync(() => useAppStore.setState({ activeSessionId: otherSession, messages: otherHistory, isRunning: true }));
        switched.response.resolve({ accepted: true });
        await switched.operation;
        await painted();
        const afterSwitch = useAppStore.getState();
        assert(afterSwitch.activeSessionId === otherSession && afterSwitch.isRunning && afterSwitch.runningSessions[otherSession] && afterSwitch.messages === otherHistory,
          "finishing compact in the background must preserve the active session's run and transcript");
        assert(!afterSwitch.runningSessions[originalSession] && afterSwitch.manualCompactions[originalSession] === undefined && !host.querySelector("[data-manual-compaction-pending]"),
          "background API completion must clear only the original manual operation");
        flushSync(() => useAppStore.setState({ activeSessionId: originalSession, messages: history, isRunning: false }));
        await painted();
        assertCleared();
        results.push({ width, scenario: "manual-session-switch", pendingRestored: true, otherRunPreserved: true, originalCleared: true });

        seed("newer-turn");
        emit({ type: "agent_start" }, { turnId: "newer-turn" });
        emit({ type: "compaction_start", reason: "manual", progress: progress("stale-during-newer-turn") });
        await painted();
        assert(useAppStore.getState().isRunning && useAppStore.getState().runningSessions[sessionId],
          "stale manual start must preserve the newer running turn");
        assert(!useAppStore.getState().sessionCompactions[sessionId]?.length && !host.querySelector("[data-manual-compaction-pending]") && !host.querySelector("[data-compaction-id]"),
          "a manual start from the previous turn must not create progress during a newer turn");
        results.push({ width, scenario: "manual-stale-newer-turn", staleStartFiltered: true });


        seed("superseding-user");
        const superseded = begin();
        emit({ type: "compaction_start", reason: "manual", progress: progress("manual-superseded") });
        await painted();
        const supersededRow = host.querySelector<HTMLElement>('[data-compaction-id="manual-superseded"]');
        assert(supersededRow && supersededRow.getBoundingClientRect().height > 10,
          "manual progress must render before the next user boundary");
        emit({ type: "message_start", message: message("next-user", "user", "Continue the review") }, { turnId: "next-user-turn" });
        assert(useAppStore.getState().manualCompactions[sessionId] === undefined &&
          useAppStore.getState().sessionCompactions[sessionId]?.[0]?.phase === "interrupted",
          "a new user boundary must release the previous admission and interrupt only its row");
        superseded.response.reject(Object.assign(new Error("Superseded manual failure"), { code: "CONTEXT_COMPACTION_FAILED" }));
        await superseded.operation;
        await painted();
        assert(useAppStore.getState().isRunning && useAppStore.getState().runningSessions[sessionId] &&
          !useAppStore.getState().queuePaused[sessionId] && !host.querySelector("[data-manual-compaction-pending]"),
          "the superseded API must preserve the new user turn without pausing it");
        assert(!document.querySelector('.toast.error[role="alert"]'),
          "the superseded API must not show an error against the new user turn");
        results.push({ width, scenario: "manual-superseding-user", previousRowInterrupted: true, newTurnPreserved: true });

        seed("slash-submit");
        flushSync(() => root.render(<I18nextProvider i18n={i18n}>
          <StoreTranscript />
          <ManualCompactionComposer onSubmit={operation => { inFlight = operation; }} />
        </I18nextProvider>));
        const editor = host.querySelector<HTMLElement>('[role="textbox"]');
        const submitButton = host.querySelector<HTMLButtonElement>("[data-manual-compact-submit]");
        assert(editor && submitButton, "slash submission controls missing");
        const typeDraft = (text: string) => flushSync(() => {
          editor.textContent = text;
          editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        });
        typeDraft("/compact");
        response = deferred<AgentCompactResponse>();
        const beforeSlash = requests.length;
        submitButton.click();
        await painted();
        assert(requests.length === beforeSlash + 1 && readEditorValue(editor) === "",
          "slash submission must clear the admitted draft before the compact API returns");
        assertPending();
        typeDraft("Next message");
        response.resolve({ accepted: true });
        await inFlight;
        await painted();
        assertCleared();
        assert(readEditorValue(editor) === "Next message", "old compact completion erased newer typing");
        typeDraft("/compact");
        flushSync(() => useAppStore.setState({ isRunning: true, runningSessions: { [sessionId]: true } }));
        submitButton.click();
        await inFlight;
        assert(requests.length === beforeSlash + 1 && readEditorValue(editor) === "/compact",
          "busy slash rejection must preserve the draft without another API request");
        results.push({ width, scenario: "manual-slash-submit", immediateDraftClear: true, newerTypingPreserved: true, busyDraftPreserved: true });
      } catch (error) {
        console.error(`[compaction-probe] ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally {
        // Release an outstanding API even when an assertion fails.
        response.resolve({ accepted: true });
        console.info(`[compaction-probe] ${sessionId}: releasing API`);
        await Promise.allSettled(inFlight ? [inFlight] : []);
        console.info(`[compaction-probe] ${sessionId}: API released`);
        flushSync(() => root.unmount());
        host.remove();
      }
    }
  } finally {
    Object.assign(api, originalApi);
    useAppStore.setState(initialState);
  }
  return results;
}

/** Real event store, transcript React tree, scroll hook and browser layout; no model or profile. */
export async function compactionPresentationProbe() {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const results: Array<Record<string, string | number | boolean>> = [];
  for (const width of [1100, 420]) {
    const sessionId = `compaction-presentation-${width}`;
    const host = document.createElement("div");
    host.style.cssText = `width:${width}px;height:750px;position:relative;display:flex;flex-direction:column`;
    document.body.append(host);
    const root = createRoot(host);
    let messages = [message("user", "user", "Review the project")];
    for (let i = 0; i < 12; i++) {
      messages.push(message(`a${i}`, "assistant", ""),
        message(`t${i}`, "tool", "File contents", { toolCallId: `call${i}`, toolName: i === 11 ? "Bash" : "Read" }));
    }
    const progress = { version: 1 as const, id: "slot", throughMessageId: "t11", phase: "running" as const, attempt: 1 };
    const emit = (event: AgentEvent) => flushSync(() => useAppStore.getState().handleAgentEvent({ sessionId, ts: Date.now(), event }));
    const paint = () => flushSync(() => {
      useAppStore.setState({ activeSessionId: sessionId, messages, isRunning: useAppStore.getState().runningSessions[sessionId] ?? false });
      root.render(<I18nextProvider i18n={i18n}><StoreTranscript /></I18nextProvider>);
    });
    try {
      emit({ type: "agent_start" });
      paint();
      emit({ type: "compaction_start", reason: "threshold", background: true, progress });
      await frame(); await frame();
      const row = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      assert(row, "start must immediately render a placeholder even with folded process");
      const height = row.getBoundingClientRect().height;
      assert(height > 10, "placeholder must reserve visible height");
      messages = [...messages,
        message("script-after", "tool", "Script completed", { toolCallId: "script-after", toolName: "Bash", toolArgs: { command: "echo after" }, toolStatus: "success" }),
        message("tail", "assistant", "The answer continues after the original compaction position. ".repeat(30))];
      paint(); await frame(); await frame();
      const tail = host.querySelector<HTMLElement>('[data-message-id="tail"]');
      assert(tail, "new output missing");
      const before = tail.getBoundingClientRect().top - row.getBoundingClientRect().top;
      const assertBetweenTools = (receipt: HTMLElement) => {
        const groups = Array.from(host.querySelectorAll<HTMLElement>(".tool-activity-group"));
        assert(groups.some(group => Boolean(group.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING)),
          "receipt lost the preceding tool group");
        assert(groups.some(group => Boolean(receipt.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING)),
          "receipt lost the following script group");
      };
      assertBetweenTools(row);
      const transitions: AgentEvent[] = [
        { type: "compaction_end", reason: "threshold", ok: false, willRetry: true, progress: { ...progress, phase: "failed" } },
        { type: "compaction_start", reason: "threshold", background: true, progress: { ...progress, attempt: 2 } },
        { type: "status", status: { isRunning: true, compactionProgress: { ...progress, attempt: 2, phase: "prepared", preview: { summary: "Summary" } } } },
        { type: "compaction_end", reason: "threshold", ok: true, willRetry: false, mark: contextCompactionMark({ id: "checkpoint", summary: "Summary", tokensBefore: 1000, createdAt, throughMessageId: "tail", firstKeptMessageId: "tail", details: { presentation: progress } }) },
        // Delayed status must not resurrect a completed row.
        { type: "compaction_start", reason: "threshold", background: true, progress },
      ];
      for (const event of transitions) {
        emit(event); await frame(); await frame();
        assert(host.querySelector('[data-compaction-id="slot"]') === row, "transition remounted the row");
        assert(host.querySelectorAll('[data-compaction-id="slot"]').length === 1, "transition duplicated row");
        assert(!row.closest("[hidden]"), "active turn hid its compaction row");
        assert(Math.abs(row.getBoundingClientRect().height - height) < 1, "transition changed row height");
        assert(Math.abs(tail.getBoundingClientRect().top - row.getBoundingClientRect().top - before) < 1,
          "transition moved the anchor relative to following text");
        assertBetweenTools(row);
        assert(Boolean(row.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING),
          "transition reordered the row after following text");
      }
      assert(row.textContent?.includes("compacted"), `stale progress replaced completion: ${row.textContent}`);
      flushSync(() => root.render(null));
      paint(); await frame(); await frame();
      const reopened = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      const reopenedTail = host.querySelector<HTMLElement>('[data-message-id="tail"]');
      assert(reopened && reopenedTail, "reopened history lost the fixed row");
      assert(!reopened.closest("[hidden]"), "reopening the active turn hid the installed receipt");
      assertBetweenTools(reopened);
      assert(reopened.closest(".assistant-turn") === reopenedTail.closest(".assistant-turn") &&
        Boolean(reopened.compareDocumentPosition(reopenedTail) & Node.DOCUMENT_POSITION_FOLLOWING),
        "reopening moved the completed row to the newer coverage boundary");
      const pending = { ...progress, id: "pending", startedAt: new Date().toISOString() };
      emit({ type: "compaction_start", reason: "threshold", background: true, progress: pending });
      await painted();
      const pendingRow = () => host.querySelector('[data-compaction-id="pending"]');
      assert(pendingRow(), "live background attempt missing");
      const listSessions = api.listSessions;
      api.listSessions = async () => ({ sessions: [] });
      try {
        emit({ type: "agent_end", messageIds: ["tail"] });
        await painted();
      } finally { api.listSessions = listSessions; }
      assert(pendingRow() && !pendingRow()!.closest("[hidden]"), "settled answer hid ongoing compaction");
      assert(host.querySelector('[data-compaction-id="slot"]') === reopened && reopened.closest("[hidden]"),
        "settled folded process did not retain and hide the completed receipt");
      assert(useAppStore.getState().sessionCompactions[sessionId]?.some(mark =>
        mark.id === pending.id && mark.phase === "running"), "settlement changed durable progress");
      const pendingNode = pendingRow();
      const disclosure = () => pendingRow()!.closest(".assistant-turn")!.querySelector<HTMLButtonElement>(".tool-activity-header")!;
      const toggle = async () => { flushSync(() => disclosure().click()); await painted(); };
      if (disclosure().getAttribute("aria-expanded") === "true") await toggle();
      assert(!pendingRow()!.closest("[hidden]"), "folding hid ongoing compaction");
      await toggle();
      assert(pendingRow() === pendingNode && host.querySelectorAll('[data-compaction-id="pending"]').length === 1,
        "expanding remounted or duplicated ongoing compaction");
      await toggle();
      const prepared = { ...pending, phase: "prepared" as const, preview: { summary: "Readable pending background summary" } };
      emit({ type: "status", status: { isRunning: false, compactionProgress: { ...prepared, preview: undefined } } });
      await painted();
      assert((pendingRow() as HTMLButtonElement).disabled, "durable prepared row unexpectedly readable");
      emit({ type: "status", status: { isRunning: false, compactionProgress: prepared } });
      await painted();
      assert(pendingRow() === pendingNode && !pendingRow()!.closest("[hidden]"), "preparation hid or remounted the slot");
      assert(pendingRow()!.textContent?.includes("compacted"), "missing completed automatic label");
      assert(!(pendingRow() as HTMLButtonElement).disabled, "prepared reader remains disabled");
      flushSync(() => (pendingRow() as HTMLButtonElement).click());
      await painted();
      assert(document.querySelector('[role="dialog"]')?.textContent?.includes(prepared.preview.summary), "prepared reader lost exact summary");
      flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      await painted();
      assert(!document.querySelector('[role="dialog"]'), "prepared reader did not close");
      assert(!pendingRow()!.querySelector(".compaction-running-label"), "waiting still animates as running");
      assert(!useAppStore.getState().runningSessions[sessionId], "progress revived conversation");
      // Re-enter with durable marks plus getStatus's memory-only enrichment,
      // as on renderer reload; neither receipt nor ledger is fabricated.
      flushSync(() => {
        root.render(null);
        const state = useAppStore.getState();
        useAppStore.setState({
          sessionCompactions: { ...state.sessionCompactions, [sessionId]: state.sessionCompactions[sessionId]!.map(mark => {
            if (mark.id !== pending.id) return mark;
            const { preview: _preview, ...durable } = mark;
            return durable;
          }) },
          agentStatuses: { ...state.agentStatuses, [sessionId]: { ...state.agentStatuses[sessionId]!, isRunning: false, compactionProgress: prepared } },
        });
      });
      paint(); await painted();
      assert(pendingRow() && !pendingRow()!.closest("[hidden]") && pendingRow()!.textContent?.includes("compacted"),
        "reopening lost prepared progress");
      assert(!(pendingRow() as HTMLButtonElement).disabled, "live getStatus did not hydrate prepared reader");
      flushSync(() => (pendingRow() as HTMLButtonElement).click());
      await painted();
      assert(document.querySelector('[role="dialog"]')?.textContent?.includes(prepared.preview.summary), "hydrated reader lost summary");
      if (disclosure().getAttribute("aria-expanded") === "true") await toggle();
      emit({ type: "compaction_end", reason: "threshold", background: true, ok: true,
        mark: contextCompactionMark({ id: "pending-checkpoint", summary: "Installed background summary", tokensBefore: 1000,
          createdAt, throughMessageId: "tail", firstKeptMessageId: "tail", details: { presentation: pending } }) });
      await painted();
      assert(pendingRow() && pendingRow()!.closest("[hidden]"), "installed receipt did not fold back into process");
      assert(document.querySelector('[role="dialog"]')?.textContent?.includes("Installed background summary"), "installation did not update the open reader");
      assert(!document.querySelector('[role="dialog"]')?.textContent?.includes(prepared.preview.summary), "installed reader kept obsolete preview");
      flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      await painted();
      emit({ type: "status", status: { isRunning: false, compactionProgress: prepared } });
      await painted();
      assert(pendingRow()!.closest("[hidden]") && pendingRow()!.textContent?.includes("compacted"),
        "late prepared progress revived the installed receipt");
      await toggle();
      assert(!pendingRow()!.closest("[hidden]") && pendingRow()!.textContent?.includes("compacted"),
        "expanded process lost installed history");
      assert(host.querySelectorAll('[data-compaction-id="pending"]').length === 1, "installed receipt duplicated slot");
      const expandedReceipt = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      assert(expandedReceipt && !expandedReceipt.closest("[hidden]"), "expanding lost the earlier completed receipt");
      assertBetweenTools(expandedReceipt);
      await toggle();
      flushSync(() => root.render(null));
      paint(); await painted();
      const restored = host.querySelector<HTMLElement>('[data-compaction-id="slot"]');
      assert(restored?.closest("[hidden]"), "reopening a settled turn unfolded its receipt");
      results.push({ width, height, transitions: transitions.length, stable: true, reopened: true, settledLifecycle: true });
    } finally { flushSync(() => root.unmount()); host.remove(); }
  }
  results.push(...await manualCompactionPresentationProbe());
  return results;
}

(globalThis as typeof globalThis & { compactionPresentationProbe: typeof compactionPresentationProbe }).compactionPresentationProbe = compactionPresentationProbe;
