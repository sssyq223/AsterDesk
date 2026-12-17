import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {assistantTools} from '../electron/main/runtime/assistant-tools.ts';
import {projectPathsForNewSessions,groupSidebarSessions} from '../src/lib/sidebar-session-groups.ts';
const source=readFileSync(new URL('../electron/main/runtime/session-launch.ts',import.meta.url),'utf8');
const tool='plugin_pi_session_orchestrator_SessionTask';
// Evaluate the real launch expression, including plugin scope checks and metadata mapping.
const launchAst=ts.createSourceFile('session-launch.ts',source,ts.ScriptTarget.Latest,true);
function launchTools(...args) {
 const expressions=[];
 function visit(node) {
  if(ts.isPropertyAssignment(node)&&node.name.getText(launchAst)==='pluginTools') expressions.push(node.initializer);
  ts.forEachChild(node,visit);
 }
 visit(launchAst);
 assert.equal(expressions.length,1,'session-launch.ts must define exactly one pluginTools expression');
 assert.ok(ts.isArrayLiteralExpression(expressions[0]),'pluginTools must remain an array expression');
 const compiled=ts.transpileModule('module.exports = (assistantCoordinator, plugins, pluginActiveInProject, projectPath, userMcpTools) => ('+expressions[0].getText(launchAst)+');',{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
 const module={exports:{}};new Function('module','assistantTools',compiled)(module,assistantTools);
 return module.exports(...args);
}
const catalog=[{pluginId:'pi.session-orchestrator',fullName:tool,description:'original',schema:{type:'object'},risk:'medium',planSafeActions:['list']},{pluginId:'pi.browser',fullName:'plugin_pi_browser_Browser'},{pluginId:'evil',fullName:tool}];
test('assistant receives original scoped collaboration schema and no unrelated executor plugins',()=>{
 const result=launchTools(true,{getTools:()=>catalog},()=>true,null,[{fullName:'mcp_execute'}]);
 assert.deepEqual(result.map(t=>t.name),['send_voice','AssistantReminder','AssistantStatus','AssistantProposeTask',tool]);
 const collaboration=result.find(t=>t.name===tool);
 assert.equal(collaboration.parameters,catalog[0].schema);assert.equal(collaboration.risk,'medium');assert.deepEqual(collaboration.planSafeActions,['list']);
});
test('disabled or out-of-scope collaboration is not manufactured',()=>{
 assert.deepEqual(launchTools(true,{getTools:()=>catalog},()=>false,null,[]).map(t=>t.name),['send_voice','AssistantReminder','AssistantStatus','AssistantProposeTask']);
 assert.deepEqual(launchTools(true,{getTools:()=>[]},()=>true,null,[]).map(t=>t.name),['send_voice','AssistantReminder','AssistantStatus','AssistantProposeTask']);
});
test('ordinary sessions retain their original plugin and MCP tools',()=>{
 const result=launchTools(false,{getTools:()=>catalog.slice(0,2)},()=>true,null,[{fullName:'mcp_execute'}]);assert.deepEqual(result.map(t=>t.name),[tool,'plugin_pi_browser_Browser','mcp_execute']);
});
test('collaboration refresh reveals new worktrees in normal groups without reopening closed old projects',()=>{
 const app=readFileSync(new URL('../src/features/app/useAppShellRuntime.tsx',import.meta.url),'utf8');
 const expression=app.match(/const revealImportedProjects =([\s\S]*?);/)[1];
 const reveal=Function('event',`return (${expression})`);assert.equal(reveal({reason:'session.collaboration'}),true);assert.equal(reveal({reason:'title'}),false);
 const old={id:'closed',projectPath:'D:/closed'},fresh={id:'worker',projectPath:'D:/worktree'},temporary={id:'nonproject'};
 assert.deepEqual(projectPathsForNewSessions([old],[old,fresh,temporary]),['D:/worktree']);
 assert.deepEqual(projectPathsForNewSessions([old,fresh,temporary],[old,fresh,temporary]),[]);
 assert.deepEqual(groupSidebarSessions([old,fresh,temporary],'D:/worktree').temporarySessions,[temporary]);
});
