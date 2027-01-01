import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries, assistantTurnContent, assistantTurnMessages, assistantTurnUsage } = await import("../src/lib/assistant-turns.ts");
const { applyMessageUpdate, contextCompactionMark } = await import("@asterdesk/shared");
const { projectTurnProcess } = await import("../src/lib/turn-process.ts");
const { selectTranscriptSearchPart } = await import("../src/lib/transcript-search-highlight.ts");

const intro = "INTRO_PARAGRAPH 🧭";
const middle = "INTERMEDIATE_PARAGRAPH";
const final = "FINAL_PARAGRAPH";
const row = (id, role, content, extra = {}) => ({ id, role, content, createdAt: "2027-01-01T00:00:00.000Z", ...extra });
const round = id => ({ id, status: "completed", query: `QUERY_${id}`, sources: [] });
function fixture(status = "complete") {
  return row("native", "assistant", intro + middle + final, {
    status, thinking: "FIRST_THOUGHTSECOND_THOUGHT", usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
    hostedSearch: { status: "completed", rounds: [round("one"), round("two")] },
    assistantParts: [
      { type: "thinking", start: 0, end: 13 },
      { type: "text", start: 0, end: intro.length },
      { type: "hostedSearch", roundId: "one" },
      { type: "thinking", start: 13, end: 27 },
      { type: "text", start: intro.length, end: intro.length + middle.length },
      { type: "hostedSearch", roundId: "two" },
      { type: "text", start: intro.length + middle.length, end: intro.length + middle.length + final.length },
    ],
  });
}
const turn = message => buildTranscriptEntries([row("user", "user", "Search twice"), message]).entries.find(entry => entry.kind === "assistant-turn");
const blocks = entry => entry.parts.flatMap(part => part.kind === "message" ? [part.message.content] : part.kind === "activity" ? part.items.map(item => item.kind === "thinking" ? item.message.thinking : item.round?.id ?? item.message.id) : []);

test("native ordered blocks project once, preserving UTF-16 paragraphs, rounds and source actions", () => {
  const source = fixture();
  const entry = turn(source);
  assert.deepEqual(blocks(entry), ["FIRST_THOUGHT", intro, "one", "SECOND_THOUGHT", middle, "two", final]);
  assert.deepEqual(assistantTurnMessages(entry), [source]);
  assert.equal(assistantTurnMessages(entry)[0], source);
  assert.equal(assistantTurnContent(entry), source.content);
  assert.deepEqual(assistantTurnUsage(entry), source.usage);
  const textParts = entry.parts.filter(part => part.kind === "message");
  assert.equal(new Set(textParts.map(part => part.key)).size, 3);
  const activityKeys = entry.parts.filter(part => part.kind === "activity").flatMap(part => part.items.map(item => item.key));
  assert.equal(new Set(activityKeys).size, activityKeys.length);
  assert.equal(new Set([...textParts.map(part => part.key), ...activityKeys]).size, 7);
  assert.deepEqual(blocks(turn(JSON.parse(JSON.stringify(source)))) , blocks(entry));
});

test("streamed intro stays progress while search runs; final delta keeps stable part keys", () => {
  const complete = fixture("streaming");
  let message = { ...complete, content: intro, thinking: "FIRST_THOUGHT", assistantParts: complete.assistantParts.slice(0, 3), hostedSearch: { status: "searching", rounds: [{ ...round("one"), status: "searching" }] } };
  const initial = turn(message);
  assert.deepEqual(blocks(initial), ["FIRST_THOUGHT", intro, "one"]);
  assert.equal(projectTurnProcess(initial).responses.length, 0);
  message = applyMessageUpdate(message, { type: "message_update", sessionId: "session", stream: "delta", deltaText: middle + final, deltaThinking: "SECOND_THOUGHT", message: { ...complete, content: "", thinking: undefined } });
  const updated = turn(message);
  assert.deepEqual(blocks(updated), ["FIRST_THOUGHT", intro, "one", "SECOND_THOUGHT", middle, "two", final]);
  assert.equal(initial.parts.find(part => part.kind === "message").key, updated.parts.find(part => part.kind === "message").key);
});

test("legacy rows and normal tool-only turns retain their projection", () => {
  const legacy = fixture();
  delete legacy.assistantParts;
  assert.deepEqual(blocks(turn(legacy)), [legacy.thinking, "one", "two", legacy.content]);
  const tool = row("read", "tool", "ok", { toolName: "Read", toolStatus: "success" });
  const entry = buildTranscriptEntries([row("user", "user", "Read"), tool]).entries[1];
  assert.equal(entry.parts.length, 1);
  assert.equal(entry.parts[0].items[0].message, tool);
  assert.equal(projectTurnProcess(entry).responses.length, 0);
});

test("search resolves later slices and source-only Markdown hits using the durable message ID", () => {
  const source = intro + "[Read](https://example.test/hidden-destination)";
  const first = { dataset: { messagePartStart: "0", messagePartEnd: String(intro.length) } };
  const second = { dataset: { messagePartStart: String(intro.length), messagePartEnd: String(source.length) } };
  const selected = selectTranscriptSearchPart([first, second], source, "hidden-destination");
  assert.equal(selected.message, second);
  assert.equal(selected.source, source.slice(intro.length));
  assert.equal(selectTranscriptSearchPart([first, second], source, "INTRO").message, first);
});

