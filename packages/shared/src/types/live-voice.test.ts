import { describe, expect, it } from "vitest";
import { validateLiveVoiceSettings } from "./live-voice.js";

describe("validateLiveVoiceSettings", () => {
  it("accepts supported bindings and preserves an explicit selection", () => {
    const value = validateLiveVoiceSettings({
      enabled: true,
      selectedBindingId: "gemini-primary",
      bindings: [
        { id: "codex-primary", adapterId: "codex-live", providerId: "codex", voice: "cove" },
        { id: "gemini-primary", adapterId: "gemini-live", providerId: "google", modelId: "gemini-live", voice: "Kore" },
        { id: "realtime-primary", adapterId: "openai-realtime", providerId: "custom", modelId: "realtime", voice: "marin", wireProfile: "realtime-ga" },
      ],
    });

    expect(value.enabled).toBe(true);
    expect(value.selectedBindingId).toBe("gemini-primary");
    expect(value.bindings).toHaveLength(3);
  });

  it("rejects unknown fields and selections that do not reference a binding", () => {
    expect(() => validateLiveVoiceSettings({ enabled: false, bindings: [], unexpected: true })).toThrow();
    expect(() => validateLiveVoiceSettings({ enabled: false, selectedBindingId: "missing", bindings: [] })).toThrow();
  });
});
