import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";
import i18n from "i18next";
import { catalogs } from "@asterdesk/i18n";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@asterdesk/shared");
const { api } = await import("../src/lib/api.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { createInteractivePromptNotifier } = await import("../src/stores/runtime/notification-runtime.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { observeNativeNotificationResolution } = await import("../electron/main/native-notification-resolution.ts");
const { createNativeNotificationDelivery } = await import("../electron/main/native-notification-delivery.ts");

test("background requests deduplicate, preserve failed answers and retire successful approvals by request identity", async () => {
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const handles = [], resolutions = [];
  const delivery = createNativeNotificationDelivery({
    supported: () => true, allowed: () => true,
    create: options => {
      const handle = Object.assign(new EventEmitter(), {
        options, show() { this.emit("show"); },
        close() { this.closed = true; this.emit("close"); },
      });
      handles.push(handle);
      return handle;
    }, activate: () => {}, log: () => {},
  });
  const original = api.showNativeNotification;
  api.showNativeNotification = delivery.show;
  try {
    const state = {
      activeSessionId: "viewed", sessions: [{ id: "background", title: "Work" }],
      runningSessions: {}, retainedTranscripts: {}, sessionHistory: {}, pendingPermissions: {}, pendingAsks: {}, agentStatuses: {}, latestTurnResults: {},
      planCheckpoints: {}, planningStates: {}, pendingPlans: {},
      restorePendingPlan: async () => {}, refreshSessions: async () => {},
    };
    const get = () => state;
    const slice = createEventsSlice({
      get, set: update => Object.assign(state, typeof update === "function" ? update(state) : update),
      runtime: { cacheBackgroundTranscriptEvent: () => {}, nextPlanSyncGeneration: () => 1 },
      withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
      notifyInteractivePrompt: createInteractivePromptNotifier(get),
    });
    const request = id => ({ sessionId: "background", ts: 1, event: {
      type: "tool_permission_request", request: {
        requestId: id, sessionId: "background", toolCallId: id, toolName: "Bash",
      },
    } });
    slice.handleAgentEvent(request("approval"));
    slice.handleAgentEvent(request("approval"));
    slice.handleAgentEvent(request("other"));
    assert.equal(state.pendingPermissions.background.length, 2);
    assert.equal(handles.length, 2, "replayed requests share native identity and sound");
    assert.equal(handles[0].options.id, "approval");

    let fail = true;
    const host = { call: async (method, input) => {
      assert.equal(method, "permissions.resolve");
      resolutions.push(input);
      if (fail) throw new Error("host unavailable");
      return { ok: true };
    } };
    const handlers = new Map();
    registerAgentIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, async (...args) => {
        const result = await handler(...args);
        observeNativeNotificationResolution(channel, args, result, delivery.dismissInteractive);
        return result;
      }) },
      getHost: () => host, getSidecar: () => null, getAgentHostBridge: () => null,
      logger: { app: () => {} },
    });
    const answer = () => handlers.get(IPC.invoke.toolResolvePermission)({ requestId: "approval", decision: "allow-once" });
    await assert.rejects(answer, /host unavailable/);
    assert.equal(handles[0].closed, undefined);
    fail = false;
    assert.deepEqual(await answer(), { ok: true });
    assert.equal(handles[0].closed, true);
    assert.equal(handles[1].closed, undefined);
    slice.handleAgentEvent(request("approval"));
    assert.equal(handles.length, 2, "a late request replay cannot restore an answered banner");
    assert.deepEqual(resolutions.at(-1), { requestId: "approval", decision: "allow-once" });
    slice.handleAgentEvent({ sessionId: "background", ts: 2, event: {
      type: "asktool_request", request: { requestId: "question", sessionId: "background", questions: [{ question: "Which folder?" }] },
    } });
    assert.equal(handles[2].options.id, "question");
    observeNativeNotificationResolution(IPC.invoke.askToolResolve, [{ requestId: "question" }], { ok: true }, delivery.dismissInteractive);
    assert.equal(handles[2].closed, true);
    slice.handleAgentEvent({ sessionId: "background", ts: 3, event: {
      type: "planning_state", state: "awaiting_approval", proposalId: "plan", kind: "implementation",
    } });
    assert.equal(handles[3].options.id, "plan");
    observeNativeNotificationResolution(IPC.invoke.plansResolve, [{ proposalId: "plan" }], { ok: true }, delivery.dismissInteractive);
    assert.equal(handles[3].closed, true);
  } finally {
    api.showNativeNotification = original;
  }
});
