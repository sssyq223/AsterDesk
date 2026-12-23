import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  buildConversationMinimapMarkers,
  shouldRenderConversationMinimap,
} from "../src/lib/conversation-minimap.ts";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { conversationMinimapPage } = await import("../src/lib/conversation-minimap-page.ts");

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

test("a short first page retains its route to later messages", () => {
  assert.equal(shouldRenderConversationMinimap({ markerCount: 1, overflows: false, hasEarlier: false, hasLater: true }), true);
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

test("outline pages replace ten complete turns instead of accumulating markers", () => {
  const markers = buildConversationMinimapMarkers(Array.from({ length: 25 }, (_, i) => [
    message(`u${i}`, "user", `Question ${i}`),
    message(`a${i}`, "assistant", `Answer ${i}`),
  ]).flat());
  const latest = conversationMinimapPage(markers, null);
  assert.equal(latest.markers.length, 20);
  assert.equal(latest.markers[0].id, "u15");
  const previous = conversationMinimapPage(markers, latest.markers[0].id);
  assert.equal(previous.markers.length, 20);
  assert.equal(previous.markers[0].id, "u5");
  assert.equal(previous.nextEndId, null);
  const first = conversationMinimapPage(markers, previous.markers[0].id);
  assert.deepEqual(first.markers.map(marker => marker.id), markers.slice(0, 10).map(marker => marker.id));
  assert.equal(first.nextEndId, "u15");
  assert.deepEqual(conversationMinimapPage(markers, first.nextEndId).markers, previous.markers);
});

test("a requested page waits for prepended history and ignores a newer streaming tail", () => {
  const markers = buildConversationMinimapMarkers([message("u1", "user", "One"), message("a1", "assistant", "Answer")]);
  assert.deepEqual(conversationMinimapPage(markers, "u1").markers, markers);
  const loaded = Array.from({ length: 25 }, (_, index) => ({ id: `loaded-${index}`, role: "user", preview: "" }));
  assert.deepEqual(conversationMinimapPage(loaded, "loaded-0").markers, loaded.slice(0, 10));
  const older = { id: "u0", role: "user", preview: "Older" };
  const prepended = [older, ...markers];
  assert.deepEqual(conversationMinimapPage(prepended, "u1").markers, [older]);
  assert.deepEqual(conversationMinimapPage([...prepended, { id: "u2", role: "user", preview: "New" }], "u1").markers, [older]);
  assert.deepEqual(conversationMinimapPage(markers, "deleted").markers, markers);
  assert.deepEqual(conversationMinimapPage([], null).markers, []);
});
