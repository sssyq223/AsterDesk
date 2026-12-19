import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
const exports={};
const source=readFileSync(new URL('../src/components/team-canvas-layout.ts',import.meta.url),'utf8');
new Function('exports',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(exports);
const tasks=[{id:'A',assigneeId:'producer',brief:'Write evidence.json'},{id:'B',assigneeId:'analyst',brief:'Write rules.md'},{id:'C',assigneeId:'reviewer',brief:'Review both, write review.md',dependsOn:['A','B']},{id:'D',assigneeId:'leader',brief:'Publish summary',dependsOn:['C']}];
test('parallel tasks sit side by side above their join and final summary',()=>{
 const graph=exports.layoutTeamCanvas(tasks,[],[]),byId=new Map(graph.nodes.map(n=>[n.task.id,n]));
 assert.equal(byId.get('A').y,byId.get('B').y);assert.ok(byId.get('A').x<byId.get('B').x);
 assert.ok(byId.get('C').y>byId.get('A').y);assert.ok(byId.get('D').y>byId.get('C').y);
 assert.equal(byId.get('C').x+byId.get('C').width/2,graph.width/2);
 assert.equal(graph.edges.length,3);assert.ok(graph.edges.every(e=>!e.delivered));
});
test('solid edges require a uniquely matched claimed handoff and exclude plan notices',()=>{
 const deliveries=[{id:'notice',sourceMemberId:'producer',targetMemberId:'reviewer',status:'completed',startedAt:'now'},{id:'queued',sourceMemberId:'analyst',targetMemberId:'reviewer',status:'queued'}];
 let graph=exports.layoutTeamCanvas(tasks,deliveries,['notice']);assert.ok(graph.edges.every(e=>!e.delivered));
 graph=exports.layoutTeamCanvas(tasks,deliveries,[]);assert.equal(graph.edges.find(e=>e.from==='A').delivered,true);assert.equal(graph.edges.find(e=>e.from==='B').delivered,false);
});

test('compact task text retains its original negation rather than inventing a positive instruction',()=>{
 const caption=exports.teamTaskCaption({id:'C',assigneeId:'reviewer',brief:'不读取其他轮次产物。只有收到本轮路径后读取文件。'});
 assert.ok(caption.startsWith('不读取'));
});

test('accepted room summary settles only the terminal Leader node despite stale reported plan state',()=>{
 const team={status:'summary_complete',plan:{plan:{leaderId:'leader',tasks}}};
 assert.equal(exports.teamCanvasNodeState(team,tasks[3]).status,'completed');
 assert.equal(exports.teamCanvasNodeState(team,tasks[2]).status,'pending');
 team.status='discussion';assert.equal(exports.teamCanvasNodeState(team,tasks[3]).status,'pending');
});

test('five parallel tasks can join and fork again without confusing reused members',()=>{
 const workers=['a','b','c','d','e'];
 const flow=[{id:'P',assigneeId:'leader'},...workers.map(id=>({id,assigneeId:id,dependsOn:['P']})),
  {id:'J',assigneeId:'leader',dependsOn:workers},...workers.map(id=>({id:id+'2',assigneeId:id,dependsOn:['J']})),
  {id:'Z',assigneeId:'leader',dependsOn:workers.map(id=>id+'2')}];
 const run={executions:flow.map(t=>({id:'exec-'+t.id,taskId:t.id})),handoffs:[
  {sourceExecutionId:'exec-a',targetExecutionId:'exec-J',status:'coalesced'},
  {sourceExecutionId:'exec-a2',targetExecutionId:'exec-Z',status:'queued'}]};
 const graph=exports.layoutTeamCanvas(flow,[],[],run),node=id=>graph.nodes.find(n=>n.task.id===id);
 assert.equal(new Set(workers.map(id=>node(id).y)).size,1);
 assert.equal(new Set(workers.map(id=>node(id).x)).size,5);
 assert.ok(node('J').y>node('a').y);assert.ok(node('a2').y>node('J').y);assert.ok(node('Z').y>node('a2').y);
 assert.equal(graph.edges.filter(e=>e.delivered).length,1);
 assert.equal(graph.edges.find(e=>e.from==='a'&&e.to==='J').delivered,true);
 assert.equal(graph.edges.find(e=>e.from==='a2'&&e.to==='Z').delivered,false);
});
