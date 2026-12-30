import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { child } from "./helpers/expert-port.mjs";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ExpertSupervisor } = await import("../electron/main/runtime/expert-supervisor.ts");
const { ExpertConfirmations } = await import("../electron/main/runtime/expert-confirmations.ts");
const turnId = "turn-a", sessionId = "local";
const binding = { pluginId: "local.test", expertId: "quality", boundVersion: "v1" };
const candidateDigest = createHash("sha256").update(`delivery\0draft\0\0\0\0`).digest("hex");
const confirmation = { title: "Deliver?", summary: "Check draft", actions: [{ id: "yes", label: "Yes", allowNote: true }] };
const request = { sessionId, turnId, checkId: "verify", confirmation, candidateDigest };
const card = { ...request, status: "pending", confirmationId: "card-1" };
const input = { sessionId, confirmationId: card.confirmationId, actionId: "yes", note: "ok" };
const context = { sessionId, turnId, checkId: "verify", revisionCount: 0, surface: "delivery", history: [],
  candidate: { assistantText: "draft", candidateDigest }, usage: { inputTokens: 1, outputTokens: 1, elapsedMs: 1 } };

async function scenario(t, { mode = "agent", surface = "delivery", approvedGoalExecution = false, ctx = context, req = request } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "expert-delivery-"));
  const entry = join(dir, "entry.mjs");
  await writeFile(entry, `export const checks = { verify(context, api) {
    if (api.sessionId !== context.sessionId || context.candidate.assistantText !== 'draft' || context.surface !== ${JSON.stringify(surface)}) return null;
    const expected = ${JSON.stringify(ctx.candidate)};
    if (Object.keys(context.candidate).length !== Object.keys(expected).length ||
        Object.keys(expected).some(key => JSON.stringify(context.candidate[key]) !== JSON.stringify(expected[key]))) return null;
    if (!context.confirmationReply) return {action:'requestConfirmation', confirmation:${JSON.stringify(confirmation)}};
    return context.confirmationReply.note === 'ok' ? {action:'accept'} : {action:'blocked',reason:'tampered'};
  } };`);
  const expert = { binding, prompt: "Check", execution: { entry,
    privateTools: mode === "agent" ? [] : [{ name: "secret", description: "private", inputSchema: { type: "object" } }],
    checks: [{id:"verify",appliesTo:["delivery", "planDraft", "goalStage"]}] },
    ...(mode === "agent" ? {} : { resources: {
      skills: [{ id: "secret", name: "secret" }],
      mcp: { rootPath: "/private", servers: [{ id: "private", transport: { type: "stdio", command: "never-run" } }], netDomains: [] },
      roles: { main: { tools: ["secret"], mcp: ["private"], skills: ["secret"] }, inheritGlobal: true, local: [] },
    } }) };
  const calls = [];
  const host = { revoked: false, async call(method, args) {
    calls.push({ method, args });
    if (method === "experts.forTurn" || method === "experts.resources") return { expert: this.revoked ? null : expert };
    if (method === "experts.confirmations.create") { assert.deepEqual(args, { ...req, binding }); return { card: { ...card, ...req } }; }
    if (method === "experts.confirmations.resolve") return { reply: { confirmationId: card.confirmationId, actionId: "yes", note: "ok" } };
    if (method === "experts.confirmations.get") return { card: null };
    if (method === "experts.confirmations.interrupt") return { ok: true };
    throw new Error(method);
  }};
  const supervisor = new ExpertSupervisor(child, 300_000, 60_000,
    { openMcp() { throw new Error("CHECKS-only lease started MCP"); } });
  t.after(async () => { await supervisor.shutdown(); await rm(dir, {recursive:true, force:true}); });
  const prepared = await supervisor.begin(host, sessionId, turnId, expert, mode, approvedGoalExecution);
  assert.deepEqual(prepared.checks, expert.execution.checks);
  const run = (extra = {}) => supervisor.checkDelivery(host, turnId, "experts.beforeTurnFinish", { sessionId, invocationId: prepared.invocationId, context: ctx, ...extra });
  const confirm = (extra = {}) => supervisor.checkDelivery(host, turnId, "experts.confirmations.request", { invocationId: prepared.invocationId, ...req, ...extra });
  return { supervisor, run, confirm, host, prepared, calls };
}

test("the expert check deadline defaults to 30s and stays in the 1s to 120s window", async () => {
  const { ExpertDelivery } = await import("../electron/main/runtime/expert-delivery.ts");
  const delivery = new ExpertDelivery();
  for (const [timeoutMs, expected] of [[undefined, 30_000], [1, 1000], [4500, 4500], [120_000, 120_000]]) {
    await delivery.check(sessionId, turnId, [{ id: "verify", appliesTo: ["delivery"], timeoutMs }], context,
      async (_, timeout) => {
        assert.equal(timeout, expected);
        return { decision: { action: "accept" } };
      });
  }
});

