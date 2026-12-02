import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transformWithEsbuild } from "vite";

const transform = (source, options) => transformWithEsbuild(source, "batch-icon-test.ts", options);

const root = new URL("../../../", import.meta.url);
const read = (p) => readFile(new URL(p, root), "utf8");

test("a mixed tool batch is named by its majority action", async () => {
  const utils = await loadDominantPicker();
  const message = utils.dominantBatchMessage([
    tool("read_file", 1),
    tool("read_file", 2),
    tool("web_search", 3),
  ]);
  assert.equal(message.marker, 2, "the second read is the last of the majority action");
});

test("a tie after de-duplication falls back to the tool that finished last", async () => {
  const utils = await loadDominantPicker();
  const message = utils.dominantBatchMessage([
    tool("read_file", 1),
    tool("run_command", 2),
  ]);
  assert.equal(message.marker, 2, "one read and one run tie, so the last tool names the group");
});

test("a batch of one action still names that action", async () => {
  const utils = await loadDominantPicker();
  const message = utils.dominantBatchMessage([tool("run_command", 1), tool("run_command", 2)]);
  assert.equal(message.marker, 2);
});

// A call that just finished still owns the header until the answer text or the
// next call arrives: the row must not collapse into the batch summary while the
// turn is demonstrably still working.
test("the gap between calls keeps the just-finished tool icon", async () => {
  const source = await read("apps/desktop/src/features/chat/transcript/ActivityGroup.tsx");
  assert.match(
    source,
    /const awaitingNextStep = isActive && !responseStarted;/,
    "the between-calls window must be derived from turn activity, not from a running tool",
  );
  assert.match(
    source,
    /\) : \(live \|\| awaitingNextStep\) && liveLatestIcon \? \(/,
    "the live icon branch must also cover the between-calls window",
  );
});

test("the generic wrench is gone from the mixed-batch branch", async () => {
  const source = await read("apps/desktop/src/features/chat/transcript/ActivityGroup.tsx");
  assert.match(
    source,
    /hasMixedToolActions \? \(\s*<ToolActionIcon tool=\{dominantBatchMessage\(renderedItems\)\} \/>/,
  );
  assert.doesNotMatch(source, /<ToolActionIcon \/>/);
  assert.doesNotMatch(source, /BATCH_ACTION_RANK/);
});

function tool(toolName, marker) {
  return { kind: "tool", message: { toolName, marker, status: "completed" } };
}

async function loadDominantPicker() {
  const source = await read("apps/desktop/src/features/chat/transcript/ActivityGroup.tsx");
  const start = source.indexOf("function dominantBatchMessage(");
  const end = source.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "dominantBatchMessage must exist in ActivityGroup");
  const functionSource = `${source.slice(start, end + 2)}\nexport { dominantBatchMessage };`;
  const compiled = await transform(functionSource, { loader: "ts", format: "cjs" });
  const dependencies = {
    getToolAction: (toolName) => {
      if (/search/.test(toolName)) return "search";
      if (/run|command/.test(toolName)) return "run";
      if (/read|open/.test(toolName)) return "read";
      return "use";
    },
  };
  const module = { exports: {} };
  const factory = new Function("module", "exports", ...Object.keys(dependencies), compiled.code);
  factory(module, module.exports, ...Object.values(dependencies));
  return module.exports;
}
