import assert from "node:assert/strict";
import {register} from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs",import.meta.url));
const {assistantVisibleParts,assistantToolFailure}=await import("../src/features/chat/transcript/assistant-visible-parts.ts");
const reply=(id,content)=>({kind:"message",message:{id,role:"assistant",content}});
const error=id=>({message:{id,role:"tool",toolStatus:"error",content:JSON.stringify({content:[{type:"text",text:"Cross-project read access is disabled"}],details:{}})}});
test("tool errors are readable, deduplicated and stay before later replies",()=>{
 const result=assistantVisibleParts([reply("a","Checking"),{kind:"activity",items:[error("b"),error("c"),error("d")]},reply("e","**Result**")]);
 assert.deepEqual(result.map(x=>x.kind),["message","error","message"]);
 assert.equal(result[1].text,"跨项目只读访问未开启。请点助理顶部的记忆按钮，在记忆管理中勾选“允许助理跨项目、跨会话只读检索记忆”，然后重新提问。此权限不允许修改或执行操作。");
 assert.equal(result[2].message.content,"**Result**");
 assert(!JSON.stringify(result).includes('details'));
});
test("hidden tool payloads and reasoning never become assistant replies",()=>{
 assert.deepEqual(assistantVisibleParts([{kind:"activity",items:[{message:{id:"ok",content:"secret payload",toolStatus:"success"}}]}, {kind:"message",message:{id:"user",role:"user",content:"hello"}}]),[]);
 assert.equal(assistantToolFailure({content:'{"internal":"payload"}'}),"这次操作未成功；不代表后续尝试或整个任务失败。");
 assert.equal(assistantToolFailure({toolStatus:"denied"}),"这项操作未获授权，未执行。");
});

const decision = (id, extra = {}) => ({ id, role: "tool", toolName: "asktool", toolCallId: `call-${id}`, toolStatus: "success", content: "", ...extra });
const activity = (...messages) => ({ kind: "activity", items: messages.map(message => ({ message })) });
test("decision receipts retain activity order and dedupe by call ID and row ID", () => {
 const first = decision("choice");
 const result = assistantVisibleParts([reply("before", "Checking"), activity(first,
  { ...first, id: "duplicate-call" }, { ...first, toolCallId: "duplicate-id" },
  decision("next"), { id: "hidden", role: "tool", toolName: "Read", toolStatus: "success", content: "private" }), reply("after", "Done")]);
 assert.deepEqual(result.map(part => part.kind), ["message", "decision", "decision", "message"]);
 assert.equal(result[1].message, first);
 assert.equal(result[2].message.id, "next");
});
test("truncated and failed decisions keep one receipt, not an extra generic error", () => {
 const preview = decision("preview", { displayTruncated: true });
 const failed = decision("failed", { toolStatus: "error", error: { message: "private error" } });
 const result = assistantVisibleParts([activity(preview, failed, failed)]);
 assert.deepEqual(result.map(part => part.kind), ["decision", "decision"]);
 assert.equal(result[0].message, preview);
});
test("pending requests and non-exact tool names do not become decision history", () => {
 assert.deepEqual(assistantVisibleParts([activity(
  decision("pending", { toolStatus: "running", toolArgs: { questions: [{ question: "Choose?", options: ["A"] }] } }),
  decision("not-result", { toolStatus: undefined }),
  decision("case", { toolName: "AskTool" }),
  decision("other", { toolName: "Bash" }),
  decision("prose", { role: "assistant", content: "You answered A" }),
 )]), []);
});
