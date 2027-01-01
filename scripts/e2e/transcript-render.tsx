import { turnProcessProbe } from "./turn-process";
import { orderedAssistantBlocksProbe } from "./ordered-assistant-blocks";
import { messageMetaAlignmentProbe } from "./message-meta-alignment";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import type { AgentActivity, AppSettings, UiMessage } from "@asterdesk/shared";
import { AssistantTurn } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { AppearanceColorRows } from "../../apps/desktop/src/components/settings/AppearanceColorRows";
import { applyAppearanceColors } from "../../apps/desktop/src/lib/appearance-colors";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { ToolRow } from "../../apps/desktop/src/features/chat/transcript/ToolRow";
import { ActivityGroup, RunActivityIndicator } from "../../apps/desktop/src/features/chat/transcript/ActivityGroup";

declare global {
  var __activityGroupRenders: string[];
  var transcriptRenderProbe: () => Promise<unknown>;
  var transcriptRuntimeSlotProbe: () => Promise<unknown>;
  var sendHandoffProbe: () => Promise<unknown>;
  var toolRunLayoutProbe: () => Promise<unknown>;
  var messageMetaAlignmentProbe: () => Promise<unknown>;
}

globalThis.messageMetaAlignmentProbe = messageMetaAlignmentProbe;

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const fixtureSettings: AppSettings = {
  defaultMode: "agent",
  theme: "dark",
  enterToSend: true,
  onboardingDismissed: true,
  thinkingDisplayMode: "detailed",
  showThinking: false,
};
const createdAt = "2026-09-13T00:00:00.000Z";
const message = (
  id: string,
  role: UiMessage["role"],
  content: string,
  extra: Partial<UiMessage> = {},
): UiMessage => ({ id, role, content, createdAt, ...extra });

