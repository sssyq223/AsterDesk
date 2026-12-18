import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const workLinks = await import("../src/lib/assistant-work-links.ts");
const workOverview = await import("../src/lib/assistant-work-overview.ts");
const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/components/AssistantWorkLinks.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
} }).outputText;
const detailsCompiled = ts.transpileModule(readFileSync(new URL("../src/components/AssistantWorkDetails.tsx", import.meta.url), "utf8"), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
} }).outputText;
const catalogs = {};
for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "tr"]) {
  catalogs[locale] = (await import(new URL("../../../packages/i18n/src/locales/" + locale + "/index.ts", import.meta.url))).default;
}
const link = {messageId:"receipt-1",sessionId:"worker",title:"Inspect document"};
const summary = (status, extra = {}) => ({sessionId:"worker",status,result:{messageId:link.messageId,status,...extra},recentExchanges:[]});

async function harness(locale = "zh-CN") {
  const i18n = createInstance();
  await i18n.init({lng:locale,resources:{[locale]:{translation:catalogs[locale]}}});
  let stateValues, index, effects, options, storeSessions = [], storePendingPermissions = {}, storeRunningSessions = {};
  const reads = [];
  const exports = {};
  const useAppStore = Object.assign(
    selector => selector({activeSessionId:"owner",sessions:storeSessions,runningSessions:storeRunningSessions,pendingPermissions:storePendingPermissions,pendingAsks:{worker:[{requestId:"unrelated-question"}]}}),
    { getState: () => ({ sessions: storeSessions, runningSessions: storeRunningSessions, pendingPermissions: storePendingPermissions }) },
  );
  const modules = {
    react: {...React, useState: initial => [index < stateValues.length ? stateValues[index++] : initial, () => {}], useEffect: fn => { effects.push(fn); }},
    "react-i18next": {useTranslation: () => ({t:i18n.t.bind(i18n)})},
    "../lib/assistant-work-links": workLinks,
    "../lib/assistant-work-overview": workOverview,
    "../lib/api": {api:{getSessionCollaboration: (...args) => { reads.push(args); }}},
    "../stores/app-store": {useAppStore},
    "../lib/blocking-overlay": { useBlockingOverlay() {} },
    "../features/sessions/session-collaboration-reader": {observeSessionCollaboration: value => { options = value; return () => {}; }},
    "./ManualContinuationAction": {ManualContinuationAction: ({request}) => React.createElement("span",{"data-handback":request.originalMessageId,"data-original-turn":request.originalTurnId ?? "none"})},
    "./assistant-work-links.css": {},
  };
  const detailsExports = {};
  runInNewContext(detailsCompiled, {exports: detailsExports, require: id => id in modules ? modules[id] : require(id)});
  modules["./AssistantWorkDetails"] = detailsExports;
  runInNewContext(compiled, {exports,document:{visibilityState:"visible"},require: id => id in modules ? modules[id] : require(id)});
  return {
    render(value, failedRead = false, sessions = [], pendingPermissions = {}, runningSessions = {}, linkOverride = link, details = false) {
      stateValues = [value,failedRead,0,0,details ? "owner" : null]; index = 0; effects = [];
      storeSessions = sessions;
      storePendingPermissions = pendingPermissions;
      storeRunningSessions = runningSessions;
      return renderToStaticMarkup(React.createElement(exports.AssistantWorkLinks,{links:[linkOverride]}));
    },
    details(value, failedRead = false, sessions = [{ id: "worker" }]) {
      return this.render(value, failedRead, sessions, {}, {}, link, true);
    },
    observe() { effects[0]?.(); return options; },
    reads,
  };
}

test("returned and cancelled deliveries stay visible as compact status pills without stop controls", async () => {
  for (const locale of Object.keys(catalogs)) {
    const h = await harness(locale);
    const doneHtml = h.render(summary("completed"), false, [{id:"worker"}], {}, {worker:true});
    assert.match(doneHtml, /assistant-work-pill/, locale);
    assert.match(doneHtml, /data-state="returned"/, locale);
    assert.match(doneHtml, /lucide-circle-check/, locale);
    assert.doesNotMatch(doneHtml, /assistant-work-inline-action/, locale);

    const cancelledHtml = h.render(summary("cancelled"), false, [{id:"worker"}], {}, {worker:true});
    assert.match(cancelledHtml, /assistant-work-pill/, locale);
    assert.match(cancelledHtml, /data-state="cancelled"/, locale);
    assert.match(cancelledHtml, /lucide-circle-alert/, locale);
    assert.doesNotMatch(cancelledHtml, /assistant-work-inline-action/, locale);
  }
});

