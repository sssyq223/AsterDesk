import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

for (const rejectCompletions of [false, true]) {
  test(`bounded compatibility probe with offline edges (Completions rejected: ${rejectCompletions})`, { timeout: 30_000 }, async () => {
    const calls = [];
    const server = createServer(async (request, response) => {
      try {
        let raw = "";
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        calls.push({ path: request.url, body, headers: request.headers });
        assert.ok(calls.length <= 6);
        if (request.url.endsWith("/chat/completions")) {
          if (rejectCompletions) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "PRIVATE HTTP ERROR" } }));
            return;
          }
          assert.equal(body.max_tokens ?? body.max_completion_tokens, 64);
          const base = { id: "fixture", object: "chat.completion.chunk", model: "fixture" };
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "PRIVATE ANSWER" }, finish_reason: null }] })}\n\n`
            + `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          return;
        }
        assert.equal(body.max_output_tokens, 64);
        const item = body.tool_choice?.name === "fixture_beta"
          ? { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "fixture_beta", arguments: "{}", status: "completed" }
          : { type: "message", id: "msg_fixture", role: "assistant", content: [{ type: "output_text", text: "PRIVATE ANSWER", annotations: [] }], status: "completed" };
        const events = [
          { type: "response.created", response: { id: "response", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "response", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
        ];
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      } catch (error) { response.destroy(error); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const child = spawn(process.execPath, [fileURLToPath(new URL("./probe-request-cache-compat.mjs", import.meta.url)), "--live"],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    try {
      child.stdin.end(JSON.stringify({
        provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "responses", authKind: "api_key_and_base_url",
          apiKey: "PRIVATE API KEY", headers: { "X-Fixture": "PRIVATE CUSTOM HEADER" },
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`, supportsReasoning: false, supportedThinkingLevels: ["off"] },
        networkProxy: { mode: "direct" },
      }));
      const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
      assert.equal(code, 0, stderr);
      assert.ok(!stdout.includes("PRIVATE") && !stderr.includes("PRIVATE"));
      const result = JSON.parse(stdout.trim().split("\n").at(-1));
      assert.equal(result.result, "completed");
      assert.equal(result.requests, rejectCompletions ? 5 : 6);
      assert.equal(result.requests, calls.length);
      const native = result.results.find(row => row.variant === "native-tools");
      assert.equal(native.expectedToolCalled, true);
      assert.equal(native.wireShape.additionalToolItems, 2);
      for (const call of calls) assert.equal(call.headers["x-fixture"], "PRIVATE CUSTOM HEADER");
      const affinity = result.results.at(-1);
      if (rejectCompletions) assert.equal(affinity.skipped, "baseline-unavailable");
      else {
        assert.equal(affinity.ok, true);
        assert.equal(affinity.wireShape.affinityHeaderPresent, true);
        assert.equal(affinity.wireShape.cacheKeyPresent, true);
        assert.equal(affinity.wireShape.unsupportedSessionHeaderPresent, false);
      }
    } finally {
      if (child.exitCode === null) child.kill();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
}
