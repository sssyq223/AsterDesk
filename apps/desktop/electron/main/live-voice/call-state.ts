import { randomUUID } from "node:crypto";
import type { LiveBinding, LiveCallView, LivePhase, LivePrepareRequest } from "@asterdesk/shared";
import type { LivePcmBridge } from "./audio-port";
import type { LiveAdapter } from "./types";

export type LiveOwner = {
  webContentsId: number;
  frameProcessId: number;
  frameRoutingId: number;
  url: string;
};

export type Slot = {
  callId: string;
  requestId: string;
  requestedBindingId: string;
  owner: LiveOwner;
  binding: LiveBinding | null;
  settingsRevision: number;
  phase: LivePhase;
  revision: number;
  abort: AbortController;
  desiredMuted: boolean;
  muted: boolean;
  captureEpoch: number;
  playbackEpoch: number;
  microphoneActive: boolean;
  mediaRelease: "pending" | "confirmed" | "unconfirmed";
  mediaReleased: Promise<void>;
  resolveMediaReleased: (() => void) | null;
  connectedAt?: string;
  playbackBlocked?: boolean;
  userSpeaking: boolean;
  assistantSpeaking: boolean;
  error?: { code: string; stage?: string; retriable: boolean };
  notice?: { code: string; retriable: boolean };
  adapter: LiveAdapter | null;
  bridge: LivePcmBridge | null;
  releaseMicrophone: (() => void) | null;
  releaseBackgroundLease: (() => void) | null;
  heartbeatAt: number;
  maxDurationTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setTimeout>;
  reservationTimer?: ReturnType<typeof setTimeout>;
  connectPromise?: Promise<{ answerSdp?: string; revision: number }>;
  connectFingerprint?: string;
  ending?: Promise<void>;
  delegationInstructions: Map<string, string>;
  pendingControls: Map<string, { timer: ReturnType<typeof setTimeout> }>;
  transcriptLengths: Map<string, number>;
};

export function createCallSlot(owner: LiveOwner, request: LivePrepareRequest, now: () => number): Slot {
  let resolveMediaReleased: (() => void) | null = null;
  const mediaReleased = new Promise<void>((resolve) => { resolveMediaReleased = resolve; });
  return {
    callId: randomUUID(),
    requestId: request.requestId,
    requestedBindingId: request.bindingId,
    owner: { ...owner },
    binding: null,
    settingsRevision: request.expectedSettingsRevision,
    phase: "preparing",
    revision: 0,
    abort: new AbortController(),
    desiredMuted: request.initialMuted,
    muted: true,
    captureEpoch: 0,
    playbackEpoch: 0,
    microphoneActive: false,
    mediaRelease: "confirmed",
    mediaReleased,
    resolveMediaReleased,
    userSpeaking: false,
    assistantSpeaking: false,
    adapter: null,
    bridge: null,
    releaseMicrophone: null,
    releaseBackgroundLease: null,
    heartbeatAt: now(),
    delegationInstructions: new Map(),
    pendingControls: new Map(),
    transcriptLengths: new Map(),
  };
}

export function transition(slot: Slot, next: LivePhase): void {
  const allowed: Record<LivePhase, readonly LivePhase[]> = {
    idle: ["preparing"],
    preparing: ["acquiring-mic", "closing", "failed"],
    "acquiring-mic": ["negotiating", "connecting", "closing", "failed"],
    negotiating: ["connecting", "closing", "failed"],
    connecting: ["connected", "closing", "failed"],
    connected: ["reconnecting", "closing", "failed"],
    reconnecting: ["connected", "closing", "failed"],
    closing: ["ended", "failed"],
    ended: [],
    failed: [],
  };
  if (slot.phase !== next && !allowed[slot.phase].includes(next)) {
    throw Object.assign(new Error("Live call state transition is invalid"), { errorCode: "LIVE_PROTOCOL_ERROR" });
  }
  slot.phase = next;
}

export function toCallView(slot: Slot): LiveCallView {
  return {
    callId: slot.callId,
    revision: slot.revision,
    bindingId: slot.binding?.id ?? "",
    adapterId: slot.binding?.adapterId ?? "codex-live",
    phase: slot.phase,
    muted: slot.muted,
    microphoneActive: slot.microphoneActive,
    userSpeaking: slot.userSpeaking,
    assistantSpeaking: slot.assistantSpeaking,
    ...(slot.connectedAt ? { connectedAt: slot.connectedAt } : {}),
    ...(slot.playbackBlocked !== undefined ? { playbackBlocked: slot.playbackBlocked } : {}),
    mediaRelease: slot.mediaRelease,
    ...(slot.error ? { error: slot.error } : {}),
    ...(slot.notice ? { notice: slot.notice } : {}),
  };
}
