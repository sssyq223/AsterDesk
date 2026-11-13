import type { AgentEventEnvelope } from "@asterdesk/shared";

type Sample = Record<string, string | number | boolean | undefined>;
type Sink = (sample: Sample) => void;
const OPERATIONS = new Set(["asterdesk/session/get", "asterdesk/session/list", "asterdesk/session/delete", "asterdesk/agent/prompt", "asterdesk/agent/steer", "asterdesk/agent/stop", "asterdesk/agent/queue/push", "asterdesk/composer/pasteFiles"]);
let sink: Sink | undefined;
let nextId = 0;
const pending = new Map<number, { operation: string; started: number; sessionId?: string }>();
const outputSeen = new Set<string>();

export type SwitchTrace = { id: number; sessionId: string; started: number; owner: Sink };
let switchTrace: SwitchTrace | undefined;
const switchFrames = new Set<number>();
let switchRecords = 0;

export function currentSwitchTrace(): SwitchTrace | undefined {
  const trace = switchTrace;
  return trace && trace.owner === sink && performance.now() - trace.started < 10000
    ? trace : undefined;
}

/** Fixed stage names are validated again by main; never pass content or URLs. */
export function recordSwitchStage(trace: SwitchTrace | undefined, stage: string, fields: Sample = {}): void {
  if (!trace || trace.owner !== sink || switchRecords >= 120) return;
  switchRecords++;
  trace.owner({ ...fields, event: "switch", stage, traceId: trace.id, sessionId: trace.sessionId,
    elapsedMs: performance.now() - trace.started });
}

export function beginSessionSwitch(sessionId: string): SwitchTrace | undefined {
  if (!sink) return undefined;
  for (const frame of switchFrames) cancelAnimationFrame(frame);
  switchFrames.clear();
  switchRecords = 0;
  switchTrace = { id: ++nextId, sessionId, started: performance.now(), owner: sink };
  recordSwitchStage(switchTrace, "select-start");
  return switchTrace;
}

/** Two frame boundaries are a paint opportunity, not proof of guest pixels. */
export function recordSwitchFrames(trace: SwitchTrace | undefined, stage: string): void {
  if (!trace || trace !== currentSwitchTrace()) return;
  const start = performance.now();
  const schedule = (callback: () => void) => {
    const frame = requestAnimationFrame(() => { switchFrames.delete(frame); callback(); });
    switchFrames.add(frame);
  };
  schedule(() => schedule(() => {
    if (trace === currentSwitchTrace()) recordSwitchStage(trace, stage, { durationMs: performance.now() - start });
  }));
}

export function recordPerformanceAgentEvent(envelope: AgentEventEnvelope): void {
  if (!sink || envelope.parentToolCallId) return;
  const { event, sessionId } = envelope;
  let runtimeEvent: string = event.type;
  if (event.type === "turn_start" || event.type === "agent_end") outputSeen.delete(sessionId);
  if (event.type === "message_update") {
    if (outputSeen.has(sessionId) || !(event.deltaText || event.deltaThinking || event.message.content || event.message.thinking)) return;
    if (outputSeen.size >= 64) outputSeen.delete(outputSeen.values().next().value!);
    outputSeen.add(sessionId); runtimeEvent = "first-output";
  } else if (!["agent_start", "agent_end", "turn_start", "turn_end", "tool_start", "tool_end", "user_message_persisted"].includes(event.type)) return;
  sink({ event: "runtime", sessionId, runtimeEvent });
}

/** The request path is unchanged; diagnostics never await or inspect payloads. */
export function beginPerformanceRpc(operation: string, input?: unknown): ((ok: boolean) => void) | undefined {
  const owner = sink;
  if (!owner || !OPERATIONS.has(operation) || pending.size >= 128) return undefined;
  const id = ++nextId;
  const started = performance.now();
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const candidate = typeof input === "string" ? input : value.sessionId ?? value.id;
  const sessionId = typeof candidate === "string" && /^[a-f0-9-]{36}$/i.test(candidate) ? candidate : undefined;
  pending.set(id, { operation, started, sessionId });
  owner({ event: "rpc-start", operation, id, sessionId });
  return ok => {
    pending.delete(id);
    if (sink === owner) owner({ event: "rpc-end", operation, id, sessionId, ok, durationMs: performance.now() - started });
  };
}

export type PerformanceSnapshot = {
  sessionId?: string; selectingSessionId?: string; phase?: string; running: boolean;
  messages: number; retainedPanes: number; retainedMessages: number; readingViews: number;
  runningSessions: number; lastRole?: string; lastStatus?: string; lastContentChars: number;
  activityAgeMs: number; retryAttempt: number;
};

