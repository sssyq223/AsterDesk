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
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { projectTurnProcess } = await import("../src/lib/turn-process.ts");
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");

const row = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-10-29T06:35:03.684Z", ...extra,
});
const tool = row("read", "tool", "result", { toolName: "Read", toolStatus: "success" });
const fixture = (status = "aborted") => [
  row("request", "user", "Initial request"),
  row("old", "assistant", "OLD_PARTIAL", { status,
    ...(status === "error" ? { error: { code: "PROVIDER_ERROR", message: "failed" } } : {}) }),
  row("steering", "user", "NEW_GUIDANCE", { steering: true }),
  row("new", "assistant", "NEW_PROGRESS", { status: "complete" }),
  tool,
];
const turn = rows => buildTranscriptEntries(rows).entries.find(entry => entry.kind === "assistant-turn");
const ids = parts => parts.flatMap(part => part.kind === "message" ? [part.message.id]
  : part.kind === "activity" ? part.items.map(item => item.message.id) : []);

test("reconnect partials retain chronology across steering, resumed tools and final answers", () => {
  for (const status of ["aborted", "error"]) {
    for (const suffix of [[], [row("final", "assistant", "FINAL_ANSWER", { status: "complete" })]]) {
      const rows = [...fixture(status), ...suffix];
      const { process, responses, trailingMessages } = projectTurnProcess(turn(rows));
      assert.deepEqual(ids([...process, ...responses, ...trailingMessages]), rows.slice(1).map(row => row.id));
      assert.ok(ids(process).includes("old"));
      assert.deepEqual(ids(responses), suffix.length ? ["final"] : []);
    }
    const waiting = fixture(status).slice(0, 3);
    const { process, responses, trailingMessages } = projectTurnProcess(turn(waiting));
    assert.deepEqual(ids([...process, ...responses, ...trailingMessages]), ["old", "steering"]);
    assert.deepEqual(ids(responses), ["old"]);
  }
});

test("repeated reconnect partials never cross later steering or tool rows", () => {
  const rows = [...fixture(),
    row("second-partial", "assistant", "Another partial", { status: "aborted" }),
    row("second-steering", "user", "Another guidance", { steering: true }),
    { ...tool, id: "second-tool" },
    row("final", "assistant", "Finished", { status: "complete" })];
  const projected = projectTurnProcess(turn(rows));
  assert.deepEqual(ids([...projected.process, ...projected.responses, ...projected.trailingMessages]), rows.slice(1).map(row => row.id));
  assert.deepEqual(ids(projected.responses), ["final"]);
});

test("empty interrupted tails do not promote old progress or cross a new user boundary", () => {
  const rows = [...fixture(), row("empty", "assistant", "", { status: "aborted" })];
  const projected = projectTurnProcess(turn(rows));
  assert.ok(!ids(projected.responses).includes("old"));
  assert.ok(!ids(projected.responses).includes("new"));
  const entries = buildTranscriptEntries([...rows,
    row("next-user", "user", "Separate request"),
    row("next-answer", "assistant", "Separate answer", { status: "complete" })]).entries;
  const turns = entries.filter(entry => entry.kind === "assistant-turn");
  assert.equal(turns.length, 2);
  assert.deepEqual(ids(projectTurnProcess(turns[1]).responses), ["next-answer"]);
});

test("reconnect render keeps partials visible in place even after final collapse", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn } = await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
    for (const status of ["aborted", "error"]) {
      for (const active of [true, false]) {
        for (const finished of [true, false]) {
          const rows = fixture(status);
          if (finished) rows.push(row("final", "assistant", "FINAL_ANSWER", { status: "complete" }));
          const html = renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTurn, {
            entry: turn(rows), isActive: active,
            runtimePhase: active ? h("span", null, "RECONNECT_WAIT") : null,
          })));
          const tokens = ["OLD_PARTIAL", "NEW_GUIDANCE", "NEW_PROGRESS"];
          if (finished) tokens.push("FINAL_ANSWER");
          if (active) tokens.push("RECONNECT_WAIT");
          let previous = -1;
          for (const token of tokens) {
            const index = html.indexOf(token);
            assert.ok(index > previous, `${status}/${active}/${finished}: ${token} stays in chronological order`);
            assert.equal(html.split(token).length - 1, 1);
            previous = index;
          }
          assert.doesNotMatch(html, /class="turn-process-step"[^>]*hidden[^>]*><div class="message-line assistant-turn-line"><div[^>]*data-message-id="old"/);
          assert.match(html, /class="turn-process-step"><div class="message-line assistant-turn-line"><div[^>]*data-message-id="old"/);
        }
      }
    }
    for (const suffix of [[], [row("tail-guidance", "user", "TAIL_GUIDANCE", { steering: true })], [tool]]) {
      const rows = [row("u", "user", "Request"),
        row("a", "assistant", "EXISTING_PROSE", { status: "aborted" }), ...suffix];
      const render = (active, phase) => renderToStaticMarkup(h(I18nextProvider, { i18n }, h(AssistantTurn, {
        entry: turn(rows), isActive: active, runtimePhase: phase,
      })));
      const html = render(true, h("span", null, "TAIL_WAIT"));
      assert.equal(html.split("TAIL_WAIT").length - 1, 1);
      assert.ok(html.indexOf("TAIL_WAIT") > html.indexOf("EXISTING_PROSE"));
      if (suffix[0]?.steering) assert.ok(html.indexOf("TAIL_WAIT") > html.indexOf("TAIL_GUIDANCE"));
      assert.ok(html.indexOf('data-turn-tail-phase="true"') > html.lastIndexOf('</section>'));
      assert.doesNotMatch(render(false, "TAIL_WAIT"), /TAIL_WAIT/);
      assert.doesNotMatch(render(true, null), /data-turn-tail-phase/);
    }
  } finally { await server.close(); }
});
