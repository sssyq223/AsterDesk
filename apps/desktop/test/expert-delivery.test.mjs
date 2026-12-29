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

async function scenario(t) {
  const dir = await mkdtemp(join(tmpdir(), "expert-delivery-"));
  const entry = join(dir, "entry.mjs");
  await writeFile(entry, `export const checks = { verify(context, api) {
    if (api.sessionId !== context.sessionId || context.candidate.assistantText !== 'draft') return null;
    if (!context.confirmationReply) return {action:'requestConfirmation', confirmation:${JSON.stringify(confirmation)}};
    return context.confirmationReply.note === 'ok' ? {action:'accept'} : {action:'blocked',reason:'tampered'};
  } };`);
  const expert = { binding, prompt: "Check", execution: { entry, privateTools: [], checks: [{id:"verify",appliesTo:["delivery"]}] } };
  const host = { async call(method, args) {
    if (method === "experts.forTurn") return { expert };
    if (method === "experts.confirmations.create") { assert.deepEqual(args, { ...request, binding }); return { card }; }
    if (method === "experts.confirmations.resolve") return { reply: { confirmationId: card.confirmationId, actionId: "yes", note: "ok" } };
    if (method === "experts.confirmations.get") return { card: null };
    if (method === "experts.confirmations.interrupt") return { ok: true };
    throw new Error(method);
  }};
  const supervisor = new ExpertSupervisor(child);
  t.after(async () => { await supervisor.shutdown(); await rm(dir, {recursive:true, force:true}); });
  const prepared = await supervisor.begin(host, sessionId, turnId, expert);
  assert.deepEqual(prepared.checks, expert.execution.checks);
  const run = (extra = {}) => supervisor.checkDelivery(host, turnId, "experts.beforeTurnFinish", { sessionId, invocationId: prepared.invocationId, context, ...extra });
  const confirm = (extra = {}) => supervisor.checkDelivery(host, turnId, "experts.confirmations.request", { invocationId: prepared.invocationId, ...request, ...extra });
  return { supervisor, run, confirm, host };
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
