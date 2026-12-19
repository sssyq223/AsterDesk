import { readAppSource, readStoreSource, readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panelSource = await readFile(
  new URL("../src/components/workpanel/SubagentPanel.tsx", import.meta.url),
  "utf8",
);
const workPanelSource = await readFile(
  new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url),
  "utf8",
);
const appSource = await readAppSource();
const transcriptSource = await readTranscriptSource();
const teamTraceSource = await readFile(new URL("../src/components/workpanel/TeamMemberTracePanel.tsx", import.meta.url), "utf8");
const teamWorkspaceSource = await readFile(new URL("../src/components/TeamWorkspace.tsx", import.meta.url), "utf8");
const memberTranscriptSource = await readFile(new URL("../src/components/use-member-transcript.ts", import.meta.url), "utf8");
const detailSource = await readFile(new URL("../src/features/chat/transcript/SubagentDetail.tsx", import.meta.url), "utf8");
const failureCardSource = transcriptSource.slice(
  transcriptSource.indexOf("function SubagentFailureCard("),
  transcriptSource.indexOf("export function SubagentDetail"),
);
const storeSource = await readStoreSource();
const workPanelCss = await readFile(
  new URL("../src/styles/work-panel.css", import.meta.url),
  "utf8",
);
const messagesCss = await readFile(
  new URL("../../../packages/chat-ui/src/messages.css", import.meta.url),
  "utf8",
);


test("a topology node toggles a session-scoped side-panel selection", () => {
  assert.match(transcriptSource, /const toggleSubagentPanel = useAppStore\(\(s\) => s\.toggleSubagentPanel\)/);
  assert.match(transcriptSource, /const panelSelectionId =/);
  assert.match(transcriptSource, /toggleSubagentPanel\(panelSelectionId, paneSessionId \?\? undefined\)/);
  assert.match(transcriptSource, /aria-controls=\{hasDetails \? "subagent-panel" : undefined\}/);
  assert.match(transcriptSource, /variant !== "topology" && open/);
  assert.match(transcriptSource, /variant !== "topology" && open && hasDetails/);
  assert.match(storeSource, /subagentPanel: SubagentPanelSelection \| null/);
  assert.match(storeSource, /toggleSubagentPanel:\s*\(delegationId, sourceSessionId\) => \{/);
  assert.match(storeSource, /openTeamMemberTrace:\s*\(selection: TeamMemberTraceSelection\) => \{/);
  assert.match(storeSource, /activeSessionId !== teamSessionId/);
  assert.match(storeSource, /teamMemberTrace: \{ \.\.\.selection, teamSessionId, memberSessionId \}/);
  assert.match(
    storeSource,
    /state\.subagentPanel\?\.sessionId === sessionId[\s\S]*?state\.subagentPanel\.delegationId === id[\s\S]*?set\(\{ subagentPanel: null \}\)/,
  );
  assert.match(storeSource, /set\(\{ subagentPanel: \{ sessionId, delegationId: id \} \}\)/);
  assert.match(storeSource, /closeSubagentPanel: \(\) => set\(\{ subagentPanel: null \}\)/);
  assert.match(storeSource, /if \(state\.subagentPanel\) \{/);
  assert.match(storeSource, /state\.closeSubagentPanel\(\)/);
  assert.match(storeSource, /if \(get\(\)\.workPanelOpen\) get\(\)\.collapseWorkPanel\(\)/);
});

test("the side panel renders the live conversation process", () => {
  assert.match(panelSource, /<SubagentDetail/);
  assert.match(panelSource, /data-testid="subagent-panel"/);
  assert.match(panelSource, /selected\.item\.delegate/);
  assert.doesNotMatch(panelSource, /role="tablist"|aria-selected|subagent-panel-tabs/);
  assert.match(detailSource, /className="subagent-detail-hero"/);
  assert.match(detailSource, /<SubagentRunRows/);
  assert.match(detailSource, /scrollable=\{false\}/);
  assert.match(detailSource, /variant="dock"/);
});

test("the side panel re-finds live rows instead of storing a stale render snapshot", () => {
  assert.match(panelSource, /selection\.delegationId/);
  assert.match(panelSource, /useTranscriptView\(selection\.sessionId\)/);
  assert.match(panelSource, /collectDelegationStatuses\(selected\.turnActivityItems/);
  assert.match(panelSource, /collectDelegationTimings\(selected\.turnActivityItems\)/);
  assert.match(panelSource, /<SubagentDetail/);
  assert.match(panelSource, /data-testid="subagent-panel"/);
  assert.match(panelSource, /selected\.item\.message/);
  assert.match(panelSource, /id="subagent-panel-title"[^>]*>\s*\{selected\s*\?/);
});

test("the work-panel dock hosts subagent details without creating a resource tab", () => {
  assert.match(workPanelSource, /subagentPanel\?: SubagentPanelSelection \| null/);
  assert.match(workPanelSource, /<SubagentPanel selection=\{subagentPanel\} \/>/);
  assert.match(workPanelSource, /<TeamWorkspace key=\{activeSessionId\} sessionId=\{activeSessionId\} selection=\{teamMemberTrace\}/);
  assert.match(teamWorkspaceSource, /<TeamMemberTracePanel selection=\{member\}/);
  assert.match(teamTraceSource, /<SubagentPanel selection=\{child\} memberMessages=\{messages\}/);
  assert.match(memberTranscriptSource, /conversationLimit: 50/);
  assert.match(workPanelSource, /teamMemberTrace\?: TeamMemberTraceSelection \| null/);
  assert.match(workPanelSource, /!detailPanel && activeTab\?\.kind === "review"/);
  assert.doesNotMatch(workPanelSource, /onCloseSubagentPanel|work-panel-subagent-back/);
  assert.match(appSource, /const subagentPanelOpen = Boolean\(/);
  assert.match(appSource, /page === "chat"/);
  assert.match(appSource, /page !== "chat" \|\| \(subagentPanel\.sessionId !== activeSessionId/);
  assert.match(appSource, /workPanelOpen \|\| subagentPanelOpen/);
  assert.match(appSource, /subagentPanel=\{subagentPanelOpen \? subagentPanel : null\}/);
  assert.match(appSource, /teamMemberTrace=\{teamMemberTraceOpen \? teamMemberTrace : null\}/);
  assert.doesNotMatch(workPanelSource, /setContextOpen/);
});

test("team member trace reads the selected member session without switching the active chat", () => {
  assert.match(teamTraceSource, /useMemberTranscript\(selection\.memberSessionId\)/);
  assert.match(memberTranscriptSource, /api\.getSession\(sessionId/);
  assert.match(teamTraceSource, /<ChatTranscript/);
  assert.match(teamTraceSource, /data-testid="team-member-trace-panel"/);
  assert.match(workPanelSource, /s\.teamMemberTrace && s\.teamMemberTrace\.teamSessionId === s\.activeSessionId/);
  assert.match(workPanelSource, /panelMaxWidth: detailPanel \? SUBAGENT_PANEL_MAX_WIDTH/);
});

test("the task dock keeps one body scroll owner while the process streams", () => {
  assert.match(workPanelCss, /\.subagent-panel \{[^}]*flex: 1/);
  assert.match(workPanelCss, /\.subagent-panel-scroll \{[^}]*overflow-y: auto/);
  assert.match(messagesCss, /\.subagent-run-rows\.is-panel-flow \{[\s\S]*?overflow: visible/);
  assert.match(panelSource, /useFollowScroll\(\)/);
  assert.match(panelSource, /ref=\{scrollRef\}/);
  assert.match(panelSource, /onScroll=\{handleScroll\}/);
  assert.match(panelSource, /onClick=\{jumpToLatest\}/);
  assert.match(panelSource, /role="log"/);
  assert.match(panelSource, /aria-live="polite"/);
  assert.match(panelSource, /tabIndex=\{0\}/);
  assert.match(panelSource, /\[jumpToLatest, selection\.delegationId, searchTarget\]/);
});

test("the subagent dock shares transcript rendering instead of a separate timeline", () => {
  assert.match(detailSource, /className="subagent-detail-hero"/);
  assert.match(detailSource, /<SubagentRunRows/);
  assert.match(transcriptSource, /<SubagentTranscript run=\{run\} isActive=\{isActive\}/);
  assert.doesNotMatch(workPanelCss, /subagent-run-rows.*::before|subagent-detail-task-card/);
  assert.match(workPanelCss, /\.subagent-transcript\.thread-content/);
});

test("a settled delegate that failed explains itself at the foot of the dock", () => {
  // The status says *that* a delegate failed; only the lifecycle rows can say
  // why (ADR 0089), and the dock is the surface that renders the outcome.
  assert.match(panelSource, /collectDelegationFailures\(selected\.turnActivityItems\)/);
  assert.match(panelSource, /delegationFailures=\{delegationFailures\}/);
  assert.match(
    detailSource,
    /delegationFailures\?: ReadonlyMap<string, DelegationFailure>/,
  );
  assert.match(detailSource, /delegationFailures\?\.get\(delegationId\)/);
  // Tied to a non-success terminal outcome, not to the error field alone, so a
  // completed or still-running delegate never shows an error card.
  assert.match(
    detailSource,
    /failure && outcome !== "completed" && outcome !== "running"/,
  );
  assert.match(failureCardSource, /function SubagentFailureCard\(/);
  assert.match(failureCardSource, /data-testid="subagent-failure"/);
  assert.match(failureCardSource, /className="message-error subagent-failure"/);
  assert.match(failureCardSource, /t\(`chat\.subagentStatus\.\$\{outcome\}`\)/);
  assert.match(failureCardSource, /t\(localizedKey\)/);
  assert.match(failureCardSource, /<CopyButton /);
  // Error details are opt-in: the card must render collapsed on first mount.
  assert.match(
    failureCardSource,
    /const \[open, setOpen\] = useState\(false\);[\s\S]*?hidden=\{!open\}/,
  );
  // The disclosure control must precede the region it collapses, otherwise
  // hiding the details would take away the control that brings them back.
  assert.match(
    failureCardSource,
    /className="message-error-toggle"[\s\S]*?className=\{`message-error-details/,
  );
  assert.match(
    workPanelCss,
    /\.subagent-detail > \.subagent-failure\s*\{[\s\S]*?margin:\s*0 16px;/,
  );
});

test("read-only team traces retain completed-turn and nested-task presentation", async () => {
  const assistantSource = await readFile(new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url), "utf8");
  assert.match(assistantSource, /const complete =\s*!isActive && !hasError && Boolean\(content\)/);
  assert.match(assistantSource, /const canActOnAnswer = complete && !inMemberTrace/);
  assert.match(assistantSource, /complete: canActOnAnswer/);
  assert.match(assistantSource, /canActOnAnswer && [(]/);
  assert.match(teamTraceSource, /<MemberTraceContext\.Provider value=\{true\}>/);
});
