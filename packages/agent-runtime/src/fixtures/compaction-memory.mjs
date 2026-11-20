// Run in a disposable, heap-limited child. Never reads a real session or provider.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const { captureCompactionRequest, planCachedSummary, cloneSnapshot = structuredClone } =
  await import(process.argv[2]);
assert.equal(typeof global.gc, "function");
const model = { id: "model", provider: "fixture", api: "openai-completions",
  baseUrl: "https://invalid.test", reasoning: true, contextWindow: 256000, maxTokens: 8000 };
// Distinct flat strings, like decoded JSONL image payloads (not repeat() ropes).
const context = { systemPrompt: "preserve system", tools: [], messages: Array.from({ length: 8 }, (_, i) => ({
  role: "user", timestamp: i, content: [{ type: "text", text: `evidence ${i}` },
    { type: "image", mimeType: "image/png", data: JSON.parse(`"${Buffer.alloc(2 * 1024 * 1024, i + 1).toString("base64")}"`) }],
})) };
const preparation = { messagesToSummarize: [], turnPrefixMessages: [], retainedTail: [], isSplitTurn: false,
  tokensBefore: 5000, fileOps: { read: new Set(), edited: new Set(), written: new Set() },
  settings: { enabled: true, reserveTokens: 10000, keepRecentTokens: 100 } };
global.gc();
global.gc(); // Release temporary Buffer backing stores before the baseline sample.
const before = process.memoryUsage();
let peakHeap = before.heapUsed;
const sample = () => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); };
let retained;
const start = performance.now();
for (let i = 0; i < 24; i++) {
  const lineage = cloneSnapshot({ source: context.messages, sent: context.messages });
  const snapshot = captureCompactionRequest(model, context, { cacheRetention: "long", sessionId: "fixture" }, lineage);
  snapshot.inputTokens = 5000;
  const background = cloneSnapshot({ entries: context.messages, request: snapshot });
  sample();
  const decision = await planCachedSummary({ snapshot: background.request, model,
    messages: background.entries, preparation, instructions: "Summarize evidence", contextWindow: 256000 });
  assert.ok(decision.plan);
  assert.deepEqual(decision.plan.context.messages.slice(0, -1), context.messages);
  assert.equal(decision.plan.context.systemPrompt, context.systemPrompt);
  retained = { lineage, snapshot, background, plan: decision.plan };
  sample();
}
global.gc();
const after = process.memoryUsage();
assert.equal(retained.plan.context.messages[0].content[1].data, context.messages[0].content[1].data);
console.log(JSON.stringify({ iterations: 24, imageBytes: context.messages.reduce((n, m) => n + m.content[1].data.length, 0),
  elapsedMs: Math.round(performance.now() - start), peakHeap, before, after,
  retainedDelta: after.heapUsed + after.external - before.heapUsed - before.external }));
