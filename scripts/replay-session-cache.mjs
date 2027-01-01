#!/usr/bin/env node
// Offline only. Private transcript content never leaves this process or appears
// in the report. Model HTTP and every Host operation are replaced at the edge.
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

function uiMessage(record) {
  const blocks = record.blocks ?? [];
  const meta = record.meta ?? {};
  const result = { ...meta, id: record.id, role: record.role,
    createdAt: record.createdAt, toolName: record.toolName, isError: record.isError,
    content: blocks.filter(b => b.type === "text").map(b => b.text).join(""),
    thinking: blocks.filter(b => b.type === "thinking").map(b => b.text).join(""),
    providerReplay: blocks.find(b => b.type === "providerReplay")?.replay };
  if (record.role === "tool") {
    const call = blocks.find(b => b.type === "tool_call") ?? {};
    Object.assign(result, { content: call.text ?? "", toolCallId: call.callId,
      toolArgs: call.args, toolResult: call.result, toolStatus: call.status,
      isError: record.isError || call.isError || call.status === "error" });
  }
  return result;
}

export async function readReplayTurn(file, promptAt, maxRequests = 6) {
  assert(Number.isInteger(maxRequests) && maxRequests >= 3 && maxRequests <= 64,
    "Requested response count must be between 3 and 64");
  assert(Number.isFinite(Date.parse(promptAt)), "Expected an ISO prompt timestamp");
  let history = [], checkpoint, prompt, rounds = [], latest, turnEnded = false;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let raw;
    try { raw = JSON.parse(line); }
    catch { throw new Error("Transcript contains invalid JSON"); }
    // Canonical exports can group checkpoints after all messages. Select by
    // timestamp rather than assuming physical file order is chronological.
    if (raw.type === "compaction") {
      if (raw.createdAt <= promptAt && (!checkpoint || raw.createdAt > checkpoint.createdAt)) checkpoint = raw;
      continue;
    }
    if (raw.type !== "message" || turnEnded) continue;
    const row = uiMessage(raw.message ?? raw);
    if (row.parentToolCallId) continue;
    if (!prompt) {
      if (row.role === "user" && row.createdAt === promptAt) prompt = row;
      else history.push(row);
      continue;
    }
    if (row.role === "user" && !row.steering) { turnEnded = true; continue; }
    if (row.role === "assistant") {
      if (rounds.length >= maxRequests) { turnEnded = true; continue; }
      latest = { assistant: row, tools: [] };
      rounds.push(latest);
    } else if (row.role === "tool" && latest) latest.tools.push(row);
  }
  if (checkpoint) {
    const boundary = history.findIndex(m => m.id === checkpoint.throughMessageId);
    assert(boundary >= 0, "Checkpoint boundary must exist in saved history");
    history = history.slice(boundary);
  }
  assert(prompt && rounds.length >= 3, "Requested turn requires at least three saved responses");
  return { history, checkpoint, prompt, rounds };
}

export function compareWire(before, after) {
  const old = before.input ?? before.messages ?? [];
  const next = after.input ?? after.messages ?? [];
  let shared = 0;
  while (shared < old.length && JSON.stringify(old[shared]) === JSON.stringify(next[shared])) shared++;
  const a = JSON.stringify(old[shared] ?? ""), b = JSON.stringify(next[shared] ?? "");
  let sharedChars = 0;
  while (sharedChars < a.length && a[sharedChars] === b[sharedChars]) sharedChars++;
  return { previousItems: old.length, sharedItems: shared,
    firstChangedItem: shared < old.length ? shared : null,
    sharedCharsInChangedItem: shared < old.length ? sharedChars : null,
    oldPrefixUnchanged: shared === old.length,
    toolsUnchanged: JSON.stringify(before.tools) === JSON.stringify(after.tools),
    cacheKeyUnchanged: before.prompt_cache_key === after.prompt_cache_key };
}