/** Real React DOM + production transcript components; no component/hook mocks. */
globalThis.transcriptRenderProbe = async () => {
  const initialSettings = useAppStore.getState().settings;
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const renderErrors: unknown[] = [];
  const root = createRoot(container, {
    onUncaughtError: (error) => {
      renderErrors.push(error);
    },
  });
  const render = (messages: UiMessage[]) => {
    const entry = buildTranscriptEntries(messages).entries.find(
      (item) => item.kind === "assistant-turn",
    );
    assert(entry?.kind === "assistant-turn", "assistant turn missing");
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <AssistantTurn entry={entry} isActive />
        </I18nextProvider>,
      ),
    );
    assert(
      renderErrors.length === 0,
      `React render failed: ${renderErrors.map(String).join("; ")}`,
    );
  };
  try {
    useAppStore.setState({ settings: fixtureSettings });
    const groups = 100;
    let messages = [message("user", "user", "Inspect the workspace")];
    for (let index = 0; index < groups; index++) {
      messages.push(
        message(`tool-${index}`, "tool", "done", {
          toolName: "Bash",
          toolCallId: `call-${index}`,
          toolStatus: "success",
          toolArgs: { command: `printf step-${index}` },
          toolResult: { details: { stdout: "done", exitCode: 0 } },
        }),
      );
      messages.push(
        message(`answer-${index}`, "assistant", `Finished step ${index}.`),
      );
    }
    render(messages);
    const firstGroupHeader = container.querySelector<HTMLButtonElement>(
      ".tool-activity-group > .tool-activity-header",
    );
    assert(firstGroupHeader, "first tool group header missing");
    flushSync(() => firstGroupHeader.click());
    assert(firstGroupHeader.getAttribute("aria-expanded") === "true", "first tool group did not expand");
    assert(
      container.querySelector('[data-message-id="tool-0"]')?.textContent?.includes("step-0"),
      "original command missing from expanded tool group",
    );
    globalThis.__activityGroupRenders = [];
    const startedAt = performance.now();
    for (let update = 0; update < 20; update++) {
      messages = [...messages];
      messages[messages.length - 1] = {
        ...messages.at(-1)!,
        content: `Streaming fragment ${update}`,
        status: "streaming",
      };
      render(messages);
    }
    const textUpdateRenders = globalThis.__activityGroupRenders.length;
    const textUpdateDurationMs = performance.now() - startedAt;
    assert(
      container.textContent?.includes("Streaming fragment 19"),
      `streaming tail did not update: ${container.textContent?.slice(-500)}, renders=${textUpdateRenders}`,
    );
    assert(
      textUpdateRenders === 0,
      `${groups} unchanged activity groups rendered ${textUpdateRenders} times across 20 text updates`,
    );

    globalThis.__activityGroupRenders = [];
    messages = [...messages];
    messages[1] = {
      ...messages[1],
      toolArgs: { command: "printf changed-command" },
    };
    render(messages);
    assert(
      globalThis.__activityGroupRenders.join(",") === "tool-0",
      "changed tool group did not render exactly once",
    );
    assert(
      container.textContent?.includes("changed-command"),
      "changed tool row not visible",
    );

    // Keep Task's own message stable: a later lifecycle result must still
    // update its terminal status and timing (#238), unlike unrelated text.
    const start = Date.now() - 12_000;
    const task = message("task", "tool", "started", {
      toolName: "Task",
      toolCallId: "task-call",
      toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Inspect a module" },
      toolResult: {
        details: {
          delegationId: "delegate",
          status: "running",
          startedAt: start,
        },
      },
    });
    let lifecycle = message("wait", "tool", "running", {
      toolName: "TaskWait",
      toolCallId: "wait-call",
      toolStatus: "success",
      toolResult: {
        details: {
          delegations: [
            { delegationId: "delegate", status: "running", startedAt: start },
          ],
        },
      },
    });
    const taskMessages = () => [
      message("user", "user", "Delegate"),
      task,
      message("between", "assistant", "Waiting"),
      lifecycle,
      message("tail", "assistant", "Continuing"),
    ];
    render(taskMessages());
    assert(
      container.querySelector(".has-subagents")?.classList.contains("active"),
      "running Task group is not active",
    );
    globalThis.__activityGroupRenders = [];
    lifecycle = {
      ...lifecycle,
      content: "completed",
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: "delegate",
              status: "completed",
              startedAt: start,
              completedAt: start + 2_000,
            },
          ],
        },
      },
    };
    render(taskMessages());
    assert(
      globalThis.__activityGroupRenders.includes("task"),
      "Task group ignored a lifecycle status update",
    );
    const topology = container.querySelector(".has-subagents");
    const taskDuration = () => container
      .querySelector(".has-subagents .subagent-activity-metrics")
      ?.textContent?.split("·").at(-1)?.trim();
    assert(
      taskDuration() === "2s",
      "Task completion timing did not update to 2s",
    );
    assert(
      !topology?.classList.contains("active"),
      "completed Task group is still active",
    );

    globalThis.__activityGroupRenders = [];
    lifecycle = {
      ...lifecycle,
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: "delegate",
              status: "completed",
              startedAt: start,
              completedAt: start + 4_000,
            },
          ],
        },
      },
    };
    render(taskMessages());
    assert(
      globalThis.__activityGroupRenders.includes("task"),
      "Task group ignored a timing-only update",
    );
    assert(
      taskDuration() === "4s",
      "Task completion timing did not update to 4s",
    );

    return {
      ok: true,
      groups,
      textUpdates: 20,
      textUpdateRenders,
      changedToolRenders: 1,
      taskLifecycleUpdated: true,
      taskTimingUpdated: true,
      turnProcess: await turnProcessProbe(),
      orderedAssistantBlocks: await orderedAssistantBlocksProbe(),
      textUpdateDurationMs,
    };
  } finally {
    flushSync(() => root.unmount());
    container.remove();
    useAppStore.setState({ settings: initialSettings });
  }
};

