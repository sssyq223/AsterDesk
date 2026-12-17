import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  shouldShowAssistantWaitingBubble,
} = await import("../src/features/chat/transcript/assistant-bubbles.ts");

test("AssistantTurn renders each assistant reply message as one cohesive bubble without post-stream paragraph splitting", () => {
  const turnTsx = readFileSync(
    new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(turnTsx, /splitAssistantTurnBubbles|splitAssistantChatBubbles|data-bubble-part/);
  assert.match(turnTsx, /shouldShowAssistantWaitingBubble/);
});

test("shouldShowAssistantWaitingBubble covers initial wait and mid-turn tool pauses without end flicker", () => {
  const msg = (role, content, status = "complete") => ({
    kind: "message",
    message: { id: "m", role, content, status, createdAt: "2026-12-16T00:00:00Z" },
  });
  const activity = { kind: "activity", items: [] };

  // Initial wait before any reply text
  assert.equal(shouldShowAssistantWaitingBubble([], { isActive: true, hasAnchor: false }), true);
  assert.equal(shouldShowAssistantWaitingBubble([activity], { isActive: true, hasAnchor: false }), true);

  // Bubble 1 streaming -> hide dots
  assert.equal(
    shouldShowAssistantWaitingBubble([msg("assistant", "好，我去查一下", "streaming")], {
      isActive: true,
      hasAnchor: true,
    }),
    false,
  );

  // Bubble 1 done + mid-turn tool / thinking / empty next frame -> show dots below bubble 1
  assert.equal(
    shouldShowAssistantWaitingBubble([msg("assistant", "好，我去查一下", "complete"), activity], {
      isActive: true,
      hasAnchor: true,
    }),
    true,
  );
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "", "streaming")],
      { isActive: true, hasAnchor: true },
    ),
    true,
  );

  // Bubble 2 streaming -> hide dots
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "已查到", "streaming")],
      { isActive: true, hasAnchor: true },
    ),
    false,
  );

  // Bubble 2 settled just before agent_end -> no brief flicker
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "已查到，两条信息如下", "complete")],
      { isActive: true, hasAnchor: true },
    ),
    false,
  );

  // In-turn user steering -> show dots until assistant answers
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), msg("user", "顺便查下提醒", "complete")],
      { isActive: true, hasAnchor: true },
    ),
    true,
  );

  // Inactive turn -> never show dots
  assert.equal(shouldShowAssistantWaitingBubble([activity], { isActive: false, hasAnchor: true }), false);
});