function savedResponse(round, index, final) {
  const content = [];
  if (round.assistant.content?.trim()) content.push({ type: "message", id: `msg_replay_${index}`,
    role: "assistant", status: "completed", content: [{ type: "output_text",
      text: round.assistant.content, annotations: [] }] });
  if (!final) for (const tool of round.tools) content.push({ type: "function_call",
    id: `fc_replay_${index}_${content.length}`, call_id: tool.toolCallId.split("|")[0],
    name: tool.toolName, arguments: JSON.stringify(tool.toolArgs ?? {}), status: "completed" });
  if (final || content.length === 0) content.push({ type: "message", id: `msg_end_${index}`,
    role: "assistant", status: "completed", content: [{ type: "output_text",
      text: "Offline replay complete.", annotations: [] }] });
  const u = round.assistant.usage ?? {};
  const response = { id: `resp_replay_${index}`, status: "completed", model: "gpt-6.1-sol",
    output: content, usage: { input_tokens: (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0),
      output_tokens: u.outputTokens ?? 0, total_tokens: u.totalTokens ?? 0,
      input_tokens_details: { cached_tokens: u.cacheReadTokens ?? 0 } } };
  const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }];
  content.forEach((item, output_index) => {
    events.push({ type: "response.output_item.added", output_index,
      item: { ...item, status: "in_progress", ...(item.type === "function_call" ? { arguments: "" } : {}) } });
    events.push({ type: "response.output_item.done", output_index, item });
  });
  events.push({ type: "response.completed", response });
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function discoveredRules(snapshot, render) {
  for (const round of snapshot.rounds) for (const tool of round.tools) {
    if (tool.toolResult?.details?.errorCode !== "INSTRUCTIONS_REVIEW_REQUIRED") continue;
    const receipt = Array.isArray(tool.toolResult?.content)
      ? tool.toolResult.content.filter(b => b.type === "text").map(b => b.text).join("\n")
      : tool.content;
    const start = receipt.indexOf("# Project instructions\n");
    assert(start >= 0, "Expected complete instruction receipt");
    const prompt = receipt.slice(start).replace(/\n\n\[asterdesk-instruction-review:[a-f0-9-]+\]$/, "").trimEnd();
    const headers = [...prompt.matchAll(/^## ([^\n]+\.md)\r?$/gm)];
    assert(headers.length, "Instruction receipt has no source headings");
    const entries = headers.map((h, i) => ({ source: h[1], content:
      prompt.slice(h.index + h[0].length, headers[i + 1]?.index ?? prompt.length).trim() }));
    assert(render({ entries }) === prompt, "Instruction chain round trip must be exact");
    return { entries };
  }
  throw new Error("Selected turn has no instruction review receipt");
}

export async function replay(snapshot, runtimeDir, variant) {
  const { DesktopAgentRuntime } = await import(pathToFileURL(resolve(runtimeDir, "runtime.js")));
  const { projectInstructionsPrompt } = await import(pathToFileURL(resolve(runtimeDir, "project-instructions-prompt.js")));
  const { genericModelConfig } = await import(pathToFileURL(resolve(runtimeDir, "model-capabilities.js")));
  const rules = discoveredRules(snapshot, projectInstructionsPrompt);
  const providerId = snapshot.rounds[0].assistant.providerId ?? "offline";
  const model = genericModelConfig("gpt-6.1-sol", "http://offline.invalid/v1");
  Object.assign(model, { contextWindow: 256000, maxTokens: 128000, reasoning: true,
    supportedThinkingLevels: ["off", "high"], thinkingLevelMap: { high: "high" },
    limit: { context: 256000, input: 256000, output: 128000 } });
  if (variant === "native-updates") model.compat = { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true };
  const previousFetch = globalThis.fetch, requests = [], errors = [], hostCalls = [];
  let currentRound = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "http://offline.invalid/v1/responses", "No real network is permitted");
    assert.equal(typeof init?.body, "string");
    requests.push(JSON.parse(init.body)); currentRound = requests.length - 1;
    assert(requests.length <= snapshot.rounds.length, "Unexpected retry or extra request");
    return new Response(savedResponse(snapshot.rounds[currentRound], currentRound,
      requests.length === snapshot.rounds.length), { headers: { "content-type": "text/event-stream" } });
  };
  const host = { async call(method, params) {
    hostCalls.push(method);
    if (method === "memory.settings.get") return { active: true };
    if (method === "project.instructions.resolve") return rules;
    if (method === "tools.execute") {
      const saved = snapshot.rounds[currentRound].tools.find(t => t.toolName === params.toolName);
      assert(saved, "Unexpected Host tool execution");
      return { ok: true, content: saved.toolResult };
    }
    if (["memory.directory", "memory.list"].includes(method)) return [];
    if (method.startsWith("session.") || method.startsWith("memory.")) return {};
    throw new Error(`Unimplemented offline Host boundary: ${method}`);
  } };
  const runtime = new DesktopAgentRuntime({ host, sessionId: "offline-context-replay",
    provider: { id: providerId, name: "Offline", modelId: model.id,
      baseUrl: "http://offline.invalid/v1", apiStyle: "responses", apiKey: "offline",
      modelConfig: model, supportsReasoning: true, supportedThinkingLevels: ["off", "high"] },
    mode: "agent", thinkingLevel: "high", history: snapshot.history,
    compaction: snapshot.checkpoint, compactionSettings: { enabled: false },
    projectInstructions: variant === "preloaded-rules" ? rules : undefined,
    allowSubagents: false, taskProgressEnabled: false,
    commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true },
    onEvent: ({ event }) => { if (event.type === "error") errors.push(event.error?.code ?? "runtime-error"); } });
  try {
    await runtime.prompt(snapshot.prompt.content);
    assert.deepEqual(errors, [], "Offline runtime emitted errors");
    assert.equal(requests.length, snapshot.rounds.length, "Replay must reach every requested boundary");
    return { variant, requestCount: requests.length, historyRows: snapshot.history.length,
      checkpointRestored: !!snapshot.checkpoint, ruleChars: projectInstructionsPrompt(rules).length,
      hostCalls: [...new Set(hostCalls)], comparisons: requests.slice(1).map((r, i) => ({
        request: i + 2, ...compareWire(requests[i], r) })) };
  } finally {
    try { await runtime.dispose(); }
    finally { globalThis.fetch = previousFetch; }
  }
}

if (typeof process !== "undefined" && process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { transcript: { type: "string" },
    "prompt-at": { type: "string" }, "runtime-dir": { type: "string" },
    requests: { type: "string", default: "6" } } });
  assert(values.transcript && values["prompt-at"] && values["runtime-dir"],
    "Required: --transcript PATH --prompt-at ISO --runtime-dir BUILT_RUNTIME_DIR");
  const snapshot = await readReplayTurn(values.transcript, values["prompt-at"], Number(values.requests));
  for (const variant of ["default-responses", "native-updates", "preloaded-rules"]) {
    console.log(JSON.stringify(await replay(snapshot, values["runtime-dir"], variant)));
  }
}