/** Real viewport geometry for pre-stream timing and the assistant-owned tail phase. */
globalThis.transcriptRuntimeSlotProbe = async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const initialState = useAppStore.getState();
  const initialTheme = document.documentElement.dataset.theme;
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column;min-height:0";
  document.body.append(host);
  const renderErrors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => renderErrors.push(error),
  });
  const failures: string[] = [];
  let checks = 0;
  const check = (passed: unknown, label: string) => {
    checks++;
    if (!passed) failures.push(label);
  };
  const sessionId = "runtime-slot";
  const turnId = "runtime-slot-turn";
  const since = Date.now();
  // Separate completed turns keep real, overflowing history visible even when
  // the live turn's process settles and folds.
  const history: UiMessage[] = [];
  for (let index = 0; index < 8; index++) {
    history.push(
      message(`user-${index}`, "user", `Inspect workspace step ${index}`),
      message(`tool-${index}`, "tool", "done", {
        toolName: "Bash", toolCallId: `call-${index}`, toolStatus: "success",
        toolArgs: { command: `printf step-${index}` },
        toolResult: { details: { stdout: "done", exitCode: 0 } },
      }),
      message(`answer-${index}`, "assistant", `Finished step ${index}.`, { status: "complete" }),
    );
  }
  const request = message("user", "user", "Inspect the remaining workspace", {
    createdAt: new Date(since - 1000).toISOString(),
  });
  let messages = [...history, request];
  let running = true;
  let admitted = false;
  let paneVisible = true;
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const content = () => host.querySelector<HTMLElement>(".thread-content");
  const scroller = () => host.querySelector<HTMLElement>(".thread-scroll");
  const lane = () => host.querySelector<HTMLElement>(".transcript-runtime-status");
  const phase = () => host.querySelector<HTMLElement>(
    '.transcript-runtime-status > .transcript-runtime-phase, [data-turn-tail-phase="true"]',
  );
  const indicator = () => host.querySelector<HTMLElement>('[data-testid="run-activity-indicator"]');
  const measure = () => ({
    contentHeight: content()?.getBoundingClientRect().height ?? null,
    scrollHeight: scroller()?.scrollHeight ?? null,
    scrollTop: scroller()?.scrollTop ?? null,
    rows: [...host.querySelectorAll<HTMLElement>(".message-row")].map((row) => ({
      id: row.dataset.messageId ?? row.dataset.minimapId ?? row.dataset.rowRole,
      top: row.getBoundingClientRect().top,
      bottom: row.getBoundingClientRect().bottom,
    })),
  });
  // Wait for bounded mounting, font metrics, row heights and follow scrolling.
  // Compare every row so equal total heights cannot conceal internal movement.
  const settle = async () => {
    let previous = "";
    for (let attempt = 0; attempt < 60; attempt++) {
      await frame();
      const geometry = JSON.stringify(measure());
      if (geometry === previous) return;
      previous = geometry;
    }
    check(false, "transcript geometry did not settle within 60 frames");
  };
  const snapshots: unknown[] = [];
  const snapshot = (label: string) => {
    const geometry = measure();
    snapshots.push({ label, ...geometry,
      laneHeight: lane()?.getBoundingClientRect().height ?? null,
      phaseHeight: phase()?.getBoundingClientRect().height ?? null,
      phaseText: phase()?.textContent ?? null,
    });
    return geometry;
  };
  type Snap = ReturnType<typeof measure>;
  const compare = (label: string, state: Snap, baseline: Snap) => {
    for (const field of ["contentHeight", "scrollHeight", "scrollTop"] as const) {
      const before = baseline[field];
      const after = state[field];
      check(before !== null && after !== null && Math.abs(after - before) <= 0.01,
        `${label}: ${field} changed (${after} vs ${before})`);
    }
    check(state.rows.length === baseline.rows.length, `${label}: message row count changed`);
    baseline.rows.forEach((before, index) => {
      const after = state.rows[index];
      check(after && after.id === before.id &&
        Math.abs(after.top - before.top) <= 0.01 && Math.abs(after.bottom - before.bottom) <= 0.01,
      `${label}: row ${index} (${before.id}) moved`);
    });
  };
  const paint = () => root.render(
    <I18nextProvider i18n={i18n}>
      <div className="session-pane" data-visible={paneVisible}>
        <ChatTranscript sessionId={sessionId} messages={messages} isRunning={running} paneVisible={paneVisible} />
      </div>
    </I18nextProvider>,
  );
  const update = (activity: AgentActivity | undefined, completed = false) => flushSync(() => {
    useAppStore.setState({
      agentStatuses: { ...initialState.agentStatuses, [sessionId]: {
        sessionId, isRunning: running, pendingToolConfirmations: 0,
        currentTurnId: running && admitted ? turnId : undefined,
        turnStartedAt: since - 1000, activity,
      } },
      latestTurnResults: !completed ? initialState.latestTurnResults : {
        ...initialState.latestTurnResults,
        [sessionId]: { turnId, status: "completed", finishedAt: since + 1000 },
      },
    });
    paint();
  });
  const checkPhase = (label: string, expectedPhase: AgentActivity["phase"]) => {
    const element = indicator();
    check(host.querySelectorAll('[data-testid="run-activity-indicator"]').length === 1,
      `${label}: expected exactly one active phase`);
    check(element?.dataset.phase === expectedPhase, `${label}: wrong runtime phase`);
    check(element?.getAttribute("role") === "status" && element.getAttribute("aria-live") === "polite" &&
      phase()?.getAttribute("aria-hidden") !== "true", `${label}: phase lost live-region semantics`);
    check(Boolean(element?.textContent?.trim()) && (phase()?.getBoundingClientRect().height ?? 0) > 0,
      `${label}: phase has no visible label`);
  };
  const checkCleared = (label: string) => {
    check(!indicator(), `${label}: active indicator remained mounted`);
    check(!host.querySelector('[data-turn-tail-phase="true"]'), `${label}: assistant tail phase remained mounted`);
    check(!phase()?.textContent && (phase()?.getBoundingClientRect().height ?? 0) === 0,
      `${label}: empty phase retained text or reserved a row`);
  };
  try {
    useAppStore.setState({ settings: fixtureSettings });
    update(undefined);
    await document.fonts.ready;
    await settle();
    const pending = snapshot("pre-stream clock only");
    const clock = lane()?.querySelector(".turn-process-label");
    check(clock?.textContent?.trim(), "pre-stream lane has no elapsed clock");
    check(lane()?.getAttribute("role") === "status" && lane()?.getAttribute("aria-live") === "polite",
      "pre-stream lane lost live-region semantics");
    checkCleared("pre-stream clock only");
    check((pending.scrollTop ?? 0) > 0 && pending.rows.length > 8,
      "fixture does not exercise overflowing, bottom-followed history");
    const bubble = host.querySelector(".message-row.user .message-bubble");
    assert(bubble, "missing user message");
    for (const theme of ["dark", "light"]) {
      document.documentElement.dataset.theme = theme;
      await frame();
      const ink = getComputedStyle(bubble);
      check(ink.backgroundColor === (theme === "light" ? "rgb(247, 247, 247)" : "rgb(0, 0, 0)") &&
        ink.color === (theme === "light" ? "rgb(32, 33, 36)" : "rgb(255, 255, 255)"),
        `${theme}: unexpected user bubble ${ink.backgroundColor} / ${ink.color}`);
      const element = lane();
      assert(element, "pre-stream timing lane missing");
      const style = getComputedStyle(element);
      check(style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderTopWidth === "0px" &&
        style.borderBottomWidth === "0px" && style.boxShadow === "none",
      `${theme}: pre-stream lane paints an unwanted surface`);
    }
    const controls = document.createElement("div");
    document.body.append(controls);
    const colorsRoot = createRoot(controls);
    let settings: AppSettings = { ...fixtureSettings, theme: "light" };
    const renderColors = () => flushSync(() => colorsRoot.render(
      <I18nextProvider i18n={i18n}>
        <AppearanceColorRows settings={settings} saveSettings={async patch => {
          settings = { ...settings, ...patch };
          applyAppearanceColors(document.documentElement, settings);
          renderColors();
        }} />
      </I18nextProvider>,
    ));
    try {
      renderColors();
      const trigger = controls.querySelector<HTMLButtonElement>('[aria-label="User messages"]');
      assert(trigger, "user palette missing");
      const swatch = (item: Element) => getComputedStyle(item.querySelector(".appearance-color-dot")!).backgroundColor;
      for (const [label, expected] of [["Black", "rgb(0, 0, 0)"], ["Default", "rgb(247, 247, 247)"]]) {
        trigger.click();
        await frame();
        const options = [...document.querySelectorAll<HTMLButtonElement>(".appearance-color-option")];
        const choice = options.find(item => item.textContent?.trim() === label);
        assert(choice, "missing palette option " + label);
        check(swatch(choice) === expected, label + " preview disagrees with bubble palette");
        choice.click();
        await frame();
        check(swatch(trigger) === expected && getComputedStyle(bubble).backgroundColor === expected,
          label + " selection did not update the swatch and bubble together");
      }
    } finally {
      colorsRoot.unmount();
      controls.remove();
      document.documentElement.style.removeProperty("--ds-text-link");
    }
    document.documentElement.dataset.theme = "dark";
    // Publish admission after the request's pending clock, as on direct send.
    admitted = true;
    update({ phase: "waiting-model", since });
    await settle();
    checkPhase("pre-stream waiting", "waiting-model");
    const waiting = snapshot("pre-stream waiting");
    const pendingPhase = phase();
    check(lane()?.querySelector(".turn-process-label") === clock,
      "waiting remounted the pre-stream clock");
    update({ phase: "retrying", since, attempt: 1 });
    await settle();
    checkPhase("pre-stream retry", "retrying");
    check(phase() === pendingPhase, "retry remounted the pre-stream phase slot");
    compare("pre-stream retry", snapshot("pre-stream retry"), waiting);
    // A coarse idle frame during reconnect retains the clock and request owner.
    running = false;
    update({ phase: "waiting-model", since, retryAttempt: 2 });
    await settle();
    checkPhase("pre-stream reconnect", "waiting-model");
    compare("pre-stream reconnect", snapshot("pre-stream reconnect"), waiting);
    running = true;
    update(undefined);
    await settle();
    checkCleared("pre-stream waiting cleared");
    compare("pre-stream waiting cleared", snapshot("pre-stream cleared"), pending);

    const tailTool = message("tool-tail", "tool", "done", {
      toolName: "Bash", toolCallId: "call-tail", toolStatus: "success",
      toolArgs: { command: "printf tail" },
      toolResult: { details: { stdout: "done", exitCode: 0 } },
    });
    update({ phase: "waiting-model", since });
    await settle();
    messages = [...messages, tailTool];
    update(undefined);
    await settle();
    check(!lane() && host.querySelector(".turn-process.active"),
      "assistant work did not take ownership from the standalone lane");
    checkCleared("completed tool owns tail");
    const toolRest = snapshot("completed tool owns tail");
    // The first real work replaces waiting without moving existing history or
    // the request. The added assistant row has its own new identity.
    compare("waiting hands off to first tool", {
      ...toolRest, rows: toolRest.rows.slice(0, waiting.rows.length),
    }, waiting);
    update({ phase: "waiting-model", since });
    await settle();
    checkCleared("concrete tool suppresses ordinary waiting");
    compare("concrete tool suppresses ordinary waiting", snapshot("tool waiting suppressed"), toolRest);
    update({ phase: "retrying", since, attempt: 1 });
    await settle();
    checkPhase("retry outranks completed tool", "retrying");
    check(!lane() && indicator()?.closest('[data-turn-tail-phase="true"]'),
      "assistant retry duplicated the standalone lane or lost its tail owner");
    const retry = snapshot("assistant retry");
    const tailPhase = phase();
    const header = host.querySelector(".turn-process.active > button");
    const toolGroup = host.querySelector(".turn-process.active .tool-activity-group");
    check(toolGroup && tailPhase &&
      Boolean(toolGroup.compareDocumentPosition(tailPhase) & Node.DOCUMENT_POSITION_FOLLOWING),
    "reconnect phase must trail the existing work");
    for (const activity of [
      { phase: "retrying", since, attempt: 2 },
      { phase: "waiting-model", since, retryAttempt: 2 },
      { phase: "waiting-subagents", since, subagentCount: 1 },
    ] satisfies AgentActivity[]) {
      update(activity);
      await settle();
      checkPhase(`assistant ${activity.phase}`, activity.phase);
      check(phase() === tailPhase && host.querySelector(".turn-process.active > button") === header &&
        host.querySelector(".turn-process.active .tool-activity-group") === toolGroup,
      `assistant ${activity.phase}: reconnect remounted clock, phase or work`);
      compare(`assistant ${activity.phase}`, snapshot(`assistant ${activity.phase}`), retry);
    }
    update(undefined);
    await settle();
    checkCleared("assistant waiting cleared");
    compare("assistant waiting cleared", snapshot("assistant cleared"), toolRest);

    // Inspect a running delegate, fold it again, then let progress arrive in
    // the retained pane. The title hold must end when leaving the session.
    const task = message("delegate-task", "tool", "started", {
      toolName: "Task", toolCallId: "delegate-call", toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Inspect a module" },
      toolResult: { details: { delegationId: "delegate", status: "running", startedAt: since } },
    });
    const waitingForAgent = { phase: "waiting-subagents", since, subagentCount: 1 } satisfies AgentActivity;
    messages = [...messages, task];
    update(waitingForAgent);
    await settle();
    const card = host.querySelector<HTMLButtonElement>(".has-subagents .tool-activity-header");
    const viewport = scroller();
    assert(card && viewport, "missing delegate card or transcript viewport");
    const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    check(Math.abs(gap()) <= 1, "delegate card did not start at the bottom");
    for (const expanded of [true, false]) {
      flushSync(() => card.click());
      await settle();
      check(card.ariaExpanded === String(expanded), "delegate disclosure did not toggle");
    }
    paneVisible = false;
    update(waitingForAgent);
    await frame();
    messages = [...messages, message("progress", "assistant", "Checking the remaining modules."),
      { ...tailTool, id: "later-tool", toolCallId: "later-call" }];
    update(waitingForAgent);
    await frame();
    paneVisible = true;
    update(waitingForAgent);
    await settle();
    checkPhase("delegate revisit", "waiting-subagents");
    check(Math.abs(gap()) <= 1 && !host.querySelector(".jump-latest-btn"),
      "delegate revisit lost follow at " + gap() + "px from bottom");

    // A resumed answer supersedes even a stale retry payload; completing the
    // runtime must release the latch and leave no active phase or active clock.
    messages = [...messages, message("answer-tail", "assistant", "The workspace is ready.", {
      createdAt: new Date(since + 1000).toISOString(), status: "streaming",
    })];
    update({ phase: "waiting-model", since, retryAttempt: 2 });
    await settle();
    checkCleared("resumed answer");
    const answer = host.querySelector('[data-message-id="answer-tail"]');
    check(answer?.textContent?.includes("The workspace is ready."), "resumed answer is not readable");
    messages = messages.map((item) => item.id === "answer-tail" ? { ...item, status: "complete" } : item);
    running = false;
    update(undefined, true);
    await settle();
    snapshot("completed idle");
    checkCleared("completed idle");
    check(!lane() && !host.querySelector(".turn-process.active"), "completed idle retains an active phase or clock");
    check(host.querySelector('[data-message-id="answer-tail"]') === answer,
      "completion remounted the resumed answer");
    check(!renderErrors.length, `React render failed: ${renderErrors.map(String).join("; ")}`);
    return { ok: failures.length === 0, checks, snapshots, idleLaneMounted: lane() !== null, failures };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    useAppStore.setState({
      settings: initialState.settings,
      agentStatuses: initialState.agentStatuses,
      latestTurnResults: initialState.latestTurnResults,
    });
    if (initialTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = initialTheme;
  }
};

