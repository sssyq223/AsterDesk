"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlugin } = require("../main");

async function setup(t, extra = {}) {
  const calls = [], opened = [], tools = new Map();
  const settings = { cliPath: "C:/fixture/workflow.js", nodePath: "C:/fixture/node.exe" };
  const api = {
    app: { getLocale: async () => "en" },
    plugin: { getDataPath: async () => "C:/fixture/state", getSettings: extra.getSettings || (async () => ({ ...settings })) },
    ui: { openPanel: async options => { opened.push(options); if (extra.openError) throw new Error("Panel unavailable"); } },
    commands: { register: async () => {}, unregister: async () => {} },
    agent: { registerTool: async tool => tools.set(tool.name, tool), unregisterTool: async () => {} }
  };
  const runner = { invoke: async request => { calls.push(request); return { ok: true, result: { fixture: true }, exitCode: 0 }; }, stop: async () => {} };
  const plugin = createPlugin(api, { runner, prepareState: extra.prepareState || (async () => {}), now: extra.now });
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  return { plugin, calls, opened, settings, run: (request, context = { mode: "agent", sessionId: "session-A" }) => tools.get("run").execute(request, context), state: () => plugin.onPanelInvoke("slipwing.state") };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const input = { script: "return 42;", allow_input: true, approval_description: "Hover over the search field; do not click or type." };

test("input request automatically opens approval and executes the same invocation exactly once", async t => {
  const s = await setup(t);
  const running = s.run(input);
  await settle();
  assert.equal(s.opened.length, 1);
  const state = await s.state();
  assert.equal(state.awaitingApproval, true);
  assert.equal(state.approval.script, input.script);
  assert.equal(state.approval.sessionId, "session-A");
  assert.equal(state.approval.description, input.approval_description);
  assert.equal(s.calls.length, 0);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: state.approval.id, kind: "input" });
  assert.equal((await running).ok, true);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].script, input.script);
  assert.equal((await s.state()).approval, null);
  await assert.rejects(s.plugin.onPanelInvoke("slipwing.grant", { id: state.approval.id, kind: "input" }));
});

test("background request never opens approval", async t => {
  const s = await setup(t);
  assert.equal((await s.run({ script: "return 0;" })).ok, true);
  assert.equal(s.opened.length, 0);
  assert.equal(s.calls.length, 1);
});

test("input and final permissions remain separate; rejection dispatches nothing", async t => {
  const s = await setup(t);
  const running = s.run({ ...input, allow_final: true });
  await settle();
  const { approval } = await s.state();
  assert.ok(approval);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" });
  assert.equal(s.calls.length, 0);
  assert.equal((await s.state()).approval.finalGranted, false);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: approval.id });
  assert.equal((await running).code, "APPROVAL_DENIED");
  assert.equal(s.calls.length, 0);
});

test("stale approval id cannot approve or reject a later request", async t => {
  const s = await setup(t);
  const first = s.run(input); await settle();
  const old = (await s.state()).approval;
  assert.ok(old);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: old.id }); await first;
  const next = s.run({ ...input, script: "return 43;" }); await settle();
  const current = (await s.state()).approval;
  assert.notEqual(old.id, current.id);
  await assert.rejects(s.plugin.onPanelInvoke("slipwing.grant", { id: old.id, kind: "input" }), /stale|changed|active/i);
  await assert.rejects(s.plugin.onPanelInvoke("slipwing.reject", { id: old.id }), /stale|changed|active/i);
  assert.equal(s.calls.length, 0);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: current.id }); await next;
});

test("Stop and host abort cancel a waiting approval without launching", async t => {
  for (const useAbort of [false, true]) {
    const s = await setup(t), controller = new AbortController();
    const running = s.run(input, { mode: "agent", sessionId: "A", signal: controller.signal });
    await settle(); assert.ok((await s.state()).approval);
    if (useAbort) controller.abort(); else await s.plugin.onPanelInvoke("slipwing.stop");
    assert.equal((await running).ok, false);
    assert.equal(s.calls.length, 0);
    assert.equal((await s.state()).approval, null);
    assert.equal((await s.state()).stopped, true);
  }
});

