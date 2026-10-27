import assert from "node:assert/strict";
import {register} from "node:module";
import {readFileSync} from "node:fs";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs",import.meta.url));
const {assertPromptAdmission}=await import("../electron/main/runtime/prompt-admission.ts");
test("active prompts are rejected before writes, while idle and explicit replacement remain allowed",()=>{
  assert.throws(()=>assertPromptAdmission("first",false),error=>error.errorCode==="AGENT_BUSY");
  assert.doesNotThrow(()=>assertPromptAdmission(undefined,false));
  assert.doesNotThrow(()=>assertPromptAdmission("first",true));
});
test("IPC invokes admission inside the operation lock and before beginning a turn",()=>{
  const source=readFileSync(new URL("../electron/main/ipc/agent-ipc.ts",import.meta.url),"utf8");
  const start=source.indexOf("handle(IPC.invoke.agentPrompt");
  const lock=source.indexOf("await acquireSessionOperation",start);
  const guard=source.indexOf("assertPromptAdmission(activeTurns.get",start);
  const begin=source.indexOf('host.call<{ turnId?: string }>("session.beginTurn"',start);
  assert(start<lock && lock<guard && guard<begin);
});
