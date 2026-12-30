import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client.js";

const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp", mode: "lan" })
  .match(/<script>([\s\S]*)<\/script>/)![1];

function section(start: string, end: string): string {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first + start.length);
  expect(first).toBeGreaterThanOrEqual(0);
  expect(last).toBeGreaterThan(first);
  return script.slice(first, last);
}

describe("mobile expired interaction yielding and live session sync", () => {
  it("yields expired head cards to queued active cards and allows dismissing a lone expired card", () => {
    let rendered: any = null;
    let headerSyncs = 0;
    const root: any = { hidden: true };
    const api = new Function(
      "AsterDeskSidebar",
      "root",
      "onHeader",
      `
      let currentSession = 's1', currentSessionMeta = { id: 's1', personalAssistant: true }, ws = { readyState: 1 };
      const WebSocket = { OPEN: 1 };
      let pendingInteractions = [];
      const resolvingInteractions = new Set();
      const $ = () => root;
      const syncComposerInset = () => {};
      const syncHeaderState = () => onHeader();
      const showToast = () => {};
      const call = async () => ({});
      const sendSocket = async () => {};
      const renderChatView = () => ({});
      const chatView = () => ({});
      const document = { createElement: () => ({ append() {}, appendChild() {}, dataset: {} }) };
      ${section("function interactionKey(", "function renderSubmitControl(")}
      return {
        enqueue: (type, req) => enqueueInteraction(type, req),
        remove: removeInteraction,
        render: () => renderInteractions(),
        tick: () => tickInteractions(),
        list: () => pendingInteractions,
      };
      `,
    )({ renderInteractions: (_: unknown, props: any) => { rendered = props; } }, root, () => { headerSyncs += 1; });

    const past = new Date(Date.now() - 10_000).toISOString();
    const soon = new Date(Date.now() + 30_000).toISOString();
    const later = new Date(Date.now() + 60_000).toISOString();

    // Expired head immediately yields when a valid card is enqueued.
    api.enqueue("approval", { id: "a-expired", sessionId: "s1", expiresAt: past });
    expect(rendered.item?.request.id).toBe("a-expired");
    expect(rendered.queued).toBe(0);

    api.enqueue("input", { id: "q-active", sessionId: "s1", expiresAt: past, questions: [] });
    expect(rendered.item?.request.id).toBe("q-active");
    expect(rendered.queued).toBe(0);
    expect(api.list().map((item: any) => item.request.id)).toEqual(["q-active"]);

    // An old Host may supply a synthetic deadline for a still-open input.
    api.tick();
    expect(api.list().map((item: { key: string }) => item.key)).toEqual(["input:q-active"]);
    api.enqueue("approval", { id: "a-second", sessionId: "s1", expiresAt: later });
    expect(rendered.item?.request.id).toBe("q-active");
    expect(rendered.queued).toBe(1);
    api.tick();
    expect(rendered.item?.request.id).toBe("q-active");
    api.remove("input", "q-active");
    api.enqueue("approval", { id: "a-next", sessionId: "s1", expiresAt: soon });
    api.list()[0].request.expiresAt = past;
    api.tick();
    expect(rendered.item?.request.id).toBe("a-next");
    expect(rendered.queued).toBe(0);

    // A lone expired card stays visible until dismissed, then hides the interaction stack.
    api.list()[0].request.expiresAt = past;
    const beforeSyncs = headerSyncs;
    api.tick();
    expect(headerSyncs).toBeGreaterThan(beforeSyncs);
    rendered.dismiss();
    expect(rendered.item).toBeNull();
    expect(root.hidden).toBe(true);
    expect(api.list()).toEqual([]);
  });

  it("updates currentSessionMeta and composer controls on live session.changed events", () => {
    let composerRenders = 0;
    const titleNode = { textContent: "Old title" };
    const api = new Function(
      "titleNode",
      "onRenderComposer",
      `
      let currentSession = 's1';
      let currentSessionMeta = { id: 's1', title: 'Old title', providerId: 'p1', modelId: 'old-model', thinkingLevel: 'off' };
      let sessions = [{ ...currentSessionMeta }];
      const pendingSessionConfigurations = new Map();
      const selectedSessionSync = { revision: 0, lastEventAt: 0 };
      const $ = (sel) => sel === '#sessionTitle' ? titleNode : null;
      const renderComposerControls = () => onRenderComposer();
      const refresh = () => {};
      const applySessionActivity = () => {};
      const applyQueuedTurns = () => {};
      const applyRemoteContextUsage = () => {};
      const renderContext = () => {};
      const applyProviderReconnect = () => {};
      const syncCompactionProgress = () => false;
      const scheduleTranscriptRender = () => {};
      const renderTranscript = () => {};
      const enqueueInteraction = () => {};
      const removeInteraction = () => {};
      const updateQueuedTurn = () => {};
      const clearPrediction = () => {};
      const removeQueuedTurn = () => {};
      const beginSubmittedReading = () => {};
      const startTimer = () => {};
      const finishTimer = () => {};
      const requestPrediction = () => {};
      const startCompaction = () => {};
      const finishCompaction = () => {};
      const clearProviderReconnectOnOutput = () => {};
      const trackVisibleTurnBoundary = () => {};
      const applyMessageEvent = () => {};
      let activeTurnId = null, turnState = { active: false, startedAt: 0 }, transcript = new Map(), ws = null, sessionSelection = 1;
      const call = async () => ({});
      const envelopeTime = () => Date.now();
      ${section("function handleSessionEvent(", "let transcriptRenderPending=")}
      return {
        handle: (env) => handleSessionEvent(env),
        state: () => ({ currentSessionMeta, sessions }),
        setPending: (cfg) => pendingSessionConfigurations.set('s1', cfg),
      };
      `,
    )(titleNode, () => { composerRenders += 1; });

    api.handle({
      scope: "session",
      sessionId: "s1",
      kind: "session.changed",
      payload: {
        session: {
          id: "s1",
          title: "Renamed from desktop",
          providerId: "p2",
          modelId: "global:hy4flash-free",
          thinkingLevel: "low",
        },
      },
    });
    expect(composerRenders).toBe(1);
    expect(api.state().currentSessionMeta).toMatchObject({
      providerId: "p2",
      modelId: "global:hy4flash-free",
      thinkingLevel: "low",
      title: "Renamed from desktop",
    });
    expect(api.state().sessions[0].modelId).toBe("global:hy4flash-free");
    expect(titleNode.textContent).toBe("Renamed from desktop");

    // In-flight local mobile overrides still win until settled.
    api.setPending({ thinkingLevel: "high" });
    api.handle({
      scope: "session",
      sessionId: "s1",
      kind: "session.changed",
      payload: { session: { id: "s1", modelId: "global:hy4flash-free", thinkingLevel: "low" } },
    });
    expect(api.state().currentSessionMeta.thinkingLevel).toBe("high");
  });
});
