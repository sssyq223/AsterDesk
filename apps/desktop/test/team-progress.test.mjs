import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
const source = readFileSync(new URL('../src/components/team-conversation-actions.ts', import.meta.url), 'utf8');
const exports = {};
new Function('exports', ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(exports);
test('one progress card per stable root keeps separate rounds and public Leader replies', () => {
 const team={id:'room',members:[{id:'lead',sessionId:'room',name:'Leader'},{id:'a',sessionId:'a',name:'Producer'}],entries:[
 {id:'q',speakerKind:'user',text:'Build',createdAt:'2026-12-18T00:00:00Z'},
 {id:'r',speakerKind:'member',speakerMemberId:'a',text:'Long report',createdAt:'2026-12-18T00:00:02Z'},
 {id:'s',speakerKind:'leader',kind:'summary',text:'Done',createdAt:'2026-12-18T00:00:03Z'}],activity:[
 {id:'d1',roundId:'turn1',sourceMemberId:'lead',targetMemberId:'a',status:'completed',createdAt:'2026-12-18T00:00:01Z'},
 {id:'d2',roundId:'turn1',sourceMemberId:'a',targetMemberId:'lead',status:'completed',createdAt:'2026-12-18T00:00:02Z'},
 {id:'d3',roundId:'turn2',sourceMemberId:'lead',targetMemberId:'a',status:'running',createdAt:'2026-12-18T00:01:00Z'}]};
 const rows=exports.projectTeamProgress([],team);
 assert.equal(rows.filter(r=>r.teamProgress).length,2);
 assert.equal(rows.filter(r=>r.teamProgress?.roundId==='turn1').length,1);
 assert.ok(!rows.some(r=>r.content==='Long report'));
 assert.ok(rows.some(r=>r.content==='Done'));
 assert.equal(team.entries.length,3);
});

test('a cancelled duplicate notice cannot hide running or completed member execution', () => {
 const notices=[{id:'work',status:'running',startedAt:'2026-12-18T00:00:00Z'},{id:'duplicate',status:'cancelled'}];
 assert.equal(exports.teamMemberExecution(notices).id,'work');
 notices[0].status='completed';assert.equal(exports.teamMemberExecution(notices).id,'work');
});

test('coordination payloads and tools stay out of the compact discussion while streaming Leader text remains readable',()=>{
 const stamp='2026-12-18T00:00:00Z';
 const team={id:'room',members:[{id:'lead',sessionId:'room',name:'Leader'},{id:'a',sessionId:'a',name:'Producer'}],entries:[{id:'notice',speakerKind:'leader',speakerMemberId:'lead',text:'Full plan body',deliveries:[{memberId:'a',status:'completed'}],createdAt:stamp}]};
 const rows=exports.projectTeamProgress([{id:'tool',role:'tool',content:'Full tool args',status:'streaming',createdAt:stamp},{id:'reply',role:'assistant',content:'Verifying',status:'streaming',createdAt:stamp}],team);
 assert.equal(rows.length,1);assert.equal(rows[0].content,'Verifying');assert.equal(rows[0].role,'system');assert.equal(rows[0].discussion.leader,true);
});
