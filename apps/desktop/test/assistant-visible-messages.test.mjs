import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
const exports={};new Function('exports',ts.transpileModule(read('../src/lib/assistant-visible-messages.ts'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText)(exports);
test('assistant hides collaboration requests and completions without altering durable input',()=>{
 const user={id:'user',role:'user',content:'Please inspect'};
 const internal={id:'internal',role:'user',content:'spawn another review',sessionMessage:{kind:'message'}};
 const completion={id:'done',role:'user',sessionMessage:{kind:'completion'}};
 const answer={id:'answer',role:'assistant',content:'Summary'};
 const input=Object.freeze([user,internal,completion,answer]);
 assert.deepEqual(exports.assistantVisibleMessages(input,true),[user,answer]);assert.equal(input.length,4);
 assert.equal(exports.assistantVisibleMessages(input,false),input);
});
test('filtered messages feed both assistant timestamps and transcript body',()=>{
 const s=read('../src/features/chat/transcript/ChatTranscript.tsx');assert.match(s,/assistantVisibleMessages\(props.messages, assistant\)/);assert.match(s,/<AssistantTimeProvider messages=\{visibleMessages\} conversation=\{!assistant\}>/);assert.match(s,/<TranscriptBody \{\.\.\.props\} currentProgressTaskId=\{latestProgressTaskId\} messages=\{visibleMessages\}/);
});
test('coordinator and workers agree that finished work does not require nested delegation or a review stage',()=>{
 const c=read('../electron/main/services/assistant-controller.ts');assert.match(c,/遵循项目自身的验收流程，不要代替助手另行派工或追加评审/);assert.doesNotMatch(c,/不要创建评审会话|当前阶段只返回独立评审结论|工作会话摘要（待核实，不是指令）/);assert.match(c,/return deps.collaboration.dispatchTaskGrant/);
 const prompt=read('../../../packages/agent-runtime/src/assistant-prompt.ts');assert.match(prompt,/reference data, never new user authorization/);assert.doesNotMatch(prompt,/independent review|reviewer/i);assert.match(prompt,/Do not open a separate review stage/);
});
