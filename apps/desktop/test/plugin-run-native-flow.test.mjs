import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { HostProcess } from "@asterdesk/host-runtime";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createPluginRunService } = await import("../electron/main/services/plugin-run-service.ts");
const { createPluginRunTransport } = await import("../electron/main/plugin-run-transport.ts");
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const permissions = ["agent.run", "agent.run.project", "agent.run.project.write", "agent.tool.register"];

function spawnProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return { postMessage: message => { if (child.connected) child.send(message); }, onMessage: fn => child.on("message", fn), onExit: fn => child.on("exit", code => fn(code ?? 0)), kill: () => child.kill() };
}
function reply(round, tool) {
  const delta = tool ? { tool_calls: [{ index: 0, id: `native-${round}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: "Native edit finished." };
  return `data: ${JSON.stringify({ id: `native-${round}`, model: "fixture", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}\n\ndata: [DONE]\n\n`;
}

test("plugin process -> Main -> packaged run child -> native Host Read/Edit/Read -> model final", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
  timeout: 30_000,
}, async t => {
  const base = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-run-native-profile-"));
  // Native plugin authority deliberately rejects AppData, including Windows temp.
  const workspace = await mkdtemp(join(repo, "plugin-run-native-workspace-"));
  const plugin = join(base, "plugin");
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(base, "profile"), onStderr() {} });
  let runtime;
  let failure;
  let leaseId;
  const requests = [];
  const rpcCalls = [];
  const frames = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      try {
        assert.equal(req.url, "/v1/chat/completions");
        const request = JSON.parse(body);
        requests.push(request);
        const round = requests.length;
        let tool;
        if (round === 1) tool = { name: "Read", args: { path: "note.txt" } };
        else if (round === 2) {
          const read = JSON.parse(request.messages.find(message => message.role === "tool").content);
          assert.match(read.tag, /^[A-F0-9]{4}$/);
          tool = { name: "Edit", args: { path: "note.txt", tag: read.tag, ops: "PUT 1.=1:\n+after" } };
        } else if (round === 3) tool = { name: "Read", args: { path: "note.txt" } };
        else {
          assert.equal(round, 4);
          const reads = request.messages.filter(message => message.role === "tool");
          assert.equal(reads.length, 3);
          assert.match(reads.at(-1).content, /after/);
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(reply(round, tool));
      } catch (error) { failure = error; res.writeHead(400); res.end(); }
    });
  });
  t.after(async () => {
    if (runtime) await runtime.unload("demo.native-run");
    await host.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(plugin);
  await writeFile(join(workspace, "note.txt"), "before\npreserved\n");
  await writeFile(join(plugin, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "demo.native-run", name: "Native run", version: "1.0.0", main: "main.js", permissions }));
  await writeFile(join(plugin, "main.js"), `module.exports = { async onLoad() { await pi.agent.registerTool({ name: "nativeRun", description: "Offline native run", schema: {type:"object",properties:{}}, execute: async () => {
    const events = []; const result = await pi.agent.run({ modelKey:"fixture/fixture", thinkingLevel:"off", permissionMode:"acceptEdits", tools:["Read","Edit"], messages:[{role:"assistant",content:"Earlier explicit reply"},{role:"user",content:"Change note.txt"}], onEvent: event => events.push(event) }); return {result,events};
  } }); } };`);
  await host.handshake();
  await host.call("workspace.set", { path: workspace });
  await host.call("plugins.loadDev", { path: plugin, grantedPermissions: permissions });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only-key", authKind: "none", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"] };
  // Observe the actual Host boundary without replacing its implementation.
  const call = host.call.bind(host);
  host.call = async (method, params) => {
    rpcCalls.push(method);
    const result = await call(method, params);
    if (method === "pluginAgent.begin") leaseId = result.leaseId;
    return result;
  };
  const service = createPluginRunService({
    getHost: () => host,
    async resolveAgentRuntimeLaunch(_run, session, _settings, selection) {
      assert.deepEqual(session, {});
      assert.deepEqual(selection, { mode: "agent", providerId: "fixture", modelId: "fixture", thinkingLevel: "off" });
      return { providerId: "fixture", modelId: "fixture", sidecarParams: { provider, thinkingLevel: "off" } };
    },
    createTransport: options => createPluginRunTransport({ ...options, onMessage(message) { frames.push({ type: message.type, event: message.event?.type, state: message.event?.state }); return options.onMessage(message); }, onError(code) { frames.push({ error: code }); options.onError(code); } }, { entry: join(repo, "packages/agent-runtime/dist-bundle/plugin-run-sidecar.js") }),
  });
  runtime = new PluginRuntime({ hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)), spawnProcess, getWorkspacePath: () => workspace, isPluginActiveInProject: () => true, getSessionContext: () => assert.fail("run must not inherit active chat"), run: service.run });
  await runtime.loadFromPath(plugin, permissions);
  const output = await runtime.getTools().find(tool => tool.name === "nativeRun").execute({}, { sessionId: "unrelated-chat" });
  if (failure) throw failure;
  assert.equal(output.result.stopReason, "completed", JSON.stringify({ result: output.result, frames, rpcCalls, rounds: requests.length }));
  assert.equal(output.result.text, "Native edit finished.");
  assert.equal(output.result.turns, 4);
  assert.equal(output.result.toolCalls, 3);
  assert.deepEqual(output.result.usage, { inputTokens: 28, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false });
  assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "after\npreserved\n");
  assert.deepEqual(requests[0].messages.filter(message => message.role !== "system").map(message => message.role), ["assistant", "user"]);
  assert.deepEqual(output.events.filter(event => event.type === "tool").map(event => event.name), ["Read", "Edit", "Read"]);
  assert.equal(output.events.at(-1).state, "finished");
  assert.equal(rpcCalls.filter(method => method === "pluginAgent.execute").length, 3);
  assert.ok(rpcCalls.includes("pluginAgent.end"));
  await assert.rejects(host.call("pluginAgent.check", { leaseId }), { errorCode: "PLUGIN_AGENT_DENIED" });
  await assert.rejects(runtime.invokePanelBridge("demo.native-run", "agent.run", {}), { code: "PERMISSION_DENIED" });
});