/** Layout-only fixture: no desktop boot, host, shell execution or real clipboard. */
globalThis.toolRunLayoutProbe = async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied = text; } },
  });
  const command = `Set-Location 'D:\\项目 workspace'; ${"Write-Output 'long argument'; ".repeat(80)}\r\nWrite-Output '${"x".repeat(2048)}'`;
  const snapshots: unknown[] = [];
  const get = (selector: string) => {
    const element = host.querySelector<HTMLElement>(selector);
    assert(element, `missing ${selector}`);
    return element;
  };
  const click = (selector: string) => flushSync(() => get(selector).click());
  const checkDuration = (context: string) => {
    const label = get(".tool-row-summary").getBoundingClientRect();
    const duration = get(".tool-row-state").getBoundingClientRect();
    const offset = duration.top + duration.height / 2 - (label.top + label.height / 2);
    assert(Math.abs(offset) <= 1, `${context}: duration offset by ${offset}px`);
  };
  try {
    const script = message("script", "tool", "", {
      toolName: "exec", toolCallId: "script", toolStatus: "success", toolDurationMs: 16000,
      toolArgs: { code: "const value = 'long script preview'; ".repeat(30) },
    });
    flushSync(() => root.render(
      <I18nextProvider i18n={i18n}>
        <div className="thread-content"><ToolRow message={script} /></div>
      </I18nextProvider>,
    ));
    assert(get(".tool-row-state").textContent === "16s", "script duration missing");
    checkDuration("completed script");
    for (const width of [720, 450, 320]) {
      host.style.width = `${width}px`;
      for (const mode of ["direct", "group", "embedded"] as const) {
        for (const toolStatus of ["running", "success", "error"] as const) {
          const tool = message("long-command", "tool", "", {
            toolName: "Bash", toolCallId: "long-command", toolArgs: { command }, toolStatus,
            toolDurationMs: toolStatus === "running" ? undefined : 4000,
          });
          flushSync(() => root.render(
            <I18nextProvider i18n={i18n}>
              {/* Production transcript rails contain the disclosure hover overhang. */}
              <div className="thread-content">
                <div key={`${width}-${mode}-${toolStatus}`} className="message-row assistant">
                  <div className="message-col">
                    {mode === "direct" ? <ToolRow message={tool} /> : mode === "embedded" ? (
                      <div className="turn-process open"><div className="turn-process-body">
                        <ActivityGroup items={[{ kind: "tool", message: tool }]} isActive embedded />
                      </div></div>
                    ) : <ActivityGroup items={[{ kind: "tool", message: tool }]} isActive />}
                  </div>
                </div>
                <div className="transcript-runtime-status">
                  <RunActivityIndicator activity={{ phase: "waiting-subagents", since: Date.now(),
                    subagentCount: 1, agents: [{ delegationId: "waiting", name: command, lastToolName: "Bash" }] } as AgentActivity} />
                </div>
              </div>
            </I18nextProvider>,
          ));
          if (mode !== "direct") {
            assert(get(".tool-activity-header").getAttribute("aria-expanded") === "false",
              "activity details must start collapsed");
            assert(!host.querySelector(".tool-row-summary"),
              "collapsed activity must not mount tool details before first expansion");
            click(".tool-activity-header");
          }
          const summary = get(".tool-row-summary");
          const column = get(".message-col").getBoundingClientRect();
          const head = get(".tool-row-head").getBoundingClientRect();
          assert(summary.textContent === command, "summary lost command data");
          assert(summary.scrollWidth > summary.clientWidth, "long command is not constrained");
          assert(getComputedStyle(summary).textOverflow === "ellipsis", "summary lacks ellipsis");
          assert(head.right <= column.right + 4.5, "run head exceeds prose width");
          checkDuration(`${width}/${mode}/${toolStatus}`);
          for (const selector of [".tool-row-icon", ".tool-row-state", ".tool-row-caret"]) {
            const box = get(selector).getBoundingClientRect();
            assert(box.width > 0 && box.left >= head.left && box.right <= head.right, `${selector} squeezed off row`);
          }
          assert(host.scrollWidth <= width + 4,
            `${width}/${mode}/${toolStatus}: transcript overflows its viewport (${host.scrollWidth}px)`);
          assert(get(".tool-row-header").getAttribute("aria-expanded") === "false",
            "command details must start collapsed");
          copied = "";
          click(".tool-row-header");
          assert(get(".tool-row-body .tool-row-content").textContent === command, "details lost whitespace or command suffix");
          click(".tool-row-body .tool-row-copy");
          assert(copied === command, "detail copy truncated the command");
          assert(get(".tool-row-header").getAttribute("aria-expanded") === "true",
            "copying command details must not toggle the disclosure");
          assert(host.scrollWidth <= width + 4,
            `${width}/${mode}/${toolStatus}: expanded command overflows viewport (${host.scrollWidth}px)`);
          const status = get(".run-activity-indicator .working-indicator-label");
          assert(status.scrollWidth > status.clientWidth, "runtime status is not constrained");
          assert(getComputedStyle(status).textOverflow === "ellipsis", "runtime status lacks ellipsis");
          if (mode === "group") {
            click(".tool-activity-header");
            assert(get(".tool-activity-header").getAttribute("aria-expanded") === "false",
              "activity details must collapse after inspection");
            const label = get(".tool-activity-label");
            assert(label.getBoundingClientRect().right <= column.right + 0.5, "activity label exceeds prose width");
            assert(getComputedStyle(label).textOverflow === "ellipsis", "activity label lacks ellipsis");
          }
          snapshots.push({ width, mode, toolStatus, summaryWidth: summary.clientWidth });
        }
      }
    }
    return { ok: true, snapshots };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
};


/** A finished tool-heavy response stays mounted when the next prompt takes the tail. */
globalThis.sendHandoffProbe = async () => {
  const initialSettings = useAppStore.getState().settings;
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host);
  const sessionId = "send-handoff";
  let messages = [message("first", "user", "Inspect the workspace")];
  for (let index = 0; index < 64; index++) {
    messages.push(message(`tool-${index}`, "tool", "done", {
      toolName: "Bash", toolCallId: `call-${index}`, toolStatus: "success",
    }), message(`answer-${index}`, "assistant", "Step completed."));
  }
  const paint = (running: boolean) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}><ChatTranscript sessionId={sessionId}
      messages={messages} isRunning={running} /></I18nextProvider>,
  ));
  try {
    useAppStore.setState({ settings: fixtureSettings });
    paint(false);
    const answer = host.querySelector('[data-message-id="answer-63"]');
    assert(answer, "completed answer missing from tail");
    messages = [...messages, message("second", "user", "Continue")];
    paint(true);
    assert(host.querySelector('[data-message-id="second"]'), "new prompt missing");
    assert(host.querySelector('[data-message-id="answer-63"]') === answer,
      "sending remounted the completed answer");
    return { ok: true };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    useAppStore.setState({ settings: initialSettings });
  }
};