test("expired approval and changed engine settings cannot dispatch", async t => {
  for (const change of ["clock", "settings"]) {
    let now = 100;
    const s = await setup(t, { now: () => now });
    const running = s.run(input); await settle();
    const { approval } = await s.state(); assert.ok(approval);
    if (change === "clock") {
      now = approval.expiresAt + 1;
      await assert.rejects(s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" }));
      assert.equal((await running).code, "APPROVAL_EXPIRED");
    } else {
      s.settings.cliPath = "C:/different/workflow.js";
      await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" });
      assert.equal((await running).code, "APPROVAL_CHANGED");
    }
    assert.equal(s.calls.length, 0);
  }
});

test("failure to open approval fails closed and clears the pending request", async t => {
  const s = await setup(t, { openError: true });
  const result = await s.run(input);
  assert.equal(result.code, "APPROVAL_UI_FAILED");
  assert.equal((await s.state()).approval, null);
  assert.equal(s.calls.length, 0);
});


test("caller mutation cannot change the approved script or arguments", async t => {
  const s=await setup(t), request={...input,args:{value:"original"}};
  const running=s.run(request); await settle();
  const {approval}=await s.state();
  request.script="return 'changed';"; request.args.value="changed";
  await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"input"});
  assert.equal((await running).ok,true);
  assert.equal(s.calls[0].script,input.script);
  assert.equal(s.calls[0].args.value,"original");
});

test("preparation finishes before approval and its failure never opens a window", async t => {
  const s=await setup(t,{prepareState:async()=>{throw Object.assign(new Error("private state failed"),{code:"STATE_PERMISSIONS"});}});
  assert.equal((await s.run(input)).code,"STATE_PERMISSIONS");
  assert.equal(s.opened.length,0); assert.equal(s.calls.length,0);
});

test("approval wait is charged to the same invocation timeout", async t => {
  let now=100;
  const s=await setup(t,{now:()=>now});
  const running=s.run({...input,timeout_ms:60000});await settle();
  const {approval}=await s.state();now+=12000;
  await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"input"});
  assert.equal((await running).ok,true);assert.equal(s.calls[0].timeoutMs,28000);
});

test("both permissions must be approved before one dispatch", async t => {
  const s=await setup(t), running=s.run({...input,allow_final:true});await settle();
  const {approval}=await s.state();
  await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"final"});assert.equal(s.calls.length,0);
  await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"input"});
  assert.equal((await running).ok,true);assert.equal(s.calls.length,1);
});

test("unload cancels pending decision", async t => {
  const s=await setup(t),running=s.run(input);await settle();
  const {approval}=await s.state();await s.plugin.onUnload();
  assert.equal((await running).ok,false);assert.equal(s.calls.length,0);
  await assert.rejects(s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"input"}));
});

test("server expiry rejects without any panel traffic",async t=>{
  const {ApprovalGate}=require("../approval");let fire,cleared=false;
  const gate=new ApprovalGate({now:()=>10,schedule:fn=>{fire=fn;return 1;},unschedule:()=>{cleared=true;}});
  const pending=gate.wait({request:{allowInput:true,args:{}},key:"key",sessionId:"A",deadline:1000});
  fire();await assert.rejects(pending,error=>error.code==="APPROVAL_EXPIRED");
  assert.equal(gate.snapshot(),null);assert.equal(cleared,true);
});


test("Stop or abort during post-approval settings lookup cannot dispatch", async t => {
  for (const abort of [false,true]) {
    let reads=0, release;
    const controller=new AbortController();
    const s=await setup(t,{getSettings:async()=>{
      if(++reads===2) await new Promise(resolve=>{release=resolve;});
      return {cliPath:"C:/fixture/workflow.js",nodePath:"C:/fixture/node.exe"};
    }});
    const running=s.run(input,{mode:"agent",sessionId:"A",signal:controller.signal});await settle();
    const {approval}=await s.state();await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind:"input"});await settle();
    assert.equal(typeof release,"function");
    if(abort)controller.abort();else await s.plugin.onPanelInvoke("slipwing.stop");
    release();assert.equal((await running).code,"STOPPED");assert.equal(s.calls.length,0);
  }
});

