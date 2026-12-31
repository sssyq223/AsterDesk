import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("bounded runtime A/B preserves only chronological native prefixes and keeps fixture credentials private", { timeout: 45_000 }, async () => {
  const calls = [];
  const server = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      calls.push(body);
      assert.ok(calls.length <= 8);
      assert.equal(body.max_output_tokens, 96);
      assert.equal(request.headers["x-fixture"], "PRIVATE CUSTOM HEADER");
      const toolName = typeof body.tool_choice === "object" ? body.tool_choice.name : undefined;
      const round = calls.length;
      const item = toolName ? { type: "function_call", id: `fc_${round}`, call_id: `call_${round}`, name: toolName,
        arguments: JSON.stringify(toolName === "ToolSearch" ? { query: "plugin_fixture_inspect" } : {}), status: "completed" }
        : { type: "message", id: `msg_${round}`, role: "assistant", content: [{ type: "output_text", text: "PRIVATE ANSWER", annotations: [] }], status: "completed" };
      const events = [
        { type: "response.created", response: { id: `resp_${round}`, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: `resp_${round}`, status: "completed", output: [item],
          usage: { input_tokens: 2_000, output_tokens: 10, total_tokens: 2_010, input_tokens_details: { cached_tokens: 1_000 } } } },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    } catch (error) { response.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./probe-transcript-cache.mjs", import.meta.url)), "--live"],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    child.stdin.end(JSON.stringify({ provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "responses",
      authKind: "api_key_and_base_url", apiKey: "PRIVATE API KEY", headers: { "X-Fixture": "PRIVATE CUSTOM HEADER" },
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, supportsReasoning: false, supportedThinkingLevels: ["off"] },
      networkProxy: { mode: "direct" } }));
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    assert.equal(code, 0, stderr);
    assert.ok(!stdout.includes("PRIVATE") && !stderr.includes("PRIVATE"));
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(result.result, "completed");
    assert.equal(result.requests, 8);
    assert.equal(calls.length, 8);
    const [folded, chronological] = result.results;
    assert.equal(folded.executions, 1);
    assert.equal(chronological.executions, 1);
    assert.equal(folded.rows[1].comparison.sharedMessages, 0);
    assert.equal(chronological.rows[1].comparison.sharedMessages, chronological.rows[0].messages);
    assert.deepEqual(chronological.rows[1].usage, { input: 1_000, output: 10, cacheRead: 1_000, cacheWrite: 0 });
    assert.deepEqual(calls[5].input.slice(0, calls[4].input.length), calls[4].input);
  } finally {
    if (child.exitCode === null) child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
