import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  buildConversationMinimapMarkers,
  shouldRenderConversationMinimap,
} from "../src/lib/conversation-minimap.ts";

function message(id, role, content) {
  return {
    id,
    role,
    content,
    createdAt: "2026-07-28T00:00:00.000Z",
  };
}

test("keeps the outline available while earlier history is outside the mounted window", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 0,
      overflows: false,
      hasEarlier: true,
    }),
    true,
  );
});

test("keeps the completed one-page outline hidden", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 4,
      overflows: false,
      hasEarlier: false,
    }),
    false,
  );
});

test("shows a completed outline only with enough markers and overflow", () => {
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 2,
      overflows: true,
      hasEarlier: false,
    }),
    true,
  );
  assert.equal(
    shouldRenderConversationMinimap({
      markerCount: 1,
      overflows: true,
      hasEarlier: false,
    }),
    false,
  );
});

test("uses one assistant marker for all response fragments in a user turn", () => {
  const markers = buildConversationMinimapMarkers([
    message("user-1", "user", "First question"),
    message("assistant-1a", "assistant", "First sentence."),
    message("tool-1", "tool", "tool output"),
    message("assistant-1b", "assistant", "Second sentence."),
    message("user-2", "user", "Second question"),
    message("assistant-2", "assistant", "Second response."),
  ]);

  assert.deepEqual(
    markers.map(({ id, role }) => ({ id, role })),
    [
      { id: "user-1", role: "user" },
      { id: "assistant-1a", role: "assistant" },
      { id: "user-2", role: "user" },
      { id: "assistant-2", role: "assistant" },
    ],
  );
  assert.equal(markers[1].preview, "First sentence.\n\nSecond sentence.");
});

test("steering stays in the transcript without adding markers or splitting the response", () => {
  const messages = [message("user-1", "user", "First question")];
  messages.push({ ...message("early-guidance", "user", "Before response"), steering: true });
  messages.push(message("assistant-1", "assistant", "Beginning"));
  for (let i = 0; i < 35; i++) {
    messages.push({ ...message(`guidance-${i}`, "user", "Additional guidance"), steering: true });
    messages.push(message(`fragment-${i}`, "assistant", "Continued"));
  }
  messages.push(message("user-2", "user", "Next question"));
  messages.push(message("assistant-2", "assistant", "Next response"));
  const markers = buildConversationMinimapMarkers(messages);
  assert.deepEqual(markers.map(marker => marker.id), ["user-1", "assistant-1", "user-2", "assistant-2"]);
  assert.ok(markers[1].preview.startsWith("Beginning\n\nContinued"));
  assert.ok(!markers.some(marker => marker.preview.includes("guidance")));
  assert.equal(messages.filter(message => message.steering).length, 36);
});

test("starts the assistant marker at the first contentful response fragment", () => {
  const markers = buildConversationMinimapMarkers([
    message("user-1", "user", "Question"),
    { ...message("thinking", "assistant", ""), thinking: "Reasoning" },
    message("tool-1", "tool", "tool output"),
    message("answer", "assistant", "Final answer"),
  ]);

  assert.deepEqual(markers.map((marker) => marker.id), ["user-1", "answer"]);
});

test("caps the combined assistant preview", () => {
  const markers = buildConversationMinimapMarkers([
    message("user-1", "user", "Question"),
    message("assistant-1a", "assistant", "a".repeat(200)),
    message("assistant-1b", "assistant", "b".repeat(200)),
  ]);

  assert.equal(
    markers[1].preview.length,
    CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  );
});