test("native stopped and errored progress retain status, order, and structured errors", () => {
  for (const status of ["aborted", "error"]) {
    const source = fixture(status);
    if (status === "error") source.error = { code: "PROVIDER_ERROR", message: "Search failed" };
    const entry = turn(source);
    assert.deepEqual(blocks(entry), ["FIRST_THOUGHT", intro, "one", "SECOND_THOUGHT", middle, "two", final]);
    assert.ok(entry.parts.filter(part => part.kind === "message").every(part => part.message.status === status));
    assert.equal(assistantTurnMessages(entry)[0], source);
    if (source.error) assert.equal(buildTranscriptEntries([source]).entries.at(-1).kind, "assistant-error");
  }
});

test("compaction anchors follow the last projected slice, including a search activity tail", () => {
  const checkpoint = contextCompactionMark({ id: "after-native", throughMessageId: "native", summary: "Summary", tokensBefore: 1200, createdAt: "2027-01-01T00:00:01.000Z", details: { generation: 1 } });
  const source = fixture();
  const messages = [row("user", "user", "Search"), source];
  const terminal = buildTranscriptEntries(messages, [checkpoint]).entries;
  assert.equal(terminal.at(-1).kind, "compaction", "completed checkpoint stands after every slice of its source");
  assert.deepEqual(blocks(terminal[1]), blocks(turn(source)));
  const followup = row("followup", "assistant", "AFTER_CHECKPOINT");
  const internal = buildTranscriptEntries([...messages, followup], [checkpoint]).entries[1].parts;
  const marker = internal.findIndex(part => part.kind === "compaction");
  assert.equal(internal[marker - 1].message.content, final);
  assert.equal(internal[marker + 1].message, followup);
  const searchTail = { ...source, content: intro, assistantParts: source.assistantParts.filter(part => part.type !== "text" || part.start === 0) };
  const activityParts = buildTranscriptEntries([messages[0], searchTail, followup], [checkpoint]).entries[1].parts;
  const activityMarker = activityParts.findIndex(part => part.kind === "compaction");
  assert.equal(activityParts[activityMarker - 1].items.at(-1).round.id, "two");
  assert.equal(activityParts[activityMarker + 1].message, followup);
});

test("completed collapse hides intermediate prose and tools; expanded and live rendering preserves original order", async () => {
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false }, esbuild: { jsx: "automatic" }, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const { TurnProcessDisclosureContext } = await server.ssrLoadModule("/src/lib/turn-process-context.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: {} } } });
    for (const active of [true, false]) {
      for (const open of [true, false]) {
        const source = fixture(active ? "streaming" : "complete");
        const html = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(TurnProcessDisclosureContext.Provider,
          { value: new Map([["request:user", { open }]]) }, h(AssistantTurn, { entry: turn(source), isActive: active }))));
        let previous = -1;
        for (const token of [intro, middle, final]) {
          const at = html.indexOf(token);
          assert.ok(at > previous, `${active}/${open}: ${token} remains ordered`);
          assert.equal(html.split(token).length - 1, 1);
          previous = at;
        }
        if (active || open) {
          assert.match(html, /<p[^>]*>INTRO_PARAGRAPH 🧭<\/p>/);
          assert.match(html, /<p[^>]*>INTERMEDIATE_PARAGRAPH<\/p>/);
          assert.match(html, new RegExp(`data-message-part-start="${intro.length}"`));
          const groups = [...html.matchAll(/class="tool-activity-group/g)].map(match => match.index);
          assert.equal(groups.length, 2);
          assert.ok(html.indexOf(intro) < groups[0] && groups[0] < html.indexOf(middle));
          assert.ok(html.indexOf(middle) < groups[1] && groups[1] < html.indexOf(final));
        } else {
          for (const token of [intro, middle]) {
            assert.ok(html.includes(`<div class="turn-process-step" hidden="" inert=""><span data-message-id="native">${token}</span></div>`), `${token} folds with the process`);
          }
          assert.doesNotMatch(html, /class="tool-activity-group/);
          assert.match(html, /<p[^>]*>FINAL_PARAGRAPH<\/p>/);
        }
        assert.match(html, /data-message-id="native"/);
        assert.equal((html.match(/class="message-meta-actions"/g) ?? []).length, active ? 0 : 1);
      }
    }
    const pending = fixture("streaming");
    pending.content = intro;
    pending.thinking = "FIRST_THOUGHT";
    pending.assistantParts = pending.assistantParts.slice(0, 3);
    pending.hostedSearch = { status: "searching", rounds: [{ ...round("one"), status: "searching" }] };
    const pendingHtml = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTurn, { entry: turn(pending), isActive: false })));
    assert.equal((pendingHtml.match(/INTRO_PARAGRAPH/g) ?? []).length, 1);
    assert.doesNotMatch(pendingHtml, /aria-label="chat\.(copy|forkResponse|retry)"/);
    assert.equal(projectTurnProcess(turn(pending)).responses.length, 0);
  } finally { await server.close(); }
});
