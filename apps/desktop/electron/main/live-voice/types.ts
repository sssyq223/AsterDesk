import type { LiveBinding, LiveEndReason, LivePlaybackCursor, LiveRealtimeWireProfile } from "@asterdesk/shared";
import type { ProviderPublic } from "@asterdesk/shared";
import type { ModelAuth } from "@earendil-works/pi-ai";
import type { LiveWireEvent } from "@asterdesk/voice-runtime/live";

export type LiveResolvedProvider = {
  provider: ProviderPublic;
  secret?: string;
};

export type LiveResolvedAuth =
  | { kind: "codex-oauth"; accessToken: string; accountId: string }
  | { kind: "api-key"; apiKey: string; baseUrl: string };

export type LiveAdapterContext = {
  callId: string;
  binding: Readonly<LiveBinding>;
  provider: ProviderPublic;
  auth: LiveResolvedAuth;
  assistantContext?: string;
  signal: AbortSignal;
  onEvent: (event: LiveWireEvent) => void;
};

export type { LivePlaybackCursor } from "@asterdesk/shared";

export type LiveAdapter = {
  readonly adapterId: LiveBinding["adapterId"];
  readonly mediaKind: "webrtc" | "pcm";
  connect(input?: { offerSdp?: string }): Promise<{ answerSdp?: string }>;
  sendInputPcm?(bytes: Uint8Array): void;
  setInputMuted?(muted: boolean): Promise<void>;
  interrupt?(cursors?: LivePlaybackCursor[]): Promise<void>;
  rejectDelegation?(input: { callId: string; delegationId: string }): Promise<void>;
  close(reason: LiveEndReason): Promise<void>;
};

export type LiveAdapterFactory = (context: LiveAdapterContext) => LiveAdapter;

export type LiveProviderDescriptor = {
  auth: LiveResolvedAuth;
  provider: ProviderPublic;
};

export type CodexModelAuth = ModelAuth;
export type LiveBindingProfile = LiveRealtimeWireProfile;
