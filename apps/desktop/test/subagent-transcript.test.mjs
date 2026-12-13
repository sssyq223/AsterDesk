import {
  readStoreModule,
  readStoreSource,
  readTranscriptSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const transcriptSource = (await readTranscriptSource()).replaceAll("\r\n", "\n");
const detailSource = await readFile(new URL("../src/features/chat/transcript/SubagentDetail.tsx", import.meta.url), "utf8");
const runtimeSource = await readFile(
  new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
  "utf8",
);
const toolPresentationSource = await readFile(
  new URL("../src/lib/tool-presentation.ts", import.meta.url),
  "utf8",
);
const followScrollSource = await readFile(
  new URL("../src/hooks/use-follow-scroll.ts", import.meta.url),
  "utf8",
);
const storeSource = await readStoreSource();
const eventsSource = await readStoreModule("slices/events-slice.ts");
const sessionRuntimeSource = await readStoreModule("runtime/session-runtime.ts");
const messagesCss = await readFile(
  new URL("../src/styles/messages.css", import.meta.url),
  "utf8",
) + await readFile(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8");
const topologySource = await readFile(
  new URL("../../../packages/chat-ui/src/subagent-topology.ts", import.meta.url),
  "utf8",
);
const topologyViewSource = await readFile(new URL("../../../packages/chat-ui/src/subagent-topology-view.tsx", import.meta.url), "utf8");
const { collectDelegationStatuses, subagentOutcome, delegationRoster, summarizeSubagentActivity, isDelegationActivityItem } = await import("../../../packages/chat-ui/dist/subagent-topology.js");
const toolDisplaySource = await readFile(
  new URL("../../../packages/chat-ui/src/tool-display.ts", import.meta.url),
  "utf8",
);
const englishCatalogSource = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const chineseCatalogSource = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);
const turkishCatalogSource = await readFile(
  new URL("../../../packages/i18n/src/locales/tr/index.ts", import.meta.url),
  "utf8",
);

test("a delegation card reads its outcome from the lifecycle rows", () => {
  // `Task` returns as soon as the delegate starts, so its own payload says
  // `running` forever. Treating that as "no status" made every card claim
  // `completed` the moment the fan-out began.
  const task = { kind: "tool", message: { id: "start", toolName: "Task", toolStatus: "success", toolResult: { details: { delegationId: "d", status: "running" } } } };
  const lifecycle = (toolName, details) => ({ kind: "tool", message: { id: toolName, toolName, toolResult: { details } } });
  assert.equal(subagentOutcome(task.message), "running");
  for (const toolName of ["TaskWait", "TaskList"]) {
    const statuses = collectDelegationStatuses([task, lifecycle(toolName, { delegations: [{ delegationId: "d", status: "completed" }] })]);
    assert.equal(subagentOutcome(task.message, statuses), "completed");
  }
  assert.equal(subagentOutcome(task.message, collectDelegationStatuses([task, lifecycle("TaskStop", { stopped: [{ delegationId: "d", status: "running" }] })])), "stopped");
  assert.equal(subagentOutcome(task.message, collectDelegationStatuses([task], { turnLive: false })), "aborted");
  assert.match(
    transcriptSource,
    /const delegationStatuses =\s*\n?\s*turnDelegationStatuses \?\?\s*\n?\s*collectDelegationStatuses\(items, \{ turnLive: turnActive \}\)/,
  );
  // Stop ends the turn and takes its delegates with it, so the turn's own
  // liveness settles a leftover `running` row instead of a survivor list.
  assert.match(
    transcriptSource,
    /collectDelegationStatuses\(turnAllActivityItems, \{\s*turnLive: isActive,\s*\}\)/,
  );
  assert.doesNotMatch(transcriptSource, /liveDelegationIds/);
  assert.doesNotMatch(transcriptSource, /runningDelegationIds/);
});

test("a lifecycle row summarizes by agent name, never by delegation id", () => {
  // Superseded the `delegationIds` summary (D268): the ids a lifecycle row is
  // called with are bare UUIDs, so the row reads the roster the runtime
  // returned and names the subagents instead.
  assert.match(toolDisplaySource, /delegate: \["description", "agent"\]/);
  assert.doesNotMatch(toolDisplaySource, /"delegationIds"/);
  assert.doesNotMatch(toolDisplaySource, /"delegationids"/);
  assert.match(toolDisplaySource, /function summaryText\(value: unknown\): string/);
  assert.match(toolDisplaySource, /Array\.isArray\(value\) && value\.every\(/);
  assert.doesNotMatch(toolDisplaySource, /record\[key\] as string/);
  // The roster is read from both payload shapes the lifecycle tools return.
  assert.match(topologySource, /export function delegationRoster\(/);
  for (const [toolName, key] of [["TaskWait", "delegations"], ["TaskStop", "stopped"]]) {
    const roster = delegationRoster({ id: "row", toolName, toolResult: { details: { [key]: [{ delegationId: "d", agent: "reviewer", status: "completed" }] } } });
    assert.equal(roster[0].agentName, "reviewer");
  }
  // A repeated definition is counted rather than listed twice.
  assert.match(topologySource, /count > 1 \? `\$\{displayName\(name\)\} ×\$\{count\}` : displayName\(name\)/);
  // The row's badge rolls the roster up with the shared status vocabulary.
  assert.match(
    transcriptSource,
    /rosterOutcome\s*\n?\s*\? t\(`chat\.subagentStatus\.\$\{rosterOutcome\}`\)/,
  );
  // A lifecycle row is presented as a subagent row, not as "Delegated".
  assert.match(transcriptSource, /LIFECYCLE_RUNNING_KEYS\s*\n?\s*: LIFECYCLE_LABEL_KEYS\)\[lifecycle\]/);
  // It never falls back to its own arguments, so a pending wait shows no ids.
  assert.match(transcriptSource, /const summary = [^;]*lifecycle\s*\? rosterSummary\s*: browserAction/);
  // ...and it is still not a topology node.
  const lifecycleItem = { kind: "tool", message: { id: "wait", toolName: "TaskWait", toolResult: { details: { delegations: [{ delegationId: "d", status: "completed" }] } } } };
  assert.equal(summarizeSubagentActivity([lifecycleItem].filter(isDelegationActivityItem)).total, 0);
});

test("a live delegate row keeps the attribution its stream carried", () => {
  // Without these the row would render as a top-level tool call until the
  // session was reloaded from host-core.
  assert.match(
    storeSource,
    /envelope\.parentToolCallId\n\s+\? \{ parentToolCallId: envelope\.parentToolCallId \}/,
  );
  assert.match(storeSource, /envelope\.agentName \? \{ agentName: envelope\.agentName \}/);
});

test("a terminal tool event repairs a row lost during renderer reload", () => {
  assert.match(sessionRuntimeSource, /const toolStartsByCallId = new Map/);
  assert.match(eventsSource, /const existing = state\.messages\.some\(/);
  assert.match(
    eventsSource,
    /messages: existing\s*\? state\.messages\.map\([\s\S]*?: \[\.\.\.state\.messages, completed\]/,
  );
  assert.match(eventsSource, /toolDurationMs: toolStart\s*\n\s*\? Math\.max/);
  assert.match(eventsSource, /toolName: message\.toolName \?\? completed\.toolName/);
});

test("the shared side-panel detail keeps the live conversation process", () => {
  assert.match(transcriptSource, /delegate\?: SubagentRun/);
  assert.match(detailSource, /className="subagent-detail-hero"/);
  assert.match(detailSource, /<SubagentRunRows/);
  assert.match(detailSource, /scrollable=\{false\}/);
  assert.match(transcriptSource, /className=\{`subagent-run-rows\$\{scrollable \? "" : " is-panel-flow"\}`\}/);
  assert.match(transcriptSource, /onScroll=\{scrollable \? handleScroll : undefined\}/);
  assert.match(transcriptSource, /\{scrollable && showJump \?/);
  assert.doesNotMatch(detailSource, /<ToolDetailBlocks blocks=\{blocks\}/);
});

test("a Task row is expandable and names the delegate it used", () => {
  assert.match(
    transcriptSource,
    /hasToolDetails\(message\) \|\| Boolean\(delegate\)/,
  );
  assert.match(transcriptSource, /TOOL_ACTION_KEYS.*delegate: "chat\.toolDelegated"/s);
  assert.match(transcriptSource, /TOOL_RUNNING_KEYS.*delegate: "chat\.toolDelegating"/s);
  assert.match(transcriptSource, /className="tool-row-agent"/);
  assert.match(transcriptSource, /delegate: Bot,/);
  assert.match(transcriptSource, /const Glyph = ACTION_GLYPHS\[action\] \?\? Wrench;/);
});

test("a Task node shows the effective model after the subagent name", () => {
  assert.match(
    runtimeSource,
    /startedAt,\s*\n\s*modelId: provider\.modelId,/,
  );
  assert.match(
    transcriptSource,
    /const modelLabel = variant === "topology"\s*\? delegateModelLabel\(message, providers, providerModels, t, delegate\) : "";/,
  );
  assert.match(
    transcriptSource,
    /className="subagent-topology-node-model"[\s\S]*?title=\{modelLabel\}/,
  );
  assert.match(
    toolPresentationSource,
    /key !== "agent" &&[\s\S]*?key !== "error" &&[\s\S]*?key !== "modelId" &&[\s\S]*?key !== "thinkingLevel"/,
  );
  assert.match(
    messagesCss,
    /\.subagent-topology-node-model \{[^}]*font-family: inherit/,
  );
});

test("a Task node and detail header show the effective thinking level", () => {
  assert.match(
    runtimeSource,
    /modelId: provider\.modelId,\s*\n\s*\.\.\.\(provider\.id \? \{ providerId: provider\.id \} : \{\}\),\s*\n\s*thinkingLevel,/,
  );
  assert.match(
    runtimeSource,
    /modelId: record\.modelId,\s*\n\s*\.\.\.\(record\.providerId \? \{ providerId: record\.providerId \} : \{\}\),\s*\n\s*thinkingLevel: record\.thinkingLevel,/,
  );
  assert.match(transcriptSource, /function delegateThinkingLevel\(message: UiMessage\)/);
  assert.match(transcriptSource, /value === "off"/);
  assert.match(transcriptSource, /thinkingLevelDisplayName\(thinking, t\)/);
  assert.doesNotMatch(transcriptSource, /thinkingLevel\./);
  assert.match(
    transcriptSource,
    /const modelLabel = delegateModelLabel\(message, providers, providerModels, t, delegate\);/,
  );
  assert.match(
    transcriptSource,
    /className="subagent-topology-node-model"[\s\S]*?title=\{modelLabel\}[\s\S]*?aria-label=\{modelLabel\}/,
  );
  assert.match(
    transcriptSource,
    /className="subagent-detail-model"[\s\S]*?title=\{modelLabel\}[\s\S]*?aria-label=\{modelLabel\}/,
  );
});

test("the report is printed once: in the body, or as the nested answer", () => {
  assert.match(
    transcriptSource,
    /const nestedReport = delegate\?\.items\.some\(\(item\) => item\.kind === "answer"\)/,
  );
  assert.match(
    transcriptSource,
    /\.\.\.\(nestedReport \? \{ hideDelegateReport: true \} : \{\}\)/,
  );
});

test("memoized activity rows compare delegate runs by their rows", () => {
  // Runs are rebuilt on every message change, so an identity check would
  // freeze a streaming delegate's rows.
  assert.match(
    transcriptSource,
    /function activityItemsEqual\([\s\S]*?subagentRunsEqual\(previous\.delegate, next\.delegate\)/,
  );
  assert.equal(transcriptSource.match(/activityItemsEqual\(/g)?.length, 3);
});

test("the nested run is visibly one level inside the call", () => {
  // D297: the run is a soft tile; the collapse rail draws nothing at rest and
  // only shows its bar as a hover/focus affordance.
  assert.match(messagesCss, /\.subagent-run \{[^}]*background: var\(--ds-tile\)/);
  assert.match(
    messagesCss,
    /\.disclosure-collapse-rail \{[^}]*inset-inline-start: -20px;[^}]*width: 16px/,
  );
  assert.doesNotMatch(messagesCss, /\.subagent-run > \.disclosure-collapse-rail::before/);
  assert.match(messagesCss, /\.subagent-run \{[^}]*margin: 2px 0 8px 24px/);
  assert.match(messagesCss, /\.subagent-run-count \{[^}]*margin-inline-start: auto/);
  assert.match(messagesCss, /\.tool-row-agent \{/);
});

test("every Task row renders as one accessible delegation topology", () => {
  // One delegation gets the same card as a fan-out: the compact row hid the
  // outcome, runtime and step count the card states outright.
  assert.match(
    transcriptSource,
    /const hasSubagentTopology = delegateItems\.length > 0/,
  );
  assert.match(
    transcriptSource,
    /<SubagentTopology\s+key="subagent-topology"\s+items=\{delegateItems\}\s+delegationStatuses=\{delegationStatuses\}\s+delegationTimings=\{delegationTimings\}\s+onUserInteraction=\{claimDisclosure\}\s*\/>/,
  );
  assert.match(detailSource, /<SubagentTopologyView/);
  assert.match(topologyViewSource, /className="subagent-topology" aria-labelledby=/);
  assert.match(topologyViewSource, /className="subagent-topology-agents"/);
  assert.match(topologyViewSource, /role="list"/);
  assert.match(transcriptSource, /variant="topology"/);
  assert.match(transcriptSource, /className="subagent-topology-node-header"/);
  assert.match(transcriptSource, /aria-expanded=\{panelOpen\}/);
  assert.match(transcriptSource, /aria-controls=\{hasDetails \? "subagent-panel" : undefined\}/);
  const topologyNode = transcriptSource.slice(
    transcriptSource.indexOf('className="subagent-topology-node-header"'),
    transcriptSource.indexOf(
      "</button>",
      transcriptSource.indexOf('className="subagent-topology-node-header"'),
    ),
  );
  assert.doesNotMatch(topologyNode, /tool-row-caret/);
  assert.match(
    topologyNode,
    /onClick=\{\(\) => \{\s*if \(!hasDetails\) return;\s*onUserInteraction\?\.\(\);\s*toggleSubagentPanel\(panelSelectionId, paneSessionId \?\? undefined\);\s*\}\}/,
  );
  assert.match(
    transcriptSource,
    /const toggleSubagentPanel = useAppStore\(\(s\) => s\.toggleSubagentPanel\)/,
  );
  assert.match(storeSource, /toggleSubagentPanel:\s*\(delegationId, sourceSessionId\) => \{/);
  assert.match(
    storeSource,
    /state\.subagentPanel\?\.sessionId === sessionId[\s\S]*?state\.subagentPanel\.delegationId === id[\s\S]*?set\(\{ subagentPanel: null \}\)/,
  );
  assert.match(transcriptSource, /const inlineOpen = variant !== "topology" && open;/);
});

test("the aggregate label counts, so a lone delegation is not called plural", () => {
  assert.match(
    transcriptSource,
    /: "chat\.subagentsFinished",\n(?:\s*\/\/[^\n]*\n)*\s*\{ count: subagentSummary\.total \},/,
  );
  for (const [locale, source] of [
    ["en", englishCatalogSource],
    ["zh-CN", chineseCatalogSource],
    ["tr", turkishCatalogSource],
  ]) {
    for (const key of [
      "subagentsWorking",
      "subagentsFinished",
      "subagentsFinishedWithIssues",
      "subagentsFinishedWithWarnings",
    ]) {
      assert.match(source, new RegExp(`\\n\\s*${key}_one: "`), `${locale} ${key}_one`);
      assert.match(
        source,
        new RegExp(`\\n\\s*${key}_other: "`),
        `${locale} ${key}_other`,
      );
      // A bare key would win over the plural forms and bring the plural copy
      // back for a single delegation.
      assert.doesNotMatch(source, new RegExp(`\\n\\s*${key}: "`), `${locale} ${key}`);
    }
  }
  assert.match(englishCatalogSource, /subagentsWorking_one: "Subagent working"/);
  assert.match(englishCatalogSource, /subagentsWorking_other: "Subagents working"/);
});

test("the topology uses semantic low-noise surfaces and responsive connectors", () => {
  assert.match(messagesCss, /\.tool-activity-group\.has-subagents \{/);
  assert.match(messagesCss, /\.subagent-topology \{[^}]*display: grid/);
  // D297: nodes are raised tiles on the group's tile, connectors are tinted
  // bars, and the dotted canvas is gone. A node owns its 1px outline as a card
  // contour, so the old "no border" rule now guards the group surface instead.
  assert.match(messagesCss, /\.subagent-topology-node \{[^}]*background: var\(--ds-raised\)/);
  assert.match(
    messagesCss,
    /\.subagent-topology-agents > \.subagent-topology-node \{[^}]*\bborder: 1px solid var\(--ds-border-subtle\);/,
  );
  assert.doesNotMatch(messagesCss, /\.tool-activity-group\.has-subagents \{[^}]*border:/);
  assert.doesNotMatch(messagesCss, /\.subagent-topology \{[^}]*background-image/);
  // D297: a connector is a hairline of the border ink, not a deep tile bar:
  // the fork has to read as an outline like the card edges it joins.
  assert.match(messagesCss, /\.subagent-topology-connector \{[^}]*background: var\(--ds-border-default\)/);
  assert.match(messagesCss, /\.subagent-topology-node::before \{[^}]*height: 2px/);
  assert.match(messagesCss, /\.subagent-topology-node\.outcome-completed/);
  assert.match(messagesCss, /\.subagent-topology-node\.outcome-failed/);
  assert.match(messagesCss, /\.subagent-topology-node\.outcome-timed-out/);
  assert.match(
    messagesCss,
    /@container subagent-activity \(max-width: 520px\)[\s\S]*?\.subagent-topology/,
  );
  assert.match(messagesCss, /\.subagent-topology-node-header:focus-visible/);
});

test("a delegate's rows scroll in place instead of growing the page (D271)", () => {
  // The rows live in their own scroll container, not on `.subagent-run`: the
  // collapse rail is absolutely positioned outside that element's padding box,
  // so an overflow there would clip the rail away.
  assert.match(transcriptSource, /subagent-run-rows/);
  // The scroll area is named by the run heading beside it rather than by a
  // duplicated label string.
  assert.match(
    transcriptSource,
    /className=\{`subagent-run-rows\$\{scrollable \? "" : " is-panel-flow"\}`\}[\s\S]*?role="group"[\s\S]*?tabIndex=\{scrollable \? 0 : undefined\}[\s\S]*?aria-labelledby=\{headingId\}/,
  );
  assert.match(
    transcriptSource,
    /className=\{dock \? "sr-only" : "subagent-run-heading"\}[\s\S]*?id=\{headingId\}/,
  );
  assert.match(
    messagesCss,
    /\.subagent-run-rows \{[^}]*max-height: min\(420px, 48dvh\)/,
  );
  assert.match(messagesCss, /\.subagent-run-rows \{[^}]*overflow-y: auto/);
  assert.match(
    messagesCss,
    /\.subagent-run-rows \{[^}]*overscroll-behavior-y: contain/,
  );
  assert.match(
    messagesCss,
    /\.subagent-run-rows \{[^}]*overflow-anchor: none/,
  );
  // A keyboard user can reach the scroll area the pointer already can.
  assert.match(messagesCss, /\.subagent-run-rows:focus-visible \{/);
  // `.subagent-run` itself must stay unclipped so the rail survives.
  assert.doesNotMatch(messagesCss, /\.subagent-run \{[^}]*overflow/);
  // Every field table is bounded too, so a long roster scrolls as well.
  assert.match(messagesCss, /\.tool-fields \{[^}]*max-height: 260px/);
  assert.match(messagesCss, /\.tool-fields \{[^}]*overflow: auto/);
});

test("an expanded delegate run follows the latest output while pinned (D302)", () => {
  // Nested follow is a dedicated hook so the main transcript's history,
  // veil, and pane-visibility machinery stay out of the run scroller.
  assert.match(transcriptSource, /function SubagentRunFollow\(/);
  assert.match(transcriptSource, /const \{[^}]*scrollRef,[^}]*\} = useFollowScroll\(\)/);
  assert.match(
    transcriptSource,
    /<SubagentRunFollow[\s\S]*?headingId=\{headingId\}[\s\S]*?run=\{run\}/,
  );
  assert.match(
    transcriptSource,
    /className=\{`subagent-run-rows\$\{scrollable \? "" : " is-panel-flow"\}`\}[\s\S]*?onScroll=\{scrollable \? handleScroll : undefined\}/,
  );
  assert.match(transcriptSource, /className="subagent-run-follow"/);
  assert.match(
    transcriptSource,
    /className="jump-latest-btn"[\s\S]*?onClick=\{jumpToLatest\}/,
  );

  assert.match(followScrollSource, /export function useFollowScroll\(/);
  assert.match(followScrollSource, /reduceTranscriptScroll\(/);
  assert.match(followScrollSource, /isRecentScrollGesture\(/);
  assert.match(
    followScrollSource,
    /const followScrollNow = useCallback\(\(\) => \{[\s\S]{0,400}?if \(!pinnedRef\.current\) return;\s*cancelFollowScroll\(\);\s*scrollToBottom\(\);/,
  );
  assert.match(followScrollSource, /new ResizeObserver\(followScrollNow\)/);
  assert.doesNotMatch(
    followScrollSource,
    /new ResizeObserver\(scheduleFollowScroll\)/,
  );

  // The jump control overlays the bounded scroller; overflow stays off
  // `.subagent-run` so the collapse rail is not clipped.
  assert.match(messagesCss, /\.subagent-run-follow \{[^}]*position: relative/);
  assert.match(
    messagesCss,
    /\.subagent-run-follow > \.jump-latest-btn \{[^}]*bottom: 8px/,
  );
  assert.doesNotMatch(messagesCss, /\.subagent-run \{[^}]*overflow/);
});

test("the delegation card keeps inset from its tile and stays live off the tail (D319)", () => {
  // Parent Read/Grep/thinking after a Task fan-out is a later activity part, so
  // the card is not the turn's live tail while its delegates are still running.
  assert.match(transcriptSource, /const topologyLive = hasSubagentTopology && subagentSummary\.running > 0/);
  assert.match(transcriptSource, /const live =\s*topologyLive \|\|\s*toolIsLive \|\|\s*hostedSearchIsLive \|\|\s*thinkingIsLive \|\|\s*\(!responseStarted && isActive && !thinkingHasAnswerText &&\s*!items\.some\(\(item\) => item\.kind === "tool"\)\)/);
  assert.match(transcriptSource, /delegationTimingBounds\(delegateItems, delegationTimings\)/);
  assert.match(
    messagesCss,
    /\.subagent-topology \{[^}]*padding: 8px 16px 16px/,
  );
  assert.match(
    messagesCss,
    /\.tool-activity-group\.has-subagents \.tool-activity-header \{[^}]*padding: 10px 16px/,
  );
  assert.match(
    messagesCss,
    /\.tool-activity-group\.has-subagents \.tool-activity-body > \.tool-row \{[^}]*margin-left: 16px/,
  );
});