/** No layout/style reads, frame loop, text capture, network requests or store writes. */
export function installPerformanceDiagnostics(
  read: () => PerformanceSnapshot,
  send: (rows: Sample[]) => Promise<unknown>,
): () => void {
  const rendererId = crypto.randomUUID();
  const started = performance.now();
  let queue: Sample[] = [];
  let dropped = 0;
  let busy = false;
  let stopped = false;
  let lastState = "";
  let lastTick = performance.now();
  let loopMaxMs = 0;
  let longTasks = 0, longTaskMaxMs = 0, longTaskTotalMs = 0;
  let inputCount = 0, inputMaxMs = 0;
  let lastInputRecord = -Infinity;
  let lastSend = -Infinity;
  const frames = new Set<number>();
  const record: Sink = row => {
    if (stopped) return;
    if (queue.length >= 256) { dropped++; return; }
    queue.push({ ...row, rendererId, at: Date.now(), uptimeMs: performance.now() - started });
  };
  sink = record;
  const flush = () => {
    // One outstanding diagnostic RPC, even if the main process stops replying.
    if (busy || !queue.length) return;
    busy = true;
    const rows = queue.splice(0, 64);
    void Promise.resolve().then(() => send(rows)).then(accepted => {
      if (accepted === false) dropped += rows.length;
    }).catch(() => { dropped += rows.length; }).finally(() => { busy = false; });
  };
  const context = () => ({ ...read(), visible: document.visibilityState === "visible", focused: document.hasFocus() });
  record({ event: "start", ...context() });
  let observer: PerformanceObserver | undefined;
  try {
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        longTasks++; longTaskTotalMs += entry.duration; longTaskMaxMs = Math.max(longTaskMaxMs, entry.duration);
        const trace = currentSwitchTrace();
        if (trace && entry.startTime >= trace.started) recordSwitchStage(trace, "renderer-longtask", {
          durationMs: entry.duration, offsetMs: entry.startTime - trace.started,
        });
      }
    });
    observer.observe({ type: "longtask", buffered: false });
  } catch { /* Unsupported browsers still report heartbeat and input delay. */ }
  const input = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    const inComposer = !!event.target.closest(".composer-input");
    const inSidebar = !!event.target.closest("[data-sidebar-session-row]");
    const sendButton = !!event.target.closest(".send-btn:not(:disabled)");
    if (!inComposer && !inSidebar && !sendButton) return;
    const now = performance.now();
    const keyboard = event instanceof KeyboardEvent ? event : undefined;
    if ((event.type === "click" && sendButton || keyboard?.key === "Enter" && !keyboard.shiftKey && !keyboard.isComposing && inComposer) && now - lastSend > 100) {
      lastSend = now;
      record({ event: "send-attempt", ...context(), inputKind: event.type });
      flush();
    }
    // Aggregate input queue delay; never record keys, clipboard or editor text.
    inputCount++;
    const timestamp = event.timeStamp > 1e12 ? event.timeStamp - performance.timeOrigin : event.timeStamp;
    const delay = Math.max(0, now - timestamp);
    inputMaxMs = Math.max(inputMaxMs, delay);
    if (delay >= 100 && now - lastInputRecord > 1000) {
      lastInputRecord = now;
      record({ event: "input", durationMs: delay, inputKind: event.type, ...context() });
    }
    // One pending frame is enough to measure feedback latency without a frame loop.
    if (document.visibilityState === "visible" && frames.size === 0) {
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        inputMaxMs = Math.max(inputMaxMs, performance.now() - now + delay);
      });
      frames.add(frame);
    }
  };
  for (const event of ["keydown", "pointerdown", "click"]) document.addEventListener(event, input, { capture: true, passive: true });
  const changedVisibility = () => { lastTick = performance.now(); record({ event: "state", ...context() }); flush(); };
  document.addEventListener("visibilitychange", changedVisibility);
  const heartbeat = window.setInterval(() => {
    const now = performance.now();
    if (document.visibilityState === "visible") loopMaxMs = Math.max(loopMaxMs, now - lastTick - 1000);
    lastTick = now;
    const state = context();
    const signature = JSON.stringify([state.sessionId, state.selectingSessionId, state.phase, state.running, state.lastRole, state.lastStatus]);
    if (signature !== lastState) { lastState = signature; record({ event: "state", ...state }); }
  }, 1000);
  const sample = window.setInterval(() => {
    const now = performance.now();
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    record({ event: "sample", ...context(), heapBytes: memory?.usedJSHeapSize, heapLimitBytes: memory?.jsHeapSizeLimit,
      loopMaxMs: Math.max(0, loopMaxMs), longTasks, longTaskMaxMs, longTaskTotalMs, inputCount, inputMaxMs,
      pendingRpc: pending.size, oldestRpcMs: Math.max(0, ...[...pending.values()].map(p => now - p.started)), dropped,
      mountedRows: document.querySelectorAll("[data-message-id]").length,
      markers: document.querySelectorAll(".minimap-rail button").length });
    // Bounded list of outstanding calls makes an unfinished request observable.
    for (const [id, request] of [...pending].slice(0, 8)) record({ event: "rpc-pending", id, operation: request.operation, sessionId: request.sessionId, durationMs: now - request.started });
    longTasks = longTaskMaxMs = longTaskTotalMs = inputCount = inputMaxMs = loopMaxMs = 0;
    flush();
  }, 15000);
  const flushing = window.setInterval(flush, 5000);
  const stop = () => {
    if (stopped) return;
    record({ event: "stop" }); flush(); stopped = true;
    if (sink === record) {
      sink = undefined; pending.clear(); outputSeen.clear(); switchTrace = undefined;
      for (const frame of switchFrames) cancelAnimationFrame(frame);
      switchFrames.clear();
    }
    window.clearInterval(heartbeat); window.clearInterval(sample); window.clearInterval(flushing);
    observer?.disconnect(); for (const frame of frames) cancelAnimationFrame(frame);
    for (const event of ["keydown", "pointerdown", "click"]) document.removeEventListener(event, input, true);
    document.removeEventListener("visibilitychange", changedVisibility);
    window.removeEventListener("pagehide", stop);
    queue = [];
  };
  window.addEventListener("pagehide", stop);
  return stop;
}
