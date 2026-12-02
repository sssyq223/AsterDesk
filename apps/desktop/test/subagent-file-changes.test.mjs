import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const text = (html) => html.replace(/<[^>]*>/g, "").replace(/&middot;/g, "·");

/** A settled `Task` call is the card a delegate's file evidence hangs on. */
const taskCall = (status) => ({
  id: "call", role: "tool", content: "", status: "complete",
  toolName: "Task", toolStatus: "success", toolCallId: "call",
  createdAt: "2026-11-12T00:00:00.000Z", toolDurationMs: 32000,
  toolArgs: { agent: "fixer", description: "压缩行落回新一轮用时块" },
  toolResult: { details: { delegationId: "d1", status } },
});

/** A workspace edit carries the host's complete line stats. */
const editRow = (id, path, additions, deletions) => ({
  kind: "tool",
  message: {
    id, role: "tool", content: "", status: "complete", parentToolCallId: "call",
    toolName: "Write", toolStatus: "success", toolCallId: id,
    createdAt: "2026-11-12T00:00:01.000Z",
    toolResult: { details: {
      path, root: "workspace",
      changeStats: { version: 1, complete: true, additions, deletions },
    } },
  },
});

/** A read is not an edit and must never contribute a count. */
const readRow = (id, path) => ({
  kind: "tool",
  message: {
    id, role: "tool", content: "", status: "complete", parentToolCallId: "call",
    toolName: "Read", toolStatus: "success", toolCallId: id,
    createdAt: "2026-11-12T00:00:01.000Z",
    toolResult: { details: { path, root: "workspace" } },
  },
});

test("a delegation card and its dock state the files a delegate edited", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { ToolRow } = await server.ssrLoadModule("/src/features/chat/transcript/ToolRow.tsx");
    const { SubagentDetail } = await server.ssrLoadModule("/src/features/chat/transcript/SubagentDetail.tsx");
    const { default: catalog } = await server.ssrLoadModule("../../packages/i18n/src/locales/zh-CN/index.ts");
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalog } } });
    const render = (component, props) => renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(component, props)));

    const edits = {
      agentName: "fixer",
      items: [
        editRow("w1", "src/a.ts", 8, 2),
        editRow("w2", "src/b.ts", 4, 1),
        readRow("r1", "src/c.ts"),
      ],
    };
    const settled = taskCall("completed");
    const card = text(render(ToolRow, { message: settled, delegate: edits, variant: "topology" }));
    assert.ok(card.includes("2 个文件已更改"), card);
    assert.ok(card.includes("+12"), card);
    assert.ok(card.includes("−3"), card);
    // The evidence rides on the card, not on a second metric row.
    assert.match(card, /\d+ 个步骤/);
    // Steps keep the left column under the description; the file evidence is
    // right-aligned under the model id, so the two read as columns.
    const metrics = render(ToolRow, { message: settled, delegate: edits, variant: "topology" });
    const metricsRow = metrics.slice(metrics.indexOf("subagent-topology-node-metrics"));
    assert.ok(
      metricsRow.indexOf("subagent-topology-node-steps") <
        metricsRow.indexOf("subagent-topology-node-files"),
      "steps sit left of the file evidence",
    );

    const dock = text(render(SubagentDetail, { message: settled, delegate: edits }));
    assert.ok(dock.includes("2 个文件已更改"), dock);
    assert.ok(dock.includes("+12") && dock.includes("−3"), dock);
    // The dock puts the same facts in its summary row, before the status badge.
    const dockMarkup = render(SubagentDetail, { message: settled, delegate: edits });
    assert.ok(dockMarkup.indexOf("subagent-detail-files") < dockMarkup.indexOf("subagent-detail-badge"),
      "file evidence precedes the status badge");

    // Reads and reasoning carry no edit evidence: the settled answer is that
    // nothing was recorded, which is what the reader came to find out.
    const readsOnly = { agentName: "explorer", items: [readRow("r2", "src/d.ts")] };
    const quietCard = text(render(ToolRow, { message: settled, delegate: readsOnly, variant: "topology" }));
    assert.ok(quietCard.includes("无文件改动记录"), quietCard);
    assert.doesNotMatch(quietCard, /个文件已更改/);
    assert.ok(text(render(SubagentDetail, { message: settled, delegate: readsOnly })).includes("无文件改动记录"));

    // A row whose line stats the host could not record still counts as an edit,
    // but the totals are a floor and both surfaces say so rather than implying
    // the delegate's change was exactly this small.
    const incomplete = { agentName: "fixer", items: [
      editRow("w3", "src/e.ts", 5, 0),
      { kind: "tool", message: {
        id: "w4", role: "tool", content: "", status: "complete", parentToolCallId: "call",
        toolName: "Write", toolStatus: "success", toolCallId: "w4",
        createdAt: "2026-11-12T00:00:01.000Z",
        toolResult: { details: { path: "src/f.bin", root: "workspace", changeStats: {
          version: 1, complete: false, additions: 0, deletions: 0,
        } } },
      } },
    ] };
    const partialCard = text(render(ToolRow, { message: settled, delegate: incomplete, variant: "topology" }));
    assert.ok(partialCard.includes("2 个文件已更改"), partialCard);
    assert.ok(partialCard.includes("部分行数未记录"), partialCard);
    assert.ok(text(render(SubagentDetail, { message: settled, delegate: incomplete })).includes("部分行数未记录"));

    // A live delegate says nothing until its first edit lands, rather than
    // claiming it has written nothing while it is still working.
    const live = taskCall("running");
    for (const delegate of [readsOnly, { agentName: "explorer", items: [] }]) {
      const liveCard = text(render(ToolRow, { message: live, delegate, variant: "topology" }));
      assert.doesNotMatch(liveCard, /个文件已更改|无文件改动记录/, liveCard);
    }
    const liveDock = text(render(SubagentDetail, { message: live, delegate: readsOnly }));
    assert.doesNotMatch(liveDock, /个文件已更改|无文件改动记录/, liveDock);

    // The same delegate keeps counting once the run settles.
    const liveEdit = text(render(ToolRow, { message: live, delegate: edits, variant: "topology" }));
    assert.ok(liveEdit.includes("2 个文件已更改"), liveEdit);
  } finally {
    await server.close();
  }
});
