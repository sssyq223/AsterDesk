import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import type { AppSettings, UiMessage } from "@asterdesk/shared";
import { TranscriptEntryView } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { ThinkingDisplayModeRow } from "../../apps/desktop/src/components/settings/ThinkingDisplayModeRow";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { TranscriptSearchContext } from "../../apps/desktop/src/lib/transcript-search-context";
import type { TranscriptSearchTarget } from "../../apps/desktop/src/lib/transcript-reading";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { api } from "../../apps/desktop/src/lib/api";
import { loadReferencedImage } from "../../apps/desktop/src/lib/referenced-image-cache";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const message = (
  id: string,
  role: UiMessage["role"],
  content: string,
  extra: Partial<UiMessage> = {},
): UiMessage => ({
  id,
  role,
  content,
  createdAt: "2026-09-17T00:00:00.000Z",
  ...extra,
});

/** Real mounted React components: disclosure ownership, preferences and search. */
export async function turnProcessProbe() {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const container = document.createElement("div");
  container.className = "thread-content";
  document.body.append(container);
  const initialSettings = useAppStore.getState().settings;
  const settings: AppSettings = {
    defaultMode: "agent",
    theme: "light",
    enterToSend: true,
    onboardingDismissed: true,
    thinkingDisplayMode: "detailed",
    showThinking: false,
  };
  const errors: unknown[] = [];
  const root = createRoot(container, {
    onUncaughtError: (error) => errors.push(error),
  });
  const notes: string[] = [];
  const check = (value: unknown, name: string) => {
    assert(value, `${name} (${notes.length} checks passed)`);
    notes.push(name);
  };
  const setSettings = (patch: Partial<AppSettings>) => {
    flushSync(() => useAppStore.setState({
      settings: { ...useAppStore.getState().settings!, ...patch },
    }));
  };
  const render = (
    messages: UiMessage[],
    active = false,
    search: TranscriptSearchTarget | null = null,
    key = "turn",
  ) => {
    const { entries } = buildTranscriptEntries(messages);
    assert(entries.some((entry) => entry.kind === "assistant-turn"), "missing turn");
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <TranscriptSearchContext.Provider value={search}>
            {entries.map((entry, index) => (
              <TranscriptEntryView key={`${key}:${index}`} entry={entry}
                isActive={active} isRunning={active} />
            ))}
          </TranscriptSearchContext.Provider>
        </I18nextProvider>,
      ),
    );
    assert(!errors.length, `React error: ${errors.map(String).join("; ")}`);
  };
  const header = () =>
    container.querySelector<HTMLButtonElement>(".turn-process > button");
  const process = () => container.querySelector<HTMLElement>(".turn-process-body");
  const row = (id: string) =>
    container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  const visible = (element: Element | null) => Boolean(element &&
    !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
    element.getBoundingClientRect().height);
  const answerVisible = (id: string, text: string) =>
    visible(row(id)) && row(id)?.textContent?.includes(text) &&
    !row(id)?.closest(".turn-process");
  const stepCount = (count: number) =>
    header()?.textContent?.includes(i18n.t("chat.processingSteps", { count }));
  const click = (element: HTMLElement | null) => {
    assert(element, `missing click target (${notes.length} checks passed)`);
    assert(!(element instanceof HTMLButtonElement && element.disabled),
      `disabled click target: ${element.className} (${notes.length} checks passed)`);
    flushSync(() => element.click());
    assert(!errors.length, `React error: ${errors.map(String).join("; ")}`);
  };
  const waitForSettingsSave = async () => {
    const deadline = performance.now() + 2000;
    while (container.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled !== false) {
      assert(performance.now() < deadline, "settings visibility save did not finish");
      assert(!errors.length, `React error: ${errors.map(String).join("; ")}`);
      // Yield to React's queued commit, checking the observable busy state
      // instead of assuming an awaited callback has already repainted.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  };
  // ActivityDetails deliberately does not mount tool rows until their own
  // group's first expansion, even after the outer process is opened.
  const expandToolGroups = () => {
    for (const button of container.querySelectorAll<HTMLButtonElement>(
      ".tool-activity-group > .tool-activity-header",
    )) {
      if (button.getAttribute("aria-expanded") === "false") click(button);
    }
  };
  const intro = message("intro", "assistant", "Inspecting the files", {
    thinking: "reasoning detail",
    status: "complete",
  });
  const read = message("read", "tool", "read output", {
    toolName: "Read",
    toolCallId: "read-call",
    toolStatus: "success",
    toolArgs: { path: "src/example.ts" },
  });
  const progress = message("progress", "assistant", "Found the problem", {
    status: "complete",
  });
  const edit = message("edit", "tool", "edit output", {
    toolName: "Edit",
    toolCallId: "edit-call",
    toolStatus: "success",
    toolArgs: { path: "src/example.ts" },
  });
  const answer = message("answer", "assistant", "The fix is ready.", {
    status: "complete",
    createdAt: "2026-09-17T00:00:03.000Z",
    responseDurationMs: 1000,
  });
  const messages = [intro, read, progress, edit, answer];
  const streaming: UiMessage = { ...answer, status: "streaming" };
  const failedRead: UiMessage = { ...read, toolStatus: "error", isError: true };
  try {
    flushSync(() => useAppStore.setState({ settings }));
    for (const mode of ["detailed", "compact"] as const) {
      setSettings({ thinkingDisplayMode: mode, showThinking: false });
      const key = `${mode}-group`;
      render(messages, false, null, key);
      check(container.querySelectorAll(".turn-process").length === 1,
        `${mode}: one whole-turn process`);
      check(header()?.getAttribute("aria-expanded") === "false" &&
        !visible(row("intro")) && !visible(row("progress")),
        `${mode}: completed process starts collapsed`);
      check(answerVisible("answer", answer.content), `${mode}: final answer stays outside disclosure`);
      check(stepCount(4), `${mode}: counts both tools and both progress messages without hidden reasoning`);
      click(header());
      check(header()?.getAttribute("aria-expanded") === "true" && visible(row("progress")),
        `${mode}: expanding reveals intermediate progress`);
      check(container.querySelectorAll(".tool-activity-group").length === 2 &&
        !row("read") && !row("edit"), `${mode}: tool groups stay lazy until expanded`);
      expandToolGroups();
      check(visible(row("read")) && visible(row("edit")) &&
        process()?.querySelectorAll(".tool-row").length === 2,
        `${mode}: nested disclosures expose both real tool rows`);
      check(!container.querySelector(".thinking") && !container.textContent?.includes(intro.thinking!),
        `${mode}: showThinking off omits settled reasoning`);

      render([...messages.slice(0, -1), streaming], true, null, key);
      render([...messages.slice(0, -1), { ...streaming, content: "The fix is ready. More details." }],
        true, null, key);
      check(visible(row("progress")) && visible(row("read")) &&
        answerVisible("answer", "More details."), `${mode}: manual open survives streaming deltas`);
      render(messages, false, null, key);
      check(header()?.getAttribute("aria-expanded") === "true" && visible(row("read")),
        `${mode}: manual open and nested choices survive settlement`);
      click(header());
      render([...messages.slice(0, -1), streaming], true, null, key);
      render(messages, false, null, key);
      check(header()?.getAttribute("aria-expanded") === "false" &&
        !visible(row("progress")) && !visible(row("read")),
        `${mode}: manual close survives streaming and settlement`);
      check(answerVisible("answer", answer.content), `${mode}: closing process never hides the answer`);

      // Live process rows are exposed automatically by AssistantTurn. The
      // outer header is a disabled clock while running, not a live toggle.
      render(messages.slice(0, -1), true, null, `${mode}-live`);
      check(visible(row("intro")) && visible(row("progress")) &&
        Array.from(container.querySelectorAll(".tool-activity-group > button")).every(visible) &&
        container.querySelectorAll(".tool-activity-group").length === 2,
        `${mode}: unclaimed live work appears automatically`);
      expandToolGroups();
      check(visible(row("read")) && visible(row("edit")), `${mode}: live tool details remain accessible`);
      // A fresh unclaimed turn tests automatic settlement separately from the
      // reader-owned disclosures exercised above.
      render([...messages.slice(0, -1), streaming], true, null, `${mode}-settle`);
      check(answerVisible("answer", answer.content), `${mode}: live answer streams outside the process`);
      render(messages, false, null, `${mode}-settle`);
      check(header()?.getAttribute("aria-expanded") === "false" && !visible(row("progress")),
        `${mode}: unclaimed process collapses on a completed answer`);

      render([intro, read, { ...answer, status: "aborted" }], false, null, `${mode}-aborted`);
      check(answerVisible("answer", answer.content), `${mode}: stopped partial answer stays accessible`);
      check(visible(row("intro")), `${mode}: stopping before a conclusion retains unfinished progress`);
      render([intro, read, message("failure", "assistant", "", {
        status: "error",
        error: { code: "INTERNAL", message: "Connection failed", retryable: true },
      })], false, null, `${mode}-failure`);
      const errorRow = container.querySelector<HTMLElement>('.assistant-error-row[data-message-id="failure"]');
      check(visible(errorRow) && !errorRow?.closest(".turn-process") &&
        errorRow?.querySelector(".message-error")?.getAttribute("aria-label") === i18n.t("chat.responseError"),
        `${mode}: assistant error card stays accessible`);
      const errorDetails = errorRow?.querySelector<HTMLElement>(".message-error-raw") ?? null;
      check(!visible(errorDetails), `${mode}: raw error details start folded`);
      click(errorRow?.querySelector<HTMLButtonElement>(".message-error-toggle") ?? null);
      check(visible(errorDetails) && errorDetails?.textContent?.includes("Connection failed"),
        `${mode}: expanding error details reveals the original failure`);
      check(visible(row("intro")), `${mode}: assistant failure preserves unfinished progress`);
      render([intro, failedRead], true, null, `${mode}-tool-error`);
      expandToolGroups();
      check(visible(row("read")) && row("read")?.classList.contains("status-error"),
        `${mode}: active failed invocation remains accessible with error presentation`);
      render([intro, failedRead, answer], false, null, `${mode}-recovered`);
      check(header()?.getAttribute("aria-expanded") === "false" &&
        answerVisible("answer", answer.content), `${mode}: completed answer settles a recovered tool failure`);
    }

    render(messages, false, null, "search");
    check(!visible(row("progress")) && !row("read"), "search starts with folded progress and unmounted tools");
    render(messages, false,
      { sessionId: "s", messageId: "progress", query: "problem", requestId: 1 }, "search");
    check(header()?.getAttribute("aria-expanded") === "true" && visible(row("progress")),
      "search reveals hidden intermediate progress");
    render(messages, false, null, "search");
    check(header()?.getAttribute("aria-expanded") === "true", "clearing search retains its disclosure choice");
    click(header());
    render(messages, false,
      { sessionId: "s", messageId: "read", query: "read output", requestId: 2 }, "search");
    check(header()?.getAttribute("aria-expanded") === "true" && visible(row("read")) &&
      row("read")?.closest(".tool-activity-group")?.querySelector("button")?.getAttribute("aria-expanded") === "true",
      "new search opens the outer process and lazy group containing the target tool");
    click(row("read")?.querySelector(".tool-row-header") ?? null);
    check(visible(row("read")?.querySelector(".tool-row-body") ?? null) &&
      row("read")?.textContent?.includes("read output"), "revealed tool still exposes its result through its own disclosure");

    setSettings({ thinkingDisplayMode: "detailed", showThinking: false });
    render(messages, false, null, "visibility");
    click(header());
    expandToolGroups();
    setSettings({ showThinking: true });
    check(stepCount(5) && process()?.querySelectorAll(".tool-row").length === 3 &&
      visible(container.querySelector(".thinking")),
      "showThinking on adds one reasoning row and step to mounted history");
    click(container.querySelector(".thinking > button"));
    check(visible(container.querySelector(".thinking-prose")) &&
      container.querySelector(".thinking-prose")?.textContent?.includes(intro.thinking!) &&
      Boolean(container.querySelector(".thinking-prose")?.closest(".turn-process")),
      "reasoning expands inside the whole-turn process");
    setSettings({ thinkingDisplayMode: "compact" });
    check(visible(container.querySelector(".thinking-prose")) && stepCount(5) &&
      container.querySelectorAll(".turn-process").length === 1,
      "legacy compact selection preserves enabled reasoning and grouping");
    setSettings({ showThinking: false });
    check(!container.querySelector(".thinking") && !container.textContent?.includes(intro.thinking!) &&
      visible(row("read")) && visible(row("edit")) && visible(row("progress")) && stepCount(4),
      "showThinking off updates mounted history while retaining tools and progress");
    setSettings({ thinkingDisplayMode: "detailed" });
    check(!container.querySelector(".thinking") && stepCount(4),
      "legacy detailed selection does not enable reasoning");
    setSettings({ showThinking: true });
    click(container.querySelector(".thinking > button"));
    check(container.querySelector(".thinking-prose")?.textContent?.includes("reasoning detail") &&
      messages[0].thinking === "reasoning detail", "re-enabling thinking restores unchanged stored reasoning");

    const thought = message("thought", "assistant", "", {
      thinking: "Reasoning before the answer",
      status: "streaming",
    });
    for (const mode of ["detailed", "compact"] as const) {
      setSettings({ thinkingDisplayMode: mode, showThinking: false });
      const key = `${mode}-thinking-transition`;
      render([thought], true, null, key);
      check(visible(container.querySelector(".tool-activity-thinking-inline")) &&
        container.textContent?.includes(thought.thinking!) && !container.querySelector(".thinking") && stepCount(1),
        `${mode}: live reasoning has a transient ticker with showThinking off`);
      render([{ ...thought, content: "Answer has started" }], true, null, key);
      check(!container.querySelector(".tool-activity-thinking-inline") &&
        answerVisible("thought", "Answer has started") && stepCount(1),
        `${mode}: first answer delta ends the ticker and retains the observed step count`);
      render([{ ...thought, thinking: undefined, content: "Answer has started. More text." }], true, null, key);
      check(answerVisible("thought", "More text.") && stepCount(1),
        `${mode}: provider replacing reasoning with answer text keeps the live clock count`);
      render([thought, message("separate-answer", "assistant", "Separate answer", { status: "streaming" })],
        true, null, key);
      check(!container.querySelector(".tool-activity-thinking-inline") &&
        answerVisible("separate-answer", "Separate answer"),
        `${mode}: a later answer suppresses stale streaming reasoning`);
      render([{ ...thought, status: "complete" }], false, null, `${mode}-settled-thinking`);
      check(!process() && header()?.disabled && !container.querySelector(".thinking") &&
        !container.textContent?.includes(thought.thinking!),
        `${mode}: settled hidden reasoning leaves no empty disclosure body`);
      render([message("plain", "assistant", "Plain answer", { status: "complete" })],
        false, null, `${mode}-plain`);
      check(!header() && answerVisible("plain", "Plain answer"), `${mode}: plain completed answer needs no process`);
      const provisional = message("provisional", "assistant", "Inspecting now", { status: "streaming" });
      render([provisional], true, null, `${mode}-provisional`);
      check(answerVisible("provisional", "Inspecting now"), `${mode}: initial streamed text is immediately readable`);
      render([provisional, read], true, null, `${mode}-provisional`);
      check(visible(row("provisional")) && Boolean(row("provisional")?.closest(".turn-process")),
        `${mode}: later tools move provisional text into the visible process`);
    }
    setSettings({ showThinking: true });
    render([thought], true, null, "visible-live-thinking");
    check(visible(container.querySelector(".thinking-prose")) &&
      container.querySelector(".thinking > button")?.getAttribute("aria-expanded") === "true",
      "enabled live reasoning opens its own row automatically");
    click(container.querySelector(".thinking > button"));
    render([{ ...thought, thinking: "Reasoning before the answer, continued" }],
      true, null, "visible-live-thinking");
    check(!container.querySelector(".thinking-prose") &&
      container.querySelector(".thinking > button")?.getAttribute("aria-expanded") === "false",
      "manually closed reasoning row stays closed across live deltas");
    click(container.querySelector(".thinking > button"));
    render([{ ...thought, content: "Visible answer", status: "complete" }], false, null, "visible-live-thinking");
    check(header()?.getAttribute("aria-expanded") === "false" && answerVisible("thought", "Visible answer"),
      "settled answer stays accessible while its unclaimed outer process collapses");
    click(header());
    check(visible(container.querySelector(".thinking-prose")) &&
      container.querySelector(".thinking > button")?.getAttribute("aria-expanded") === "true",
      "reopening the settled process retains the manual reasoning expansion");

    // A real live -> completed turn keeps guidance visible, but removes the
    // per-message padding and invisible action row from the completed stack.
    const guidance = [
      message("request", "user", "Inspect the workspace"), intro, read,
      message("guide-one", "user", "Check the old cards too", { steering: true }),
      message("guide-two", "user", "Package it for testing", { steering: true }),
      message("guide-three", "user", "Any update?", { steering: true }),
      answer,
    ];
    const bubble = (id: string) => row(id)?.querySelector<HTMLElement>(".message-bubble");
    const bubbleGap = () => {
      const first = bubble("guide-one");
      const second = bubble("guide-two");
      assert(first && second, "guidance bubbles missing");
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom;
    };
    render(guidance, true, null, "guidance-rhythm");
    const liveGap = bubbleGap();
    check(liveGap > 40, "live guidance retains its existing action-row spacing");
    render(guidance, false, null, "guidance-rhythm");
    check(Math.abs(bubbleGap() - 8) < 1,
      "settled guidance bubbles use the compact 8px process gap");
    check(visible(row("guide-three")) && answerVisible("answer", answer.content),
      "completed guidance and final answer remain visible in order");
    const actions = row("guide-two")?.querySelector<HTMLElement>(".message-actions");
    const action = actions?.querySelector<HTMLButtonElement>("button");
    assert(actions && action, "guidance action missing");
    const assertActionsBeforeBubble = (id: string) => {
      const toolbar = row(id)?.querySelector<HTMLElement>(".message-actions");
      const plate = bubble(id) ?? row(id)?.querySelector<HTMLElement>(".message-user-images");
      assert(toolbar && plate, "guidance toolbar or plate missing");
      const toolbarBounds = toolbar.getBoundingClientRect();
      const plateBounds = plate.getBoundingClientRect();
      check(toolbarBounds.right <= plateBounds.left - 7 &&
        toolbarBounds.top < plateBounds.bottom && toolbarBounds.bottom > plateBounds.top,
        `${id}: collapsed actions sit beside the left edge of their bubble`);
      check(toolbarBounds.left >= container.getBoundingClientRect().left,
        `${id}: collapsed actions stay inside the transcript`);
    };
    assertActionsBeforeBubble("guide-two");
    check(actions.querySelector("time") && actions.querySelectorAll("button").length === 3,
      "collapsed guidance retains its timestamp, copy, edit and delete controls");
    action.focus();
    getComputedStyle(actions).opacity;
    await Promise.all(actions.getAnimations().map((animation) => animation.finished));
    check(document.activeElement === action && getComputedStyle(actions).opacity === "1",
      "compact guidance actions remain visible on keyboard focus");
    const otherActions = row("guide-one")?.querySelector<HTMLElement>(".message-actions");
    check(otherActions && getComputedStyle(otherActions).opacity === "0",
      "focusing one guidance does not expose neighboring action toolbars");
    check(Math.abs(bubbleGap() - 8) < 1, "focusing actions does not shift compact messages");
    action.blur();
    click(header());
    await Promise.allSettled(container.getAnimations({ subtree: true }).map((animation) => animation.finished));
    const expandedBubbleBounds = bubble("guide-two")!.getBoundingClientRect();
    const expandedActionsBounds = actions.getBoundingClientRect();
    check(visible(row("intro")) && expandedActionsBounds.top >= expandedBubbleBounds.bottom &&
      getComputedStyle(actions).position === "static" &&
      getComputedStyle(row("guide-two")!).paddingTop === "12px",
      "expanding the completed process restores normal actions below the bubble");
    check(Math.abs(bubbleGap() - liveGap) < 1,
      "expanded history uses the same guidance spacing as a live turn");
    click(header());
    await Promise.allSettled(container.getAnimations({ subtree: true }).map((animation) => animation.finished));
    assertActionsBeforeBubble("guide-two");
    render(guidance, true, null, "guidance-rhythm");
    check(Math.abs(bubbleGap() - liveGap) < 1,
      "a running turn restores the unchanged guidance layout");

    const readImage = api.fsReadImageDataUrl;
    try {
      api.fsReadImageDataUrl = async () => ({ kind: "image",
        dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5f8AAAAASUVORK5CYII=" });
      await loadReferencedImage(useAppStore.getState().workspace?.path ?? null, "guidance.png", "image/png");
    } finally {
      api.fsReadImageDataUrl = readImage;
    }
    container.style.width = "360px";
    const attachmentGuidance = [...guidance.slice(0, -1),
      message("guide-image", "user", "", { steering: true,
        attachments: [{ kind: "image", name: "guidance.png", ref: "guidance.png", mimeType: "image/png" }],
      }), answer];
    render(attachmentGuidance, false, null, "narrow-guidance");
    assertActionsBeforeBubble("guide-two");
    assertActionsBeforeBubble("guide-image");
    check(Math.abs(bubbleGap() - 8) < 1,
      "narrow completed guidance preserves the compact gap");
    const image = row("guide-image")?.querySelector<HTMLElement>(".message-attachment-image");
    check(visible(image ?? null) && !bubble("guide-image"),
      "attachment-only completed guidance keeps its image without an empty bubble");
    const imageElement = image!.querySelector("img");
    assert(imageElement, "guidance image missing");
    await imageElement.decode();
    const imageBounds = image!.getBoundingClientRect();
    const lastBubbleBounds = bubble("guide-three")!.getBoundingClientRect();
    check(Math.abs(imageBounds.top - lastBubbleBounds.bottom - 8) < 1 &&
      Math.abs(imageBounds.right - lastBubbleBounds.right) < 1,
      "attachment-only guidance follows the same compact right-aligned stack");
    const requestActions = row("request")?.querySelector<HTMLElement>(".message-actions");
    check(getComputedStyle(row("request")!).paddingTop === "12px" &&
      requestActions && getComputedStyle(requestActions).position === "static",
      "top-level user prompt retains its existing padding and action row");
    container.style.removeProperty("width");

    const saved: Partial<AppSettings>[] = [];
    const SettingsControl = () => {
      const current = useAppStore((state) => state.settings!);
      return <ThinkingDisplayModeRow settings={current} saveSettings={async (patch) => {
        saved.push(patch);
        useAppStore.setState({ settings: { ...useAppStore.getState().settings!, ...patch } });
      }} />;
    };
    const renderSettings = (key: string) => flushSync(() => root.render(
      <I18nextProvider i18n={i18n}><SettingsControl key={key} /></I18nextProvider>,
    ));
    setSettings({ thinkingDisplayMode: "detailed", showThinking: true });
    renderSettings("settings");
    click(container.querySelector('button[aria-haspopup="listbox"]'));
    click(Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === i18n.t("settings.thinkingDisplayCompact"),
    ) ?? null);
    check(saved.length === 1 && saved[0].thinkingDisplayMode === "compact" &&
      useAppStore.getState().settings?.thinkingDisplayMode === "compact" &&
      useAppStore.getState().settings?.showThinking === true,
      "settings control saves compact without changing showThinking");
    renderSettings("settings-remount");
    check(container.querySelector('button[aria-haspopup="listbox"]')?.textContent?.includes(
      i18n.t("settings.thinkingDisplayCompact")), "saved compact selection survives settings control remount");
    click(container.querySelector('[role="switch"]'));
    await waitForSettingsSave();
    check(saved.length === 2 && saved[1].showThinking === false &&
      container.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "false" &&
      useAppStore.getState().settings?.thinkingDisplayMode === "compact",
      "settings visibility switch saves independently of compact selection");
    click(container.querySelector('[role="switch"]'));
    await waitForSettingsSave();
    render(messages, false, null, "saved-settings");
    click(header());
    expandToolGroups();
    check(saved.length === 3 && saved[2].showThinking === true && stepCount(5) &&
      visible(container.querySelector(".thinking")) && visible(row("read")) &&
      useAppStore.getState().settings?.thinkingDisplayMode === "compact" &&
      intro.thinking === "reasoning detail", "saved independent preferences apply to transcript history without data loss");
    check(!errors.length, "probe completes without React errors");
    return { ok: true, checks: notes };
  } finally {
    flushSync(() => root.unmount());
    useAppStore.setState({ settings: initialSettings });
    container.remove();
  }
}