test("paused, retrying, permission wait, loading, failures and unavailable receipts keep distinct icons and labels", async () => {
  const h = await harness();
  const retry = {...summary("running"),activity:{state:"retrying",messageId:link.messageId,turnId:"turn-1"}};
  const waitingPermission = {...summary("running"),status:"waiting_permission"};
  for (const [value,label,icon,spinning] of [
    [undefined,"正在查询状态…","loader-circle",true],
    [summary("completed",{taskOutcome:{state:"paused"}}),"已暂停","circle-pause",false],
    [waitingPermission,"等待授权","circle-alert",false],
    [retry,"连接异常，正在重试","loader-circle",true],
    [summary("queued"),"排队中","loader-circle",true],
    [summary("running"),"进行中","loader-circle",true],
    [summary("failed"),"失败","circle-alert",false],
    [summary("interrupted"),"已中断","circle-alert",false],
    [{sessionId:"worker",status:"idle",recentExchanges:[]},"状态待确认","circle-question-mark",false],
  ]) {
    const html = h.render(value);
    assert.ok(html.includes(label),label);
    assert.ok(html.includes("lucide-"+icon),html);
    assert.equal(html.includes("assistant-work-spinner"),spinning,label);
  }
  const unavailableDeleted = h.render(summary("completed"),true,[]);
  assert.match(unavailableDeleted,/状态暂不可用/);
  assert.doesNotMatch(unavailableDeleted,/assistant-work-inline-action/);
  assert.doesNotMatch(unavailableDeleted,/重试/);
  assert.doesNotMatch(unavailableDeleted,/已反馈/);

  const unavailableLive = h.render(summary("completed"),true,[{id:"worker",projectPath:"D:\\AsterDesk",modelId:"gpt-5.6-sol"}]);
  assert.match(unavailableLive,/assistant-work-pill/);
  assert.doesNotMatch(unavailableLive,/assistant-work-inline-action|重试/);
  assert.match(h.details(summary("completed"), true), /重试/);

  const withMeta = h.render(summary("running"),false,[{id:"worker",projectPath:"D:\\AsterDesk",modelId:"gpt-5.6-sol"}]);
  assert.doesNotMatch(withMeta,/gpt-5\.6-sol|assistant-work-meta/);
  assert.match(h.details(summary("running"),false,[{id:"worker",modelId:"gpt-5.6-sol"}]), /gpt-5\.6-sol/);
});

test("returned receipts retain slow reconciliation while unavailable receipts stop polling immediately", async () => {
  const h = await harness();
  h.render(undefined);
  const observer = h.observe();
  assert.equal(observer.sessionId,link.sessionId);
  await observer.read(link.sessionId);
  assert.deepEqual(h.reads,[[link.sessionId,link.messageId]]);
  assert.equal(observer.refreshMs(),4000);
  observer.onSummary(summary("completed"));
  assert.equal(observer.refreshMs(),30000);
  assert.equal(observer.isVisible(),true);
  observer.onUnavailable();
  assert.equal(observer.isVisible(),false);
  observer.onSummary(summary("completed",{taskOutcome:{state:"paused"}}));
  assert.equal(observer.isVisible(),false);
});

test("only interrupted exact task cards expose explicit manual hand-back with original turn guard",async()=>{
  const h=await harness();
  assert.match(h.details(summary("interrupted",{turnId:"original-turn"})),/data-handback="receipt-1" data-original-turn="original-turn"/);
  assert.match(h.details(summary("interrupted")),/data-original-turn="none"/);
  for(const status of ["completed","failed","cancelled","queued","running"]){
    assert.doesNotMatch(h.details(summary(status)),/data-handback/);
  }
});

