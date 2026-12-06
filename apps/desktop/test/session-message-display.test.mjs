import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { sessionMessageDisplayText as display } from "../src/lib/session-message-display.ts";
const origin = {kind:"completion",sourceSessionId:"worker",messageId:"callback",replyToMessageId:"task"};
const data = {sessionId:"worker",messageId:"task",turnId:"turn",status:"completed",result:"协作测试成功",error:null};
const label = key => key;
const run = value => display(JSON.stringify(value), origin, label);
test("completed report shows result only without changing source", () => {
 assert.equal(run(data), "协作测试成功");
 assert.equal(data.turnId, "turn");
 assert.equal(run({...data,result:""}), "sessionCollaboration.statusCompleted");
});
test("failures cancellation and interruption retain status and reason", () => {
 for(const status of ["failed","cancelled","interrupted"]) {
  const text = run({...data,status,error:"connection lost",result:"partial result"});
  assert.match(text,/connection lost/);assert.match(text,/partial result/);
  assert.match(text,/sessionCollaboration.status/);
 }
 assert.match(run({...data,error:"inconsistent error"}), /inconsistent error/);
});
test("ordinary JSON, unknown formats and mismatched origins remain unchanged", () => {
 const content=JSON.stringify(data);
 assert.equal(display(content,undefined,label),content);
 assert.equal(display(content,{...origin,kind:"task"},label),content);
 assert.equal(display(content,{...origin,sourceSessionId:"other"},label),content);
 assert.equal(display(content,{...origin,replyToMessageId:"other"},label),content);
 for(const v of [null,[],{...data,status:"queued"},{...data,result:{nested:1}}]) assert.equal(run(v),JSON.stringify(v));
 assert.equal(display("plain report",origin,label),"plain report");
});
test("origin sits inside hover actions, not above bubble; alignment is shared", () => {
 const row=readFileSync(new URL("../src/features/chat/transcript/MessageRow.tsx",import.meta.url),"utf8");
 assert.ok(row.indexOf('<SessionMessageOrigin origin=')>row.indexOf('<div className="message-actions">'));
 assert.match(row, /<SessionReferenceText text=\{displayContent\}/);
 assert.match(row, /<LinkifiedText text=\{text\} sourceOffset=\{sourceOffset\}/);
 assert.match(row, /<CopyButton text=\{displayContent\}/);
 const css=readFileSync(new URL("../../../packages/chat-ui/src/messages.css",import.meta.url),"utf8");
 for(const suffix of ["", " .message-line", " .message-actions"]) {
  assert.ok(css.includes(`.message-row.user${suffix},\n.message-row.session-message${suffix} {`));
 }
 assert.match(css,/\.session-message-origin \{\s*display: flex;/);
 assert.match(css,/\.message-row:focus-within \.message-actions/);
});

test("source label omits internal session ids but retains navigation", () => {
 const source=readFileSync(new URL("../src/features/chat/transcript/SessionMessageOrigin.tsx",import.meta.url),"utf8");
 assert.doesNotMatch(source,/session-message-session-id/);
 assert.ok(source.includes('title={name}'));
 assert.ok(source.includes('origin.sourceTitle?.trim() || t("sessionCollaboration.agentMessage")'));
 assert.ok(source.includes('selectSession(origin.sourceSessionId)'));
 assert.ok(source.includes('t("sessionCollaboration.receivedFrom", { name })'));
});