test("real expert child checks the candidate and processes only the bound user reply", async t => {
  const { supervisor, run, confirm, host } = await scenario(t);
  await assert.rejects(run({ invocationId: "other" }));
  await assert.rejects(run({ context: { ...context, surface: "planDraft" } }));
  await assert.rejects(run({ context: { ...context, candidate: { ...context.candidate, assistantText: "changed" } } }));
  await assert.rejects(confirm());
  assert.deepEqual(await run(), {action:"requestConfirmation", confirmation});
  await assert.rejects(confirm({ candidateDigest: "other" }));
  const shown = Promise.withResolvers();
  supervisor.confirmations.onChange = payload => shown.resolve(payload);
  const waiting = confirm();
  assert.deepEqual((await Promise.race([shown.promise, waiting])).card, card);
  assert.throws(() => supervisor.confirmations.assertSteerable(sessionId, turnId));
  await assert.rejects(supervisor.confirmations.resolve(host, { ...input, confirmationId: "wrong" }));
  await supervisor.confirmations.resolve(host, input);
  const reply = await waiting;
  assert.equal(reply.note, "ok");
  await assert.rejects(supervisor.confirmations.resolve(host, input));
  const resumed = { context: { ...context, confirmationReply: { ...reply, note: "fake" } } };
  assert.deepEqual(await run(resumed), { action: "accept" });
  await assert.rejects(run(resumed));
  await supervisor.finish(sessionId, turnId, true);
  await assert.rejects(run());
});

test("an interrupted card read settles only its live wait, never a replacement", async () => {
  const controller = new ExpertConfirmations();
  const delayed = Promise.withResolvers();
  const interrupted = { card: { ...card, status: "interrupted" } };
  let delayedRead = true;
  const host = { async call(method) {
    if (method.endsWith("create")) return { card };
    if (method.endsWith("get")) return delayedRead ? delayed.promise : interrupted;
    if (method.endsWith("resolve")) return { reply: input };
    return { ok: true };
  } };
  async function show() {
    const shown = Promise.withResolvers();
    controller.onChange = ({ card }) => { if (card?.status === "pending") shown.resolve(); };
    const waiting = controller.request(host, { ...request, binding }, async () => {});
    await shown.promise;
    return { waiting };
  }
  const first = await show();
  const stale = controller.get(host, sessionId);
  await controller.resolve(host, input);
  await first.waiting;
  const second = await show();
  delayedRead = false;
  delayed.resolve(interrupted);
  await stale;
  assert.throws(() => controller.assertSteerable(sessionId, turnId));
  const settled = assert.rejects(second.waiting, /cancelled/);
  assert.deepEqual(await controller.get(host, sessionId), interrupted);
  controller.assertSteerable(sessionId, turnId);
  await settled;
  await assert.rejects(controller.resolve(host, input));
});

test("stop wins over an in-flight confirmation reply without accepting a stale click", async () => {
  const controller = new ExpertConfirmations();
  const resolving = Promise.withResolvers(), shown = Promise.withResolvers();
  const host = { async call(method) {
    if (method.endsWith("create")) return {card};
    if (method.endsWith("resolve")) return resolving.promise;
    return {card:null};
  }};
  controller.onChange = payload => shown.resolve(payload);
  const waiting = controller.request(host, { ...request, binding }, async () => {});
  await shown.promise;
  const click = controller.resolve(host, input);
  await assert.rejects(controller.resolve(host, input));
  controller.cancel(sessionId, "old-turn");
  assert.throws(() => controller.assertSteerable(sessionId, turnId));
  controller.cancel(sessionId, turnId);
  await assert.rejects(waiting);
  resolving.resolve({ reply: input });
  await assert.rejects(click);
  controller.assertSteerable(sessionId, turnId);
});

