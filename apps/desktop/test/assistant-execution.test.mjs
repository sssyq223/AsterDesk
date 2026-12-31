import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { assistantProgress, toolIdentifier, toolOutcome } = await import("../src/features/chat/transcript/assistant-execution.ts");
const frame = (id, extra) => ({ id, role: "assistant", status: "streaming", createdAt: new Date(100).toISOString(), content: "", ...extra });
const tool = (id, extra) => frame(id, { role: "tool", toolName: "MemorySearch", toolStatus: "running", ...extra });
const turn = (...messages) => buildTranscriptEntries([frame("u", { role: "user", content: "Hello" }), ...messages]).entries[1];

test("retry, interaction, search and response have distinct live signals", () => {
  const entry = turn(frame("a", { thinking: "one" }));
  assert.equal(assistantProgress({}).key, "chat.waitingForModel");
  assert.equal(assistantProgress({ entry }).key, "chat.thinking");
  assert.notEqual(assistantProgress({ entry }).signal, assistantProgress({ entry: turn(frame("a", { thinking: "more" })) }).signal);
  for (const activity of [{phase:"retrying", attempt:1, since:200},{phase:"waiting-model",retryAttempt:1,since:200},{phase:"waiting-subagents",since:200,subagentCount:1}]) {
    assert.equal(assistantProgress({entry,activity}).activity,activity);
    assert.equal(assistantProgress({entry,activity,waitingFor:"confirmation"}).key,"chat.awaitingConfirmation");
    assert.equal(assistantProgress({entry,activity,waitingFor:"answer"}).key,"chat.awaitingReply");
  }
  const hostedSearch = { status: "searching", rounds: [{id:"r",status:"searching",sources:[]}] };
  assert.equal(assistantProgress({entry:turn(frame("s", { hostedSearch }))}).key,"chat.webSearching");
  assert.equal(assistantProgress({entry:turn(frame("a", {thinking:"one",content:"answer"}))}).key,"chat.writingReply");
});

test("parallel tools, steering and stopped calls preserve safe outcomes", () => {
  const active = assistantProgress({ entry: turn(tool("a"),tool("b"),frame("g",{role:"user",steering:true,content:"guide"})) });
  assert.equal(active.tool,"MemorySearch");
  assert.equal(active.count,2);
  assert.equal(toolIdentifier(tool("a",{toolName:"tool PRIVATE_ARG"})),undefined);
  assert.equal(toolIdentifier(tool("a",{toolName:"plugin_pi_session_orchestrator_SessionTask"})),"SessionTask");
  assert.equal(toolOutcome(tool("a"),false),"chat.turnStopped");
  assert.equal(toolOutcome(tool("a",{toolStatus:"denied"}),false),"chat.toolDenied");
  assert.equal(toolOutcome(tool("a",{isError:true}),true),"chat.toolFailed");
  assert.equal(assistantProgress({entry:turn(tool("a",{toolStatus:"success"}))}).key,"chat.waitingForModel");
});

test("rule review stays distinct from execution failure in the execution list", () => {
  const message=tool("review",{toolStatus:"error",isError:true,
    toolResult:{details:{errorCode:"INSTRUCTIONS_REVIEW_REQUIRED"}}});
  assert.equal(toolOutcome(message,true),"chat.toolReviewRules");
  assert.equal(toolOutcome(message,false),"chat.toolReviewRules");
  assert.equal(toolOutcome({...message,toolResult:{details:{errorCode:"INSTRUCTIONS_RESOLUTION_FAILED"}}},true),"chat.toolFailed");
});