test("insufficient time never flashes an approval window",async t=>{
  const s=await setup(t);assert.equal((await s.run({...input,timeout_ms:1000})).code,"APPROVAL_EXPIRED");
  assert.equal(s.opened.length,0);assert.equal(s.calls.length,0);
});

test("Reject response immediately displays rejection rather than running",async t=>{
  const s=await setup(t),running=s.run(input);await settle();const {approval}=await s.state();
  const state=await s.plugin.onPanelInvoke("slipwing.reject",{id:approval.id});
  assert.equal(state.lastCode,"APPROVAL_DENIED");await running;
});

test("turn-scoped waiver skips confirmation for the rest of the same turn only", async t => {
  const s = await setup(t);
  const turn = { mode: "agent", sessionId: "session-A", turnId: "turn-1" };
  const first = s.run({ ...input, allow_final: true }, turn); await settle();
  const { approval } = await s.state();
  assert.equal(approval.turnScoped, true);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input", rememberTurn: true });
  assert.equal((await first).ok, true);
  assert.equal(s.calls.length, 1);
  assert.ok((await s.state()).turnGrant);
  assert.equal((await s.run({ script: "return 1;", allow_final: true }, turn)).ok, true);
  assert.equal(s.opened.length, 1);
  assert.equal(s.calls.length, 2);
  const nextTurn = s.run(input, { ...turn, turnId: "turn-2" }); await settle();
  assert.equal(s.opened.length, 2);
  const nextApproval = (await s.state()).approval; assert.ok(nextApproval);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: nextApproval.id }); await nextTurn;
  const otherSession = s.run(input, { mode: "agent", sessionId: "session-B", turnId: "turn-1" }); await settle();
  assert.equal(s.opened.length, 3);
  const otherApproval = (await s.state()).approval; assert.ok(otherApproval);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: otherApproval.id }); await otherSession;
  assert.equal(s.calls.length, 2);
});

test("requests without a turn id cannot create or use a turn waiver", async t => {
  const s = await setup(t);
  const running = s.run(input); await settle();
  const { approval } = await s.state();
  assert.equal(approval.turnScoped, false);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input", rememberTurn: true });
  assert.equal((await running).ok, true);
  assert.equal((await s.state()).turnGrant, null);
  const next = s.run(input); await settle();
  assert.ok((await s.state()).approval);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: (await s.state()).approval.id }); await next;
});

test("turn waiver expires after its cap, and can be revoked explicitly", async t => {
  let now = 100;
  const s = await setup(t, { now: () => now });
  const turn = { mode: "agent", sessionId: "A", turnId: "T1" };
  const first = s.run(input, turn); await settle();
  const { approval } = await s.state();
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input", rememberTurn: true });
  await first;
  const grant = (await s.state()).turnGrant; assert.ok(grant);
  await s.plugin.onPanelInvoke("slipwing.revokeTurnGrant");
  assert.equal((await s.state()).turnGrant, null);
  const second = s.run(input, turn); await settle();
  const secondApproval = (await s.state()).approval; assert.ok(secondApproval);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: secondApproval.id, kind: "input", rememberTurn: true });
  await second;
  now = (await s.state()).turnGrant.expiresAt;
  const third = s.run(input, turn); await settle();
  assert.equal((await s.state()).turnGrant, null);
  const thirdApproval = (await s.state()).approval; assert.ok(thirdApproval);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: thirdApproval.id }); await third;
});

test("Stop revokes the turn waiver and Start does not restore it", async t => {
  const s = await setup(t);
  const turn = { mode: "agent", sessionId: "A", turnId: "T1" };
  const first = s.run(input, turn); await settle();
  const { approval } = await s.state();
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input", rememberTurn: true });
  await first;
  assert.ok((await s.state()).turnGrant);
  await s.plugin.onPanelInvoke("slipwing.stop");
  assert.equal((await s.state()).turnGrant, null);
  await s.plugin.onPanelInvoke("slipwing.start");
  assert.equal((await s.state()).turnGrant, null);
  const next = s.run(input, turn); await settle();
  assert.ok((await s.state()).approval);
  await s.plugin.onPanelInvoke("slipwing.reject", { id: (await s.state()).approval.id }); await next;
});
