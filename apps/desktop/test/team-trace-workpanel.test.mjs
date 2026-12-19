import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
const cache=new Map();
function load(path){if(cache.has(path))return cache.get(path);const exports={};cache.set(path,exports);
 new Function('require','exports',ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(id=>id.endsWith('/api')?{api:{}}:load(resolve(dirname(path),id+'.ts')),exports);return exports;
}
test('opening a member from a file tab keeps that tab and returns to the team canvas',()=>{
 const {createWorkPanelSlice}=load(fileURLToPath(new URL('../src/stores/slices/work-panel-slice.ts',import.meta.url)));
 let state={activeSessionId:'room',workPanelTabs:[{id:'file:one',kind:'file',resource:'one.md'}],activeWorkPanelTabId:'file:one',workPanelContexts:{},workPanelOpen:true};
 const actions=createWorkPanelSlice({get:()=>state,set:update=>{state={...state,...(typeof update==='function'?update(state):update)};},isSessionSelectionPending:()=>false});Object.assign(state,actions);
 actions.openTeamMemberTrace({teamSessionId:'room',memberSessionId:'member',memberName:'Producer',memberId:'p'});
 assert.equal(state.activeWorkPanelTabId,'team');assert.ok(state.workPanelTabs.some(t=>t.kind==='file'));assert.ok(state.workPanelTabs.some(t=>t.kind==='team'));
 state.subagentPanel={sessionId:"member",delegationId:"nested"};
 actions.closeTeamMemberTrace();assert.equal(state.subagentPanel,null);assert.equal(state.teamMemberTrace,null);assert.equal(state.activeWorkPanelTabId,'team');assert.equal(state.workPanelContexts.room.activeTabId,'team');
});