test("work pills retain live status and follow-up identity while stop moves into details", async () => {
  const h = await harness();
  const liveSession = [{ id: "worker", projectPath: "D:\\AsterDesk", modelId: "gpt-5.6-sol" }];

  const running = h.render(summary("running"), false, liveSession);
  assert.match(running, /data-state="running"/);
  assert.doesNotMatch(running, />停止</);
  assert.match(h.details(summary("running")), />停止</);
  assert.doesNotMatch(running, />补充</);

  const livePermission = h.render(summary("running"), false, liveSession, { worker: [{ id: "perm-1" }] });
  assert.match(livePermission, /data-state="waiting_permission"/);
  assert.match(livePermission, /等待授权/);
  assert.doesNotMatch(livePermission, />停止</);

  const returned = h.render(summary("completed"), false, liveSession);
  assert.match(returned, /assistant-work-pill/);
  assert.match(returned, /data-state="returned"/);
  assert.match(returned, />已完成</);
  assert.match(running, /data-assistant-work-followup="1"/);
  assert.doesNotMatch(returned, />补充</);
  assert.doesNotMatch(returned, />停止</);

  // Deleted worker sessions never expose stop or follow-up hooks.
  const deletedReturned = h.render(summary("completed"), false, []);
  assert.match(deletedReturned, /assistant-work-pill/);
  assert.doesNotMatch(deletedReturned, /data-assistant-work-followup="1"/);
  assert.doesNotMatch(deletedReturned, />停止</);

  // Live running worker never degrades to "状态暂不可用" on a transient slow read (>5s),
  // and keeps polling alive so it recovers automatically.
  const transientWhileRunning = h.render(summary("running"), true, liveSession, {}, { worker: true });
  assert.match(transientWhileRunning, /data-state="running"/);
  assert.match(transientWhileRunning, /进行中/);
  assert.doesNotMatch(transientWhileRunning, />停止</);
  assert.doesNotMatch(transientWhileRunning, /状态暂不可用/);
  const liveObserver = h.observe();
  liveObserver.onUnavailable();
  assert.equal(liveObserver.isVisible(), true);
});

test("scheduled work pills stay visible after completion and cancellation with concise status labels", async () => {
  const scheduledLink = { ...link, keepCompleted: true };
  const zh = await harness("zh-CN");
  const zhDone = zh.render(summary("completed"), false, [{ id: "worker", projectPath: "D:\\AsterDesk", modelId: "deepseek-v4.1-flash" }], {}, {}, scheduledLink);
  assert.match(zhDone, /assistant-work-pill/);
  assert.match(zhDone, /data-state="returned"/);
  assert.match(zhDone, /lucide-circle-check/);
  assert.match(zhDone, />已完成</);
  assert.doesNotMatch(zhDone, /已完成 · 打开/);
  assert.doesNotMatch(zhDone, />停止</);

  const zhCancelled = zh.render(summary("cancelled"), false, [{ id: "worker" }], {}, {}, scheduledLink);
  assert.match(zhCancelled, /assistant-work-pill/);
  assert.match(zhCancelled, /data-state="cancelled"/);
  assert.match(zhCancelled, /lucide-circle-alert/);
  assert.match(zhCancelled, />已取消</);
  assert.doesNotMatch(zhCancelled, />停止</);

  const en = await harness("en");
  const enDone = en.render(summary("completed"), false, [{ id: "worker" }], {}, {}, scheduledLink);
  assert.match(enDone, />Completed</);
  assert.doesNotMatch(enDone, /Completed · Open/);
  const enCancelled = en.render(summary("cancelled"), false, [{ id: "worker" }], {}, {}, scheduledLink);
  assert.match(enCancelled, />Cancelled</);
});


test("compact cards expose only task summary, status and details entry in every locale", async () => {
  for (const locale of Object.keys(catalogs)) {
    const h = await harness(locale);
    for (const status of ["running", "completed", "cancelled", "interrupted", "failed"]) {
      const html = h.render(summary(status), false, [{ id: "worker", projectPath: "D:\\AsterDesk", modelId: "private-model-id" }]);
      assert.doesNotMatch(html, /private-model-id|assistant-work-meta|assistant-work-inline-action|data-handback/, `${locale}: ${status}`);
      assert.equal((html.match(/<button /g) ?? []).length, 1, `${locale}: ${status}`);
      assert.match(html, /aria-haspopup="dialog"/);
    }
  }
});