import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { build } from "vite";
import { projectTurnProcess } from "../../../lib/turn-process.ts";
import { applyTaskProgressUpdate, latestTaskProgress } from "@asterdesk/shared";
import { currentProgressStep, progressStageKey, progressState, terminalProgressHistory, taskProgressSnapshots, withoutProgressTools } from "./model.ts";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("../../../../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));
const progressPlugin = { id: "pi.task-progress", enabled: true, bundled: true, source: "builtin", scope: { mode: "global", projects: [] } };
const initial = () => applyTaskProgressUpdate(null, {
  title: "Repair ownership", steps: [
    { id: "inspect", label: "Inspect ownership", status: "in_progress" },
    { id: "fix", label: "Fix and verify", status: "pending" },
  ],
}, { taskId: "task-a", updatedAt: "2026-11-29T10:00:00Z" });
const receipt = (snapshot, extra = {}) => ({
  id: snapshot.updatedAt, role: "tool", toolName: "UpdateProgress", toolStatus: "success",
  createdAt: snapshot.updatedAt, content: JSON.stringify(snapshot),
  toolResult: { content: [{ type: "text", text: JSON.stringify(snapshot) }] }, ...extra,
});

test("creation, stage updates, interruption and continuation use persisted receipts", () => {
  const first = initial();
  const updated = applyTaskProgressUpdate(first, { steps: [
    { ...first.steps[0], status: "completed" }, { ...first.steps[1], status: "in_progress" },
  ] }, { taskId: "unused", updatedAt: "2026-11-29T10:01:00Z" });
  const messages = [receipt(first), { id: "continue", role: "user", content: "Continue", createdAt: first.updatedAt }, receipt(updated)];
  assert.equal(latestTaskProgress(messages).taskId, first.taskId);
  assert.equal(currentProgressStep(latestTaskProgress(messages)).id, "fix");
  assert.equal(progressState(updated, false), "interrupted");
  assert.equal(progressState(updated, false, { status: "completed", errorCode: "TURN_ABORTED" }), "stopped");
  assert.equal(progressState(updated, false, { status: "failed" }), "error");
  assert.equal(progressState(updated, true, { status: "failed" }), "active");
  assert.equal(progressState(updated, false, undefined, true), "readOnly");
  assert.equal(progressState(updated, false, undefined, false, [{ role: "assistant", status: "aborted" }]), "stopped");
  assert.equal(progressState(updated, false, undefined, false, [{ role: "assistant", status: "error" }]), "error");
  assert.equal(latestTaskProgress([...messages, receipt(first, { toolStatus: "error" })]).updatedAt, updated.updatedAt);
  assert.equal(progressStageKey(first), progressStageKey({ ...first, updatedAt: updated.updatedAt, reason: "Context" }));
  assert.notEqual(progressStageKey(first), progressStageKey(updated));
});

test("terminal history shows only the current task and folds repeated updates", () => {
  const first = initial();
  const completed = { ...first, status: "completed", steps: first.steps.map(step => ({ ...step, status: "completed" })) };
  const cancelled = { ...first, taskId: "task-b", status: "cancelled", reason: "User changed scope" };
  const firstTaskRecords = [receipt(first), receipt(completed, { id: "done" }), receipt(completed, { id: "latest" })];
  const records = [...firstTaskRecords, receipt(cancelled, { id: "cancelled" })];
  assert.deepEqual(terminalProgressHistory(firstTaskRecords, "task-a").map(item => item.messageId), ["latest"]);
  assert.deepEqual(terminalProgressHistory(records, "task-b").map(item => item.messageId), ["cancelled"]);
  assert.deepEqual(terminalProgressHistory([receipt(first)], "task-a"), []);
  assert.equal(progressState(completed, false), "completed");
  assert.equal(progressState(cancelled, true), "cancelled");
  const denied = receipt(first, { toolStatus: "denied" });
  const failed = receipt(first, { toolStatus: "error" });
  const malformed = receipt(first, { toolResult: { content: [{ type: "text", text: "invalid" }] } });
  const normal = { role: "tool", id: "read", toolName: "Read", toolStatus: "success" };
  const parts = [{ kind: "activity", items: [...records, denied, failed, malformed, normal].map(message => ({ kind: "tool", message })) }];
  assert.deepEqual(withoutProgressTools(parts)[0].items.map(item => item.message), [denied, failed, malformed, normal]);
  assert.deepEqual(withoutProgressTools([{ kind: "activity", items: [{ kind: "tool", message: receipt(first) }] }]), []);
});

test("a replacement receipt hides the cancelled task while the new task is current", () => {
  const previous = initial();
  const cancelled = { ...previous, status: "cancelled", reason: "User switched to independent work",
    updatedAt: "2026-11-29T10:01:00Z" };
  const next = applyTaskProgressUpdate(previous, {
    newTask: true, reason: cancelled.reason, title: "Independent request", steps: previous.steps,
  }, { taskId: "task-b", updatedAt: cancelled.updatedAt });
  const replacement = receipt(next, { id: "replacement", toolResult: { content: [
    { type: "text", text: JSON.stringify(cancelled) },
    { type: "text", text: JSON.stringify(next) },
  ], details: {} } });
  const parts = [{ kind: "activity", items: [{ kind: "tool", message: replacement }] }];

  assert.deepEqual(taskProgressSnapshots(parts), [cancelled, next]);
  assert.deepEqual(terminalProgressHistory([replacement], next.taskId), []);
  assert.equal(latestTaskProgress([replacement]).taskId, next.taskId);
});

test("progress summaries use latest task snapshots and preserve inspectable failures", () => {
  const first = initial();
  const completed = { ...first, status: "completed", steps: first.steps.map(step => ({ ...step, status: "completed" })) };
  const start = receipt(first, { id: "start" });
  const done = receipt(completed, { id: "done" });
  const anotherTask = receipt({ ...completed, taskId: "task-b" }, { id: "other" });
  const failed = receipt(first, { id: "failed", toolStatus: "error", isError: true });
  const denied = receipt(first, { id: "denied", toolStatus: "denied" });
  const malformed = receipt(first, { id: "malformed", toolResult: { content: [{ type: "text", text: "invalid" }] } });
  const pending = receipt(first, { id: "pending", toolStatus: "running", toolResult: undefined });
  const child = receipt(completed, { id: "child", parentToolCallId: "subagent" });
  const normal = { id: "read", role: "tool", toolName: "Read", toolStatus: "success" };
  const parts = [{ kind: "activity", items: [start, start, done, anotherTask, failed, denied, malformed, pending, child, normal]
    .map(message => ({ kind: "tool", message })) }];
  assert.deepEqual(taskProgressSnapshots(parts), [completed, { ...completed, taskId: "task-b" }]);
  assert.deepEqual(taskProgressSnapshots([]), []);
  assert.deepEqual(taskProgressSnapshots([{ kind: "message", message: done }]), []);
  const updates = messages => [{ kind: "activity", items: messages.map(message => ({ kind: "tool", message })) }];
  assert.deepEqual(taskProgressSnapshots(updates([start, receipt(first, { id: "repeat" })])), [first]);
  const advanced = { ...first, steps: [{ ...first.steps[0], status: "completed" }, { ...first.steps[1], status: "in_progress" }] };
  assert.deepEqual(taskProgressSnapshots(updates([start, receipt(advanced), failed, denied, malformed, pending, child])), [advanced]);
  assert.deepEqual(terminalProgressHistory(parts[0].items.map(item => item.message), "task-b").map(item => item.messageId), ["other"]);
  assert.deepEqual(withoutProgressTools(parts)[0].items.map(item => item.message.id), ["failed", "denied", "malformed", "child", "read"]);
});

test("real composer feature: hover, focus, lifecycle, history and mobile layout", {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(resolve(process.env.PI_SCRATCH_DIR ?? tmpdir()), "task-progress-ui-"));
  const entry = join(directory, "entry.jsx");
  const store = join(directory, "store.js");
  const api = join(directory, "api.js");
  writeFileSync(store, `import { create } from ${modulePath(require.resolve("zustand"))};
import { createWriteProgress } from ${modulePath(join(desktop, "src/stores/runtime/write-progress.ts"))};
const progress = createWriteProgress();
export const useAppStore = create(() => ({getWriteProgress:()=>progress,messages:[],activeSessionId:'a',sessions:[{id:'a'},{id:'b'}],
  runningSessions:{},latestTurnResults:{},pendingPermissions:{},pendingAsks:{},pendingPlans:{},pluginViews:[],workspace:{path:'D:/fixture'},
  plugins:[${JSON.stringify(progressPlugin)}],pendingForkSessionIds:{},settings:{thinkingDisplayMode:'compact'},renderTurns:false,
  openWorkPanelTabForSession(){},openFileInWorkPanel(){},showToast(){}}));`);
  writeFileSync(api, "export const invoke = () => Promise.reject(Error('Live IPC forbidden in component test')); export const api = new Proxy({}, {get(){return () => Promise.reject(Error('Live API forbidden in component test'));}});");
  writeFileSync(entry, `
import React, { act } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import i18n from ${modulePath(require.resolve("i18next"))};
import { I18nextProvider } from ${modulePath(require.resolve("react-i18next"))};
import { en, zhCN } from ${modulePath(join(desktop, "../../packages/i18n/src/index.ts"))};
import { ComposerProgressRow } from ${modulePath(join(desktop, "src/features/chat/task-progress/ComposerProgressRow.tsx"))};
import { TaskProgressHistory } from ${modulePath(join(desktop, "src/features/chat/task-progress/TaskProgressHistory.tsx"))};
import { buildTranscriptEntries } from ${modulePath(join(desktop, "src/lib/assistant-turns.ts"))};
import { AssistantTurn } from ${modulePath(join(desktop, "src/features/chat/transcript/AssistantTurn.tsx"))};
import { latestTaskProgress } from ${modulePath(join(desktop, "../../packages/shared/src/task-progress.ts"))};
import { ComposerChangesSummary } from ${modulePath(join(desktop, "src/features/chat/composer/ComposerChangesSummary.tsx"))};
import { useAppStore } from ${modulePath(store)};
import ${modulePath(resolve(desktop, "../../packages/chat-ui/src/queued-prompts.css"))};
import ${modulePath(join(desktop, "src/styles/tokens.css"))};
import ${modulePath(join(desktop, "src/styles/composer.css"))};
` + String.raw`
const checks = [];
const check = (condition, name) => { if (!condition) throw Error(name); checks.push(name); };
const q = selector => document.querySelector(selector);
const initial = {kind:'task_progress',version:1,taskId:'task-a',title:'Repair ownership',status:'active',updatedAt:'2026-11-29T10:00:00Z',steps:[
  {id:'inspect',label:'Inspect ownership',status:'in_progress'},
  {id:'fix',label:'Fix and verify',status:'pending'},
]};
const receipt = (snapshot, id = snapshot.updatedAt) => ({id,role:'tool',toolName:'UpdateProgress',toolStatus:'success',createdAt:snapshot.updatedAt,
  content:JSON.stringify(snapshot),toolResult:{content:[{type:'text',text:JSON.stringify(snapshot)}]}});
const update = partial => flushSync(() => {
  const current = useAppStore.getState();
  const running = partial.runningSessions ?? current.runningSessions;
  useAppStore.setState({...partial,isRunning:!!running[partial.activeSessionId ?? current.activeSessionId]});
});
const dispatch = (element, event) => act(() => { element.dispatchEvent(event); });
const pointer = (element,type,extra={}) => dispatch(element,new PointerEvent(type,{bubbles:true,pointerType:'mouse',...extra}));
const click = element => flushSync(() => element.click());
const focus = element => flushSync(() => element.focus());
const blur = element => flushSync(() => element.blur());
const escape = () => dispatch(document,new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
const open = () => q('.task-progress-trigger')?.getAttribute('aria-expanded') === 'true';
function Fixture() {
  const messages = useAppStore(state=>state.messages);
  const renderTurns = useAppStore(state=>state.renderTurns);
  const turns = buildTranscriptEntries(messages).entries.filter(entry=>entry.kind === 'assistant-turn');
  const currentTaskId = latestTaskProgress(messages)?.taskId;
  return <><div className="transcript">{turns.map(entry=>renderTurns
    ? <AssistantTurn key={entry.id} entry={entry} isActive={false} currentProgressTaskId={currentTaskId}/>
    : <TaskProgressHistory key={entry.id} parts={entry.parts} currentTaskId={currentTaskId}/>)}</div><div className="composer-stack">
    <div className="composer-queued-prompts" id="queue-style-reference" aria-hidden="true"/>
    <ComposerProgressRow changes={<ComposerChangesSummary compact/>}/>
    <textarea id="input" aria-label="Draft" defaultValue="Keep this draft"/>
    <button id="approval">Plan approval stays available</button>
  </div></>;
}
(async () => {
  await i18n.init({lng:'en',fallbackLng:'en',resources:{en:{translation:en},'zh-CN':{translation:zhCN}},initImmediate:false});
  const app = createRoot(document.getElementById('root'));
  flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
  check(getComputedStyle(q('.composer-progress-row')).display === 'none', 'empty progress and changes reserve no row');
  focus(q('#input'));
  update({messages:[receipt(initial)],runningSessions:{a:true}});
  const root = q('.task-progress-card');
  pointer(root,'pointerover');
  check(open(), 'pointer hover opens the collapsed stage panel');
  const queueStyle = getComputedStyle(q('#queue-style-reference'));
  const panelStyle = getComputedStyle(q('.task-progress-popover'));
  /* A computed background can serialize as oklch()/oklab() once a seed is in
     play, so channel order and range cannot be read textually. Rasterize one
     pixel and read the sRGB channels back instead. */
  const srgb = (color) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
  };
  const originalTheme = document.documentElement.getAttribute('data-theme');
  for (const theme of ['dark', 'light']) {
    document.documentElement.setAttribute('data-theme', theme);
    check(panelStyle.borderRadius === queueStyle.borderRadius, theme + ' hover card preserves its radius');
    /* The light card is the escalated surface, and an escalated surface is
       seeded: a neutral seed resolves to pure white, a tinted one to near-white.
       Pinning the literal rgb(255, 255, 255) would only hold for a neutral seed. */
    const light = srgb(panelStyle.backgroundColor);
    const queue = srgb(queueStyle.backgroundColor);
    const differsFromQueue = light.some((c, i) => Math.abs(c - queue[i]) > 2);
    check(
      theme === 'light'
        ? Math.min(...light) >= 250
        : differsFromQueue && Math.max(...light) > 0,
      theme + ' hover card uses an elevated light surface or a raised dark surface',
    );
    check(panelStyle.boxShadow !== queueStyle.boxShadow && panelStyle.boxShadow.includes('inset') && panelStyle.boxShadow.split(/,(?![^()]*[)])/).length === 3, theme + ' hover card combines an inset edge with near and ambient shadows');
  }
  if (originalTheme === null) document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', originalTheme);
  const initialProgressName = q('.task-progress-trigger').getAttribute('aria-label');
  const initialCount = q('.task-progress-count');
  check(initialCount.textContent === '1/2' && !q('.task-progress-status') && q('.task-progress-stages').children.length === 2 && q('.task-progress-current').textContent === 'Inspect ownership' &&
    initialProgressName.includes(i18n.t('chat.taskProgress.completedCount', {completed:0,total:2})) && initialProgressName.includes(i18n.t('chat.taskProgress.active')),
    'collapsed progress keeps the current stage position beside its title and the accessible name retains completion and state');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(getComputedStyle(initialCount).animationName === 'none' && getComputedStyle(q('.task-progress-activity i')).animationName === 'none' && getComputedStyle(q('.task-progress-popover')).animationName === 'none', 'reduced motion disables count, activity and disclosure animations');
  }
  const soloCard = q('.task-progress-card').getBoundingClientRect();
  const soloRow = q('.composer-progress-row').getBoundingClientRect();
  check(soloCard.width < soloRow.width - 100 && Math.abs((soloCard.left + soloCard.right) / 2 - (soloRow.left + soloRow.right) / 2) < 1, 'single progress summary hugs its content and is centered');
  check(parseFloat(getComputedStyle(q('.task-progress-trigger')).paddingLeft) === 12, 'progress icon uses the same left inset as the changed-file capsule');
  check(q('.task-progress-trigger').querySelectorAll('svg').length === 1, 'summary has no disclosure chevron');
  check(!q('.task-progress-trigger > .task-progress-activity') && initialCount.dataset.running === 'true', 'collapsed trigger uses a subtle count effect instead of four dots');
  check(q('.task-progress-stages .task-progress-activity').children.length === 4, 'active stage retains the four-dot activity indicator in expanded details');
  check(getComputedStyle(q('.task-progress-step-label')).color === getComputedStyle(q('.task-progress-trigger')).color, 'stage labels use the body text color');
  const roomyStage = {...initial,steps:initial.steps.map(step=>({...step,label:'定位条目编辑为何不绑定（data/uid 错配）'}))};
  update({messages:[receipt(roomyStage)]});
  const checkStageSpace = () => {
    for (const step of q('.task-progress-stages').children) {
      const label = step.querySelector('.task-progress-step-label').getBoundingClientRect();
      const state = step.querySelector('.task-progress-step-state');
      const bounds = state.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(state);
      check(bounds.width <= text.getBoundingClientRect().width + 1, 'stage status only reserves its content width');
      check(Math.abs(bounds.left - label.right - 10) < 1, 'stage label uses the remaining space up to the status gap');
      check(step.scrollWidth <= step.clientWidth + 1, 'stage text and status stay within the card');
    }
  };
  checkStageSpace();
  const stageText = document.createRange();
  stageText.selectNodeContents(q('.task-progress-step-label'));
  check(stageText.getClientRects().length === 1, 'a stage that fits beside its status does not wrap early');
  const stageStack = q('.composer-stack');
  stageStack.style.transition = 'none';
  stageStack.style.width = '280px';
  check(Math.abs(stageStack.getBoundingClientRect().width - 280) < 1, 'stage layout is measured at the settled narrow width');
  checkStageSpace();
  check(stageText.getClientRects().length > 1, 'long stage text still wraps in a narrow card');
  stageStack.style.removeProperty('width');
  void stageStack.offsetWidth;
  stageStack.style.removeProperty('transition');
  update({messages:[receipt(initial)]});
  pointer(root,'pointerout',{relatedTarget:document.body});
  check(!open(), 'pointer leave closes the stage panel');
  update({messages:[receipt({...initial,updatedAt:'2026-11-29T10:00:01Z',reason:'Still inspecting'})]});
  check(!open(), 'timestamp and reason updates keep the disclosure collapsed');
  check(!q('.task-progress-reason'), 'active progress details omit the freeform reason summary');

  for (const gate of [
    {pendingPermissions:{a:[{sessionId:'a'}]}},
    {pendingAsks:{a:[{sessionId:'a'}]}},
    {pendingPlans:{a:{sessionId:'a',status:'pending'}}},
  ]) {
    update({pendingPermissions:{},pendingAsks:{},pendingPlans:{},...gate});
    check(q('.task-progress-card').dataset.progressState === 'awaiting', 'active session gate projects waiting status');
  }
  update({pendingPermissions:{b:[{sessionId:'b'}]},pendingAsks:{b:[{sessionId:'b'}]},pendingPlans:{b:{sessionId:'b',status:'pending'}}});
  check(q('.task-progress-card').dataset.progressState === 'active', 'another session gate does not affect progress');
  update({pendingPermissions:{a:[]},pendingAsks:{a:[]},pendingPlans:{a:{sessionId:'a',status:'approved'}}});
  check(q('.task-progress-card').dataset.progressState === 'active', 'settled Plan approval does not retain waiting');
  update({pendingPlans:{}});
  const next = {...initial,updatedAt:'2026-11-29T10:01:00Z',steps:[{...initial.steps[0],status:'completed'},{...initial.steps[1],status:'in_progress'}]};
  update({messages:[receipt(initial),receipt(next)]});
  check(!open() && q('.task-progress-current').textContent === 'Fix and verify' && q('.task-progress-count').textContent === '2/2', 'meaningful stage update preserves collapsed state and updates the current title and position');
  check(q('.task-progress-popover').hidden && q('.task-progress-popover').inert, 'closed popover is hidden and inert');
  const inputTop = q('#input').getBoundingClientRect().top;
  pointer(root,'pointerover');
  check(open(), 'pointer hover opens the upward stage panel');
  check(q('.task-progress-popover').getBoundingClientRect().bottom <= q('.task-progress-trigger').getBoundingClientRect().top + 1, 'popover opens above its trigger');
  check(q('#input').getBoundingClientRect().top === inputTop, 'popover opening does not push the input');
  pointer(root,'pointerout',{relatedTarget:document.body});
  check(!open(), 'pointer leave closes the disclosure');
  pointer(root,'pointerover');
  click(q('.task-progress-trigger'));
  pointer(root,'pointerout',{relatedTarget:document.body});
  blur(q('.task-progress-trigger'));
  check(!open(), 'click does not pin the disclosure after pointer leave and blur');
  focus(q('#input'));
  focus(q('.task-progress-trigger'));
  check(open(), 'keyboard focus reveals the stage list');
  check(q('.task-progress-popover').getAttribute('role') === 'region' &&
    document.getElementById(q('.task-progress-trigger').getAttribute('aria-controls')) === q('.task-progress-popover'), 'disclosure controls its labelled region');
  focus(q('.task-progress-stages'));
  escape();
  check(!open() && document.activeElement === q('.task-progress-trigger'), 'Escape closes details and restores trigger focus');
  focus(q('#input'));
  pointer(q('#input'),'pointerdown');
  check(!open(), 'outside pointer closes details');
  focus(q('#input'));
  update({runningSessions:{a:false},latestTurnResults:{a:{status:'completed',turnId:'turn-a',finishedAt:0,errorCode:'TURN_ABORTED'}}});
  check(q('.task-progress-card').dataset.progressState === 'stopped' && q('.task-progress-current').textContent === 'Fix and verify', 'Stop retains the exact unfinished task stage');
  update({latestTurnResults:{a:{status:'failed',turnId:'turn-a',finishedAt:0}}});
  check(q('.task-progress-card').dataset.progressState === 'error', 'runtime error labels saved progress without completing it');
  update({latestTurnResults:{}});
  check(q('.task-progress-card').dataset.progressState === 'interrupted', 'restored idle session labels unfinished progress interrupted');
  focus(q('.task-progress-trigger'));
  update({messages:[receipt(next),{id:'continue',role:'user',content:'Continue',createdAt:next.updatedAt}],runningSessions:{a:true}});
  check(q('.task-progress-card') === root && open() && q('.task-progress-card').dataset.progressState === 'active', 'continue restores running on the same focused task without a round reset');
  const edit = {id:'edit',role:'tool',toolName:'Edit',toolStatus:'success',createdAt:next.updatedAt,content:'',toolResult:{details:{root:'external',path:'D:/fixture/a.ts',changeStats:{version:1,complete:true,additions:73,deletions:4}}}};
  const userTurn = {id:'continue',role:'user',content:'Continue',createdAt:next.updatedAt};
  update({messages:[receipt(next),edit]});
  const row = q('.composer-progress-row');
  check(row.firstElementChild.classList.contains('task-progress-card') && row.lastElementChild.classList.contains('composer-changes-summary'), 'current progress shares one row with the existing changes summary on its right');
  check(getComputedStyle(q('.task-progress-trigger')).fontSize === getComputedStyle(q('.composer-changes-heading')).fontSize, 'progress and changed files use the same font size');
  check(getComputedStyle(q('.task-progress-trigger')).fontSize === getComputedStyle(q('.composer-changes-heading')).fontSize && q('.task-progress-count').textContent === '2/2' && !q('.task-progress-status'), 'collapsed progress keeps its position beside the title without lifecycle text beside changed files');
  check(getComputedStyle(q('.task-progress-trigger')).paddingRight === '4px', 'progress trigger keeps only a minimal right inset beside the changed-file summary');
  const progressBounds = q('.task-progress-card').getBoundingClientRect();
  const fileBounds = q('.composer-changes-summary').getBoundingClientRect();
  const initialRowBounds = row.getBoundingClientRect();
  const initialRowStyle = getComputedStyle(row);
  check(Math.abs(progressBounds.left - initialRowBounds.left - parseFloat(initialRowStyle.paddingLeft)) < 2 &&
    Math.abs(initialRowBounds.right - fileBounds.right - parseFloat(initialRowStyle.paddingRight)) < 2,
  'paired summaries align to opposite row edges');
  check(progressBounds.width + fileBounds.width < row.getBoundingClientRect().width - 100, 'summaries do not stretch into equal columns');
  const checkFileHoverSurface = () => {
    const summary = q('.composer-changes-summary');
    const heading = q('.composer-changes-heading');
    const pill = heading.getBoundingClientRect();
    const style = getComputedStyle(heading);
    check(getComputedStyle(summary).backgroundColor === 'rgba(0, 0, 0, 0)', 'file hover leaves the layout column transparent');
    check(style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent', 'file hover paints a capsule around the visible content');
    check(Math.abs(q('.composer-changes-label').getBoundingClientRect().left - pill.left - parseFloat(style.paddingLeft)) < 1 &&
      Math.abs(pill.right - q('.composer-changes-totals').getBoundingClientRect().right - parseFloat(style.paddingRight)) < 1, 'file hover capsule has no blank width beyond its content insets');
    check(Math.abs(pill.height - q('.composer-changes-header').getBoundingClientRect().height) < 1, 'file hover capsule keeps the full summary height');
  };
  const checkSummaryAlignment = () => {
    const trigger = q('.task-progress-trigger').getBoundingClientRect();
    const triggerStyle = getComputedStyle(q('.task-progress-trigger'));
    const topInset = parseFloat(triggerStyle.paddingTop);
    const bottomInset = parseFloat(triggerStyle.paddingBottom);
    check(topInset + bottomInset === 8 && bottomInset - topInset === 2, 'progress capsule balances glyph whitespace without changing its height');
    const text = q('.task-progress-current').getBoundingClientRect();
    const icon = q('.task-progress-trigger > svg').getBoundingClientRect();
    check(Math.abs((icon.top + icon.bottom - text.top - text.bottom) / 2) < 1, 'progress icon and label share the same vertical center');
    const count = q('.task-progress-count');
    const contentRight = count.getBoundingClientRect().right;
    const triggerPadding = parseFloat(getComputedStyle(q('.task-progress-trigger')).paddingRight);
    check(Math.abs(trigger.right - contentRight - triggerPadding) < 2, 'hover trigger hugs its visible content');
    const heading = q('.composer-changes-heading').getBoundingClientRect();
    const changes = q('.composer-changes-summary').getBoundingClientRect();
    check(Math.abs(heading.right - changes.right) < 2, 'file summary aligns to the right edge of its column');
    const bounds = row.getBoundingClientRect();
    const rowStyle = getComputedStyle(row);
    check(Math.abs(trigger.left - bounds.left - parseFloat(rowStyle.paddingLeft)) < 2 &&
      Math.abs(bounds.right - heading.right - parseFloat(rowStyle.paddingRight)) < 2,
    'paired summary hit areas align to opposite row edges');
    check(Math.abs(triggerPadding - parseFloat(getComputedStyle(q('.composer-changes-heading')).paddingRight)) < 1, 'summary content has matching inner insets');
    const popover = q('.composer-changes-popover');
    const headingElement = q('.composer-changes-heading');
    // Exercise native :focus-within without changing production tab order.
    headingElement.tabIndex = -1;
    // Measure the fully expanded state, not the first frame of its transition.
    popover.style.transition = 'none';
    focus(headingElement);
    const panel = popover.getBoundingClientRect();
    const panelStyle = getComputedStyle(popover);
    checkFileHoverSurface();
    check(panelStyle.visibility === 'visible' && panelStyle.opacity === '1', 'file popover is fully visible before measuring alignment');
    check(Math.abs(panel.right - heading.right) < 2, 'file popover follows the right-aligned summary edge');
    check(panel.bottom <= heading.top + 1, 'file popover opens above the summary');
    check(panel.left >= 0 && panel.right <= window.innerWidth, 'file popover stays inside the viewport');
    focus(q('#input'));
    headingElement.removeAttribute('tabindex');
    popover.style.removeProperty('transition');
  };
  checkSummaryAlignment();
  check(!!q('.task-progress-step.is-completed svg circle'), 'completed stage uses a circled check');
  update({messages:[userTurn,edit],runningSessions:{a:true}});
  const changesOnly = q('.composer-changes-summary').getBoundingClientRect();
  const changesRow = row.getBoundingClientRect();
  check(!q('.task-progress-card') && changesOnly.width < changesRow.width - 100 && Math.abs((changesOnly.left + changesOnly.right) / 2 - (changesRow.left + changesRow.right) / 2) < 1, 'file-change-only capsule hugs its content and is centered');
  const soloStack = q('.composer-stack');
  const soloWidth = soloStack.style.width;
  soloStack.style.transition = 'none';
  for (const language of ['en','zh-CN']) {
    await i18n.changeLanguage(language);
    flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
    for (const width of [920,420,360,280]) {
      soloStack.style.width = width+'px';
      const heading = q('.composer-changes-heading');
      const popover = q('.composer-changes-popover');
      heading.tabIndex = -1;
      popover.style.transition = 'none';
      const button = heading.getBoundingClientRect();
      const closedPanel = popover.getBoundingClientRect();
      check(Math.abs((closedPanel.left + closedPanel.right - button.left - button.right) / 2) < 1, 'file-only popover keeps its horizontal center before opening: '+language+' '+width);
      focus(heading);
      const panel = popover.getBoundingClientRect();
      checkFileHoverSurface();
      const bounds = row.getBoundingClientRect();
      check(getComputedStyle(popover).visibility === 'visible' && getComputedStyle(popover).opacity === '1', 'file-only popover is fully visible: '+language+' '+width);
      check(Math.abs((panel.left + panel.right - button.left - button.right) / 2) < 1, 'file-only popover is centered above its summary: '+language+' '+width);
      check(Math.abs((button.left + button.right - bounds.left - bounds.right) / 2) < 1, 'file-only summary stays centered in the composer: '+language+' '+width);
      check(panel.bottom <= button.top + 1 && panel.left >= bounds.left && panel.right <= bounds.right && panel.left >= 0 && panel.right <= window.innerWidth, 'file-only popover fits above its summary inside the composer and viewport: '+language+' '+width);
      focus(q('#input'));
      heading.removeAttribute('tabindex');
      popover.style.removeProperty('transition');
    }
  }
  soloStack.style.width = soloWidth;
  await i18n.changeLanguage('en');
  flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
  update({messages:[receipt(next),userTurn,edit]});
  const stack = q('.composer-stack');
  stack.style.transition = 'none';
  const narrowTask = {...next,steps:[
    {...next.steps[0],status:'completed'},
    {...next.steps[1],status:'completed'},
    {id:'verify',label:'Verify the responsive summary layout',status:'in_progress'},
  ]};
  update({messages:[receipt(narrowTask),edit]});
  for (const language of ['en','zh-CN']) {
    await i18n.changeLanguage(language);
    flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
    for (const width of [700,681,680,641,640,420,360,280]) {
      stack.style.width = width+'px';
      check(Math.abs(stack.getBoundingClientRect().width - width) < 1, 'summary layout uses the settled container width: '+width);
      const label = q('.composer-changes-label');
      const totals = q('.composer-changes-totals');
      const current = q('.task-progress-current');
      const trigger = q('.task-progress-trigger');
      const fileBounds = q('.composer-changes-summary').getBoundingClientRect();
      const progressBounds = trigger.getBoundingClientRect();
      check(label.scrollWidth <= label.clientWidth + 1, 'narrow file label is complete: '+language+' '+width);
      check(totals.scrollWidth <= totals.clientWidth + 1 && totals.textContent === '+73\u22124' &&
        totals.getBoundingClientRect().left >= label.getBoundingClientRect().right, 'narrow file counts remain complete beside the label: '+language+' '+width);
      const count = q('.task-progress-count');
      check(count.textContent === '3/3' && count.getBoundingClientRect().width > 0 && count.getBoundingClientRect().right <= progressBounds.right + 1 && !q('.task-progress-status') && current.getBoundingClientRect().width > 0 &&
        trigger.textContent.includes(current.textContent), 'narrow progress keeps its current position visible beside the ellipsized title: '+language+' '+width);
      check(trigger.getAttribute('aria-label').includes(i18n.t('chat.taskProgress.active')), 'narrow progress retains running semantics for assistive technology');
      check(progressBounds.right <= fileBounds.left && row.scrollWidth <= row.clientWidth + 1, 'narrow summaries stay separate without horizontal overflow: '+language+' '+width);
      checkSummaryAlignment();
    }
  }
  await i18n.changeLanguage('en');
  flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
  stack.style.width = '681px';
  const wideProgressBounds = q('.task-progress-card').getBoundingClientRect();
  const wideFileBounds = q('.composer-changes-summary').getBoundingClientRect();
  check(!q('.task-progress-status') && wideFileBounds.left - wideProgressBounds.right >= 4,
    'widening keeps the collapsed stage label and changed-file summary separated');
  update({messages:[receipt(next),userTurn,edit]});
  stack.style.width = '280px';
  checkSummaryAlignment();
  const long = {...next,title:'Task '.repeat(35),steps:next.steps.map(step=>({...step,label:'UnbrokenLongContent'.repeat(10)}))};
  update({messages:[receipt(long),edit]});
  check(row.scrollWidth <= row.clientWidth + 1, 'narrow row has no horizontal overflow with progress and real change counts');
  const longTitle = q('.task-progress-current');
  check(longTitle.scrollWidth > longTitle.clientWidth && getComputedStyle(longTitle).textOverflow === 'ellipsis' &&
    getComputedStyle(longTitle).whiteSpace === 'nowrap', 'long stage title remains one line and ellipsizes when space runs out');
  check(q('.task-progress-count').textContent === '2/2' && !q('.task-progress-status'), 'ellipsized title leaves the current position visible without lifecycle labels');
  check(getComputedStyle(q('.task-progress-trigger')).fontSize === getComputedStyle(q('.composer-changes-heading')).fontSize, 'narrow summaries preserve matching font sizes');
  for (const [result, expected] of [
    [{status:'completed',errorCode:'TURN_ABORTED'},'stopped'],
    [{status:'failed'},'error'],
    [undefined,'interrupted'],
  ]) {
    update({runningSessions:{a:false},latestTurnResults:result ? {a:result} : {}});
    const statusText = q('.task-progress-popover').textContent;
    const localizedStatus = i18n.t('chat.taskProgress.'+expected);
    check(q('.task-progress-card').dataset.progressState === expected && statusText.includes(localizedStatus) &&
      q('.task-progress-trigger').getAttribute('aria-label').includes(localizedStatus), 'expanded details and accessible name preserve '+expected);
    check(row.scrollWidth <= row.clientWidth + 1, 'narrow collapsed summary fits beside changes: '+expected);
  }
  const blocked={...long,status:'blocked',reason:'Needs a dependency',steps:long.steps.map(step=>step.status === 'in_progress' ? {...step,status:'blocked'} : step)};
  update({messages:[receipt(blocked),edit],runningSessions:{a:true},latestTurnResults:{}});
  check(q('.task-progress-card').dataset.progressState === 'blocked' && q('.task-progress-popover').textContent.includes(i18n.t('chat.taskProgress.blocked')) && q('.task-progress-trigger').getAttribute('aria-label').includes(i18n.t('chat.taskProgress.blocked')), 'blocked status stays in details and the accessible name');
  check(q('.task-progress-reason')?.textContent === blocked.reason, 'blocked reason remains available in the progress details');
  update({messages:[receipt(long),edit]});
  update({pendingAsks:{a:[{sessionId:'a'}]}});
  check(q('.task-progress-card').dataset.progressState === 'awaiting' && q('.task-progress-popover').textContent.includes(i18n.t('chat.taskProgress.awaiting')) && q('.task-progress-trigger').getAttribute('aria-label').includes(i18n.t('chat.taskProgress.awaiting')), 'waiting status stays in details and the accessible name');
  check(row.scrollWidth <= row.clientWidth + 1, 'narrow waiting status fits beside changes');
  update({pendingAsks:{}});
  check(q('.task-progress-count').textContent === '2/2' && q('.task-progress-current').getBoundingClientRect().right <= q('.task-progress-count').getBoundingClientRect().left && q('.task-progress-count').getBoundingClientRect().right <= row.getBoundingClientRect().right, 'narrow row preserves the progress position alongside its reachable stage label');
  check(q('.task-progress-popover').scrollWidth <= q('.task-progress-popover').clientWidth + 1, 'long stage labels and titles wrap within the narrow popover');
  check(q('#input').value === 'Keep this draft' && q('#approval').textContent.includes('Plan approval'), 'progress does not mutate the draft or remove existing approval controls');
  update({activeSessionId:'b',messages:[receipt(next)],runningSessions:{b:false}});
  check(!open() && q('.task-progress-card') !== root, 'session switch clears pin and preview even when task IDs match');
  click(q('.task-progress-trigger'));
  update({messages:[receipt({...next,taskId:'task-b'})]});
  check(!open(), 'independent task switch clears disclosure state');
  update({sessions:[{id:'b',source:'pi-native',capabilities:{canPrompt:false}}]});
  check(q('.task-progress-card').dataset.progressState === 'readOnly', 'native read-only session preserves an inspectable saved card');
  update({sessions:[{id:'b'}],selectingSessionId:'other'});
  check(!q('.task-progress-card'), 'outgoing session progress is hidden while switching owners');
  update({selectingSessionId:undefined});
  const completed = {...next,status:'completed',steps:next.steps.map(step=>({...step,status:'completed'}))};
  update({messages:[receipt(initial),receipt(next),receipt(completed,'done'),receipt(completed,'done-again')]});
  check(!q('.task-progress-card') && q('.task-progress-history') && document.querySelectorAll('.task-progress-history').length === 1, 'completed snapshot hides the composer and folds repeated receipts into one historical summary');
  check(getComputedStyle(q('.task-progress-history')).boxShadow === queueStyle.boxShadow, 'completed summary keeps the queued-message outline');
  click(q('.task-progress-history > summary'));
  check(q('.task-progress-history').open && q('.task-progress-history .task-progress-stages').children.length === 2, 'historical summary expands to all terminal stages');
  check(parseFloat(getComputedStyle(q('.task-progress-history')).borderRadius) > 0, 'history retains rounded card styling');
  check(getComputedStyle(q('.task-progress-history > summary')).borderBottomWidth === '1px', 'expanded history is a framed card with a separate header');
  const cancelled = {...next,status:'cancelled',reason:'Requested scope changed'};
  update({messages:[receipt(cancelled)]});
  check(!q('.task-progress-card') && q('.task-progress-history').textContent.includes('Cancelled') && q('.task-progress-history').textContent.includes(cancelled.reason), 'cancellation hides live progress and retains a truthful historical reason');
  const trustedPlugin = useAppStore.getState().plugins[0];
  const terminalReceipts = useAppStore.getState().messages;
  update({plugins:[{...trustedPlugin,enabled:false}]});
  check(!q('.task-progress-history') && useAppStore.getState().messages === terminalReceipts, 'standalone terminal history hides on disable without changing persisted receipts');
  update({plugins:[trustedPlugin]});
  check(q('.task-progress-history')?.textContent.includes(cancelled.reason) && useAppStore.getState().messages === terminalReceipts, 'standalone terminal history returns from the same receipts on enable');
  await i18n.changeLanguage('zh-CN');
  flushSync(()=>app.render(<I18nextProvider i18n={i18n}><Fixture/></I18nextProvider>));
  check(q('.task-progress-history').textContent.includes('已取消'), 'Chinese task history uses the shipped translation catalog');
  const independent = {...initial,taskId:'task-b',title:'Independent request',updatedAt:'2026-11-29T10:03:00Z'};
  update({messages:[receipt(cancelled,'old-terminal'),{id:'new-request',role:'user',content:'Start independent work',createdAt:independent.updatedAt},receipt(independent,'new-start')]});
  check(document.querySelectorAll('.task-progress-history').length === 0, 'starting a new task hides terminal cards from earlier assistant turns');
  update({messages:[receipt(next)],runningSessions:{b:false}});
  check(q('.task-progress-trigger').getAttribute('aria-label').includes('已中断'), 'Chinese active card preserves localized lifecycle semantics in its accessible name');
  await i18n.changeLanguage('en');
  update({activeSessionId:'a',sessions:[{id:'a'}],workspace:{path:'D:/fixture'},messages:[receipt(next),edit],runningSessions:{a:true}});
  const activeReceipts = useAppStore.getState().messages;
  const activeSnapshot = JSON.stringify(activeReceipts);
  for (const plugins of [
    [],
    [{...trustedPlugin,enabled:false}],
    [{...trustedPlugin,bundled:false}],
    [{...trustedPlugin,source:'local'}],
    [{...trustedPlugin,scope:{mode:'projects',projects:['D:/other']}}],
  ]) {
    update({plugins});
    check(!q('.task-progress-card') && !!q('.composer-changes-summary') && !q('.task-progress-history'), 'unavailable, disabled, untrusted or out-of-scope progress hides while changed files remain');
    check(useAppStore.getState().messages === activeReceipts && JSON.stringify(activeReceipts) === activeSnapshot, 'gating preserves persisted active receipts and file changes');
  }
  update({plugins:[{...trustedPlugin,scope:{mode:'projects',projects:['d:/FIXTURE/']}}]});
  check(q('.task-progress-current')?.textContent === 'Fix and verify' && q('.task-progress-count')?.textContent === '2/2', 'enabling in the matching project restores the saved active stage');
  update({workspace:null});
  check(!q('.task-progress-card'), 'project-scoped progress hides with no workspace');
  update({workspace:{path:'D:/fixture'},plugins:[trustedPlugin],renderTurns:true,runningSessions:{a:false},messages:[receipt(completed,'gated-terminal')]});
  check(!!q('.turn-process-label') && !!q('.turn-process'), 'terminal-only progress retains an expandable process header when enabled');
  click(q('.turn-process > button'));
  check(!!q('.task-progress-history') && q('.task-progress-history').closest('.turn-process-step')?.hidden === false, 'real turn disclosure reveals terminal progress');
  const savedTerminal = useAppStore.getState().messages;
  const savedTerminalText = JSON.stringify(savedTerminal);
  update({plugins:[{...trustedPlugin,enabled:false}]});
  check(!q('.task-progress-history') && !q('.turn-process-label') && !q('.turn-process'), 'disabling a terminal-only turn removes its empty history header');
  check(useAppStore.getState().messages === savedTerminal && JSON.stringify(savedTerminal) === savedTerminalText, 'terminal disable preserves original receipts');
  update({plugins:[trustedPlugin]});
  check(!!q('.turn-process-label'), 're-enabling restores the process header from persisted terminal receipts');
  click(q('.turn-process > button'));
  check(q('.task-progress-history')?.textContent.includes(completed.title), 're-enabled terminal history remains inspectable');
  const failed = {...receipt(next,'failed-progress'),toolStatus:'error',isError:true,content:'Progress diagnostic remains available',toolResult:{content:[{type:'text',text:'Progress diagnostic remains available'}],isError:true}};
  update({messages:[receipt(next,'active-before-failure'),failed,edit],runningSessions:{a:true}});
  const enabledHeader = q('.turn-process-label')?.textContent ?? '';
  check(enabledHeader.includes(i18n.t('chat.taskProgress.completedCount',{completed:1,total:2})), 'enabled process header includes the saved progress stage count');
  const diagnosticsReceipts = useAppStore.getState().messages;
  update({plugins:[{...trustedPlugin,enabled:false}]});
  const disabledHeader = q('.turn-process-label')?.textContent ?? '';
  check(!!q('.turn-process-label') && !disabledHeader.includes(i18n.t('chat.taskProgress.completedCount',{completed:1,total:2})), 'disabled process retains real work without the progress-derived stage count');
  check(!q('.task-progress-card') && !q('.task-progress-history') && !!q('.composer-changes-summary'), 'disabled progress preserves changed files beside the actual transcript');
  click(q('.tool-activity-group > button'));
  click(q('[data-message-id="failed-progress"] .tool-row-header'));
  check(q('[data-message-id="failed-progress"]').classList.contains('status-error') && !q('[data-message-id="active-before-failure"]') && q('.transcript').textContent.includes('Progress diagnostic remains available'), 'failed progress diagnostics remain visible while successful receipts stay hidden');
  check(useAppStore.getState().messages === diagnosticsReceipts, 'diagnostic rendering leaves native message data intact');
  update({plugins:[trustedPlugin]});
  check(q('.task-progress-current')?.textContent === 'Fix and verify' && !!q('[data-message-id="failed-progress"]'), 'enabling restores active progress alongside preserved failure diagnostics');
  flushSync(()=>app.unmount());
  document.getElementById('results').textContent=JSON.stringify({checks});
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({error:String(error),checks});});
`);
  const bundle = await build({
    configFile: false, root: desktop, logLevel: "silent", esbuild: { jsx: "automatic" },
    plugins: [{ name: "isolated-progress-owner", enforce: "pre", resolveId(source) {
      if (source === "@asterdesk/shared") return resolve(desktop, "../../packages/shared/src/index.ts").replaceAll("\\", "/");
      const chatUiSource = { "@asterdesk/chat-ui/transcript": "transcript.tsx", "@asterdesk/chat-ui/tool-display": "tool-display.ts", "@asterdesk/chat-ui/markdown": "markdown.tsx" }[source];
      if (chatUiSource) return resolve(desktop, "../../packages/chat-ui/src", chatUiSource).replaceAll("\\", "/");
      if (source.endsWith("/stores/app-store")) return store.replaceAll("\\", "/");
      if (source.endsWith("/lib/api")) return api.replaceAll("\\", "/");
    } }],
    resolve: { alias: ["react/jsx-runtime", "react-i18next", "i18next"].map(name => ({
      find: name, replacement: require.resolve(name).replaceAll("\\", "/"),
    })) },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { write: false, minify: false, lib: { entry, name: "ProgressTest", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
  const script = output.find(item => item.type === "chunk").code;
  const css = output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("\n");
  const page = join(directory, "test.html");
  writeFileSync(join(directory, "bundle.js"), script);
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>${css}\nbody{margin:0;padding:420px 24px 20px}.composer-stack{width:700px}.transcript{max-width:280px}textarea{width:100%;box-sizing:border-box}</style></head><body><div id="root"></div><pre id="results"></pre><script src="./bundle.js"></script></body></html>`);
  const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(page).href,
  ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
  assert.ok(raw, `browser results missing: ${page}`);
  const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
  assert.equal(result.error, undefined, `${JSON.stringify(result)}\nArtifact: ${page}`);
  assert.ok(result.checks.length >= 30, JSON.stringify(result));
  const reducedDom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--force-prefers-reduced-motion=reduce",
    `--user-data-dir=${join(directory, "reduced-profile")}`, "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(page).href,
  ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const reducedRaw = reducedDom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
  assert.ok(reducedRaw, `reduced-motion results missing: ${page}`);
  const reducedResult = JSON.parse(reducedRaw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
  assert.equal(reducedResult.error, undefined, `${JSON.stringify(reducedResult)}\nArtifact: ${page}`);
  console.log(`Progress component user path: ${result.checks.length} assertions passed. Artifact: ${page}`);
});

test("composer integration retains native gates and filters progress before answer partitioning", () => {
  const composer = readFileSync(join(desktop, "src/components/Composer.tsx"), "utf8");
  assert.match(composer, /<ComposerProgressRow changes=\{<ComposerChangesSummary compact \/>\} \/>/);
  assert.match(composer, /<PlanApprovalBar/);
  assert.match(composer, /const inputBlocked = approvalPending \|\| pasteBlocksInput \|\| nativeInputBlocked/);
  const turn = readFileSync(join(desktop, "src/features/chat/transcript/AssistantTurn.tsx"), "utf8");
  assert.match(turn, /<TaskProgressHistory parts=\{entry.parts\} currentTaskId=\{currentProgressTaskId\} \/>/);
  assert.match(
    turn,
    /const displayParts = withoutProgressTools\(isActive \? entry\.parts : entry\.parts\.filter\(\s*part => part\.kind !== "compaction" \|\| part\.mark\.phase !== "running",?\s*\)\);/,
  );
  assert.match(turn, /const processParts = assistant \? displayParts : splitDecisionMessages\(displayParts\)/);
  assert.match(turn, /projectTurnProcess\(\{ \.\.\.entry, parts: processParts \}\)/);
  const transcript = readFileSync(join(desktop, "src/features/chat/transcript/ChatTranscript.tsx"), "utf8");
  assert.match(transcript, /latestProgressTaskId = useAppStore\(\(state\) => \{/);
  assert.match(transcript, /state\.retainedTranscripts\[props\.sessionId\]/);
  assert.match(transcript, /if \(!isTaskProgressEnabled\(state\.plugins, state\.workspace\?\.path\)\) return undefined;/);
});


test("completion receipt preserves final answer outside collapsed process", () => {
  const first = initial();
  const done = applyTaskProgressUpdate(first, {
    status: "completed", steps: first.steps.map(step => ({...step, status: "completed"})),
  }, {taskId: first.taskId, updatedAt: "2026-11-29T10:02:00Z"});
  const answer = {id: "answer", role: "assistant", content: "Finished and verified.", createdAt: done.updatedAt};
  const parts = [
    {kind: "message", message: {...answer, id: "work", content: "Working."}},
    {kind: "activity", items: [{kind: "tool", message: {...receipt(done), toolName: "Read"}}]},
    {kind: "message", message: answer},
    {kind: "activity", items: [{kind: "tool", message: receipt(done)}]},
  ];
  assert.equal(projectTurnProcess({parts}).responses.length, 0, "unfiltered receipt would conceal the final answer");
  const projected = projectTurnProcess({parts: withoutProgressTools(parts)});
  assert.deepEqual(projected.responses.map(part => part.message.id), ["answer"]);
  assert.equal(projected.process.some(part => part.kind === "message" && part.message.id === "answer"), false);
});
