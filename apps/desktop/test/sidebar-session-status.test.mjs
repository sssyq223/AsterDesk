import {
  readStoreModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  latestSessionOutcomes,
  sidebarSessionStatus,
} from "../src/lib/sidebar-session-status.ts";
import { loadStylesSync } from "./helpers/styles.mjs";

function notification(overrides) {
  return {
    id: "notification-1",
    kind: "task.completed",
    sessionId: "session-1",
    sessionTitle: "Session",
    turnId: "turn-1",
    createdAt: "2026-07-27T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

test("keeps the newest unread completed or failed outcome for each session", () => {
  const outcomes = latestSessionOutcomes([
    notification({ id: "latest", kind: "task.completed" }),
    notification({ id: "older", kind: "task.failed" }),
    notification({
      id: "other",
      kind: "task.failed",
      sessionId: "session-2",
    }),
  ]);

  assert.deepEqual(outcomes, {
    "session-1": "completed",
    "session-2": "failed",
  });
});

test("read task notifications leave no sidebar indicator", () => {
  const outcomes = latestSessionOutcomes([
    notification({ id: "latest", readAt: "2026-07-27T10:05:00.000Z" }),
    notification({ id: "older", kind: "task.failed" }),
  ]);

  assert.deepEqual(outcomes, {});
});

test("prioritizes in-progress and selected states over terminal outcomes", () => {
  assert.equal(
    sidebarSessionStatus({ running: true, selected: true, outcome: "failed" }),
    "running",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: true, outcome: "failed" }),
    "selected",
  );
  assert.equal(
    sidebarSessionStatus({ running: false, selected: false, outcome: "completed" }),
    "completed",
  );
  assert.equal(sidebarSessionStatus({ running: false, selected: false }), null);
});

test("opening a conversation acknowledges its outcome badge", () => {
  const sessionSource = readStoreModuleSync("slices/session-slice.ts");
  const catalogSource = readStoreModuleSync("slices/catalog-slice.ts");
  const selectBlock = sessionSource.match(/selectSession: async[\s\S]*?\n    newSession:/)?.[0] ?? "";
  assert.match(selectBlock, /acknowledgeSessionOutcome\(id\)/);

  const ackBlock = catalogSource.slice(
    catalogSource.indexOf("acknowledgeSessionOutcome: async"),
  );
  assert.match(ackBlock, /withoutRecordKey\(state\.sessionOutcomes, sessionId\)/);
  assert.match(ackBlock, /markNotificationRead\(item\.id\)/);
});

test("renders semantic, shape-distinct sidebar status indicators", () => {
  const sidebar = fs.readFileSync(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  const styles = loadStylesSync();
  // The status fixture lives in the capture rig, which App only loads lazily
  // behind __PI_CAPTURE__.
  const app = fs.readFileSync(
    new URL("../src/capture/capture-rig.ts", import.meta.url),
    "utf8",
  );
  const main = readMainSourceSync();

  assert.match(sidebar, /sessionSelected[\s\S]*sessionCompleted[\s\S]*sessionFailed/);
  assert.match(sidebar, /IconCheck[\s\S]*IconCircleAlert/);
  assert.match(styles, /thread-item-status\.running::before[\s\S]*--ds-warning/);
  assert.match(styles, /thread-item-status\.selected::before[\s\S]*--ds-accent/);
  assert.match(styles, /thread-item-status\.completed[\s\S]*--ds-success/);
  assert.match(styles, /thread-item-status\.failed[\s\S]*--ds-error/);
  assert.match(
    styles,
    /\.thread-item-status \{[\s\S]*?right:\s*4px;[\s\S]*?top:\s*50%;/,
  );
  assert.match(
    styles,
    /\.thread-item:hover \.thread-item-status,[\s\S]*?\.thread-item:focus-within \.thread-item-status \{[\s\S]*?opacity:\s*0;/,
  );
  assert.match(
    styles,
    /prefers-reduced-motion: reduce[\s\S]*thread-item-status\.running::before[\s\S]*animation: none/,
  );
  assert.match(
    app,
    /seedSidebarStatuses[\s\S]*runningSessions[\s\S]*sessionOutcomes/,
  );
  assert.match(
    main,
    /ASTERDESK_CAPTURE_STATUS_ONLY[\s\S]*prefers-reduced-motion[\s\S]*SIDEBAR_STATUS_PROBE[\s\S]*pi-sidebar-status-/,
  );
});


test("pending questions replace running/selected/outcome marks in every session", () => {
  for (const running of [false, true]) for (const selected of [false, true]) {
    assert.equal(sidebarSessionStatus({running, selected, outcome:"failed", hasPendingAsk:true}), "confirmation");
    assert.equal(sidebarSessionStatus({running, selected, hasPendingPermission:true}), "permission");
  }
  assert.equal(sidebarSessionStatus({running:true,selected:false,hasPendingAsk:false}),"running");
});

test("queued questions keep attention until the last request is resolved or cancelled", async () => {
  const {enqueueAsk,removeAsk,clearSessionAsks}=await import("../src/lib/pending-asks.ts");
  let queues=enqueueAsk({}, {sessionId:"waiting",requestId:"first",questions:[]});
  queues=enqueueAsk(queues, {sessionId:"waiting",requestId:"second",questions:[]});
  const status=(sessionId,selected=false)=>sidebarSessionStatus({running:true,selected,hasPendingAsk:(queues[sessionId]?.length??0)>0});
  assert.equal(status("waiting",false),"confirmation");
  assert.equal(status("waiting",true),"confirmation","opening the session must not acknowledge an unanswered request");
  assert.equal(status("other",true),"running");
  queues=removeAsk(queues,"waiting","first");assert.equal(status("waiting"),"confirmation");
  queues=removeAsk(queues,"waiting","second");assert.equal(status("waiting"),"running");
  queues=enqueueAsk(queues,{sessionId:"waiting",requestId:"cancelled",questions:[]});
  queues=clearSessionAsks(queues,"waiting");assert.equal(status("waiting"),"running");
});

test("production badge renders localized text instead of a running dot", async () => {
  const ts=(await import("typescript")).default;
  const React=(await import("react")).default;
  const {renderToStaticMarkup}=await import("react-dom/server");
  const text=fs.readFileSync(new URL("../src/components/Sidebar.tsx",import.meta.url),"utf8");
  const source=ts.createSourceFile("Sidebar.tsx",text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  let node;const visit=n=>{if(ts.isVariableDeclaration(n)&&n.name.getText(source)==="renderSessionStatus")node=n.initializer;ts.forEachChild(n,visit)};visit(source);
  assert.ok(node);
  const js=ts.transpileModule(`const render=${node.getText(source)};`,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
  const render=new Function("React","t","IconCheck","IconCircleAlert",js+"return render;")(React,(key,{defaultValue})=>key==="nav.sessionAwaitingConfirmation"?"待确认":defaultValue,()=>null,()=>null);
  for(const state of ["confirmation","permission"]){
    const html=renderToStaticMarkup(render(state));
    assert.match(html,/class="thread-item-confirmation"/);assert.match(html,/>待确认<\/span>/);
    assert.match(html,/aria-label="待确认"/);assert.doesNotMatch(html,/thread-item-status|running/);
  }
  assert.match(renderToStaticMarkup(render("running")),/thread-item-status running/);
  assert.match(text,/const pendingAsks = useAppStore\(\(s\) => s\.pendingAsks\)/);
  assert.match(text,/hasPendingAsk: \(pendingAsks\[session\.id\]\?\.length/);
  assert.match(text,/assistantUnreadCount > 0 \? <span className="assistant-report-unread"/);
  assert.match(text,/<\/button>\s*\{status \? renderSessionStatus\(status\) : null\}\s*<div className="sidebar-row-actions">/);
  const styles=loadStylesSync();const rule=styles.match(/\.thread-item-confirmation\s*\{([^}]+)\}/)?.[1];
  assert.ok(rule);assert.match(rule,/white-space:\s*nowrap/);assert.match(rule,/text-overflow:\s*ellipsis/);
  // The badge sits on the status dot's trailing guide rather than trailing the
  // title, so it lands where the running dot would have been.
  assert.match(rule,/position:\s*absolute/);assert.match(rule,/right:\s*4px/);
  assert.match(rule,/top:\s*50%/);assert.match(rule,/transform:\s*translateY\(-50%\)/);
  assert.doesNotMatch(rule,/animation:/);
  // The row menu overlays the trailing edge; the title reserves the line where
  // its glyph starts, so a resting ellipsis lines up with the hover menu and no
  // row loses a full action column of title text. A 12px status dot fits inside
  // that band and must not shorten the title a second time.
  //
  // One token owns both sides of the capsule reservation: the title reserves it
  // and paints only up to it, and the badge is capped by it. A hard-coded reserve
  // drifts as soon as the type ramp scales or the label is translated longer,
  // and `overflow: hidden` clips at the padding box, so the reserved band stays
  // paintable: the absolute hover marquee used to run underneath the badge. The
  // 2px is the row's own trailing inset, between its box edge and the badge's.
  assert.match(styles,/\.thread-item\s*\{[^}]*--thread-item-status-reserve:\s*calc\(var\(--text-2xs\)[^;]+;/);
  assert.match(styles,/\.thread-item\s*\{[^}]*--thread-item-action-reserve:\s*19px;/);
  {
    const title=styles.match(/\.thread-item \.thread-item-title\s*\{([^}]+)\}/)?.[1];
    assert.ok(title,"the title reserves the floating action's band");
    assert.match(title,/padding-right:\s*var\(--thread-item-action-reserve\)/);
    assert.match(title,/clip-path:\s*inset\(0 var\(--thread-item-action-reserve\) 0 0\)/);
  }
  assert.match(styles,/\.thread-item > \.sidebar-row-actions\s*\{[^}]*position:\s*absolute;[^}]*right:\s*2px;/s);
  assert.match(styles,/\.thread-item > \.thread-item-main\s*\{[^}]*padding-right:\s*0;/s);
  assert.doesNotMatch(styles,/\.thread-item:has\(\.thread-item-status\) \.thread-item-title\s*\{/);
  {
    const title=styles.match(/\.thread-item:has\(\.thread-item-confirmation\) \.thread-item-title\s*\{([^}]+)\}/)?.[1];
    assert.ok(title,"the title reserves the status band");
    assert.match(title,/padding-right:\s*calc\(var\(--thread-item-status-reserve\) \+ 2px\)/);
    assert.match(title,/clip-path:\s*inset\(0 calc\(var\(--thread-item-status-reserve\) \+ 2px\) 0 0\)/);
  }
  assert.match(rule,/max-width:\s*var\(--thread-item-status-reserve/);
  assert.match(styles,/\.thread-item:hover \.thread-item-confirmation,[\s\S]*?\.thread-item:focus-within \.thread-item-confirmation \{\s*opacity:\s*0;/);
  assert.match(styles,/\.sidebar\[data-window-blur="true"\] \.thread-item:hover \.thread-item-confirmation \{\s*opacity:\s*1;/);
});