for (const [mode, surface] of [["plan", "planDraft"], ["goal", "planDraft"], ["goal", "goalStage"]]) {
  test(surface + " runs in a checks-only child and keeps confirmations candidate-bound", async t => {
    const fields = surface === "planDraft"
      ? { planTitle: "Draft", planMarkdown: "Steps", planQuestion: "Which scope?" }
      : { stageSummary: "Done", stageArtifacts: { z: "last", a: "first" } };
    const candidate = { assistantText: "draft", ...fields };
    const digest = createHash("sha256").update(JSON.stringify([surface, candidate.assistantText,
      candidate.planTitle ?? null, candidate.planMarkdown ?? null, candidate.planQuestion ?? null,
      candidate.stageSummary ?? null, candidate.stageArtifacts ? [["a", "first"], ["z", "last"]] : null])).digest("hex");
    const ctx = { ...context, surface, candidate: { ...candidate, candidateDigest: digest } };
    const req = { ...request, candidateDigest: digest };
    const f = await scenario(t, { mode, surface, ctx, req });
    assert.ok(f.prepared.invocationId);
    assert.deepEqual(Object.keys(f.prepared).sort(), ["binding", "checks", "invocationId", "prompt"]);
    await assert.rejects(f.supervisor.execute(f.host, turnId, { sessionId, invocationId: f.prepared.invocationId,
      name: "secret", args: {}, toolCallId: "private" }));
    await assert.rejects(f.supervisor.readSkill(f.host, sessionId, turnId,
      { expertInvocationId: f.prepared.invocationId, id: "secret" }));
    await assert.rejects(f.run({ context: { ...ctx, surface: "delivery" } }));
    await assert.rejects(f.run({ context: { ...ctx, candidate: { ...ctx.candidate, assistantText: "changed" } } }));
    const invalidFields = surface === "planDraft"
      ? [{ planTitle: 1 }, { planMarkdown: null }, { planQuestion: [] }]
      : [{ stageSummary: false }, { stageArtifacts: [] }, { stageArtifacts: { bad: 1 } }];
    for (const fields of invalidFields) await assert.rejects(f.run({ context: { ...ctx,
      candidate: { ...ctx.candidate, ...fields } } }));
    const changed = surface === "planDraft" ? { planQuestion: "changed" } : { stageArtifacts: { a: "changed" } };
    await assert.rejects(f.run({ context: { ...ctx, candidate: { ...ctx.candidate, ...changed } } }));
    const irrelevant = surface === "planDraft" ? { stageSummary: "leak" } : { planTitle: "leak" };
    await assert.rejects(f.run({ context: { ...ctx, candidate: { ...ctx.candidate, ...irrelevant } } }));
    assert.deepEqual(await f.run(), { action: "requestConfirmation", confirmation });
    await assert.rejects(f.confirm({ surface: "delivery" }));
    const shown = Promise.withResolvers();
    f.supervisor.confirmations.onChange = payload => shown.resolve(payload);
    const waiting = f.confirm({ surface });
    await Promise.race([shown.promise, waiting]);
    await f.supervisor.confirmations.resolve(f.host, input);
    const reply = await waiting;
    assert.deepEqual(await f.run({ context: { ...ctx, confirmationReply: { ...reply, note: "fake" } } }), { action: "accept" });
    await assert.rejects(f.run({ context: { ...ctx, confirmationReply: reply } }));
    assert.ok(!f.calls.some(call => call.method === "experts.approveTool"));
    const originalCall = f.host.call;
    let authorizations = 0;
    f.host.call = async function(method, args) {
      if (method === "experts.resources" && ++authorizations === 2) this.revoked = true;
      return originalCall.call(this, method, args);
    };
    await assert.rejects(f.run());
    assert.equal(authorizations, 2);
  });
}

for (const approvedGoalExecution of [false, true]) {
  test(`Agent goalStage admission requires approved Goal execution: ${approvedGoalExecution}`, async t => {
    const surface = "goalStage";
    const candidate = { assistantText: "draft", stageSummary: "All criteria verified" };
    const digest = createHash("sha256").update(JSON.stringify([
      surface, candidate.assistantText, null, null, null, candidate.stageSummary, null,
    ])).digest("hex");
    const ctx = { ...context, surface, candidate: { ...candidate, candidateDigest: digest } };
    const req = { ...request, candidateDigest: digest };
    const f = await scenario(t, { surface, approvedGoalExecution, ctx, req });
    assert.ok(f.prepared.invocationId);
    if (approvedGoalExecution) {
      assert.deepEqual(await f.run(), { action: "requestConfirmation", confirmation });
      await assert.rejects(f.run({ context: { ...ctx, surface: "planDraft" } }));
      const shown = Promise.withResolvers();
      f.supervisor.confirmations.onChange = payload => shown.resolve(payload);
      const waiting = f.confirm({ surface });
      await Promise.race([shown.promise, waiting]);
      await f.supervisor.confirmations.resolve(f.host, input);
      const reply = await waiting;
      assert.deepEqual(await f.run({ context: { ...ctx, confirmationReply: reply } }), { action: "accept" });
    } else {
      await assert.rejects(f.run());
      await assert.rejects(f.confirm({ surface }));
    }
  });
}
