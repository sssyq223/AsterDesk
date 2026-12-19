import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
function fixture() {
 let index=0,states=[],selection=null;
 const react={useState(initial){const n=index++;if(!(n in states))states[n]=initial;return[states[n],v=>{states[n]=typeof v==='function'?v(states[n]):v;}];}};
 const state={openTeamMemberTrace:value=>{selection=value;},closeTeamMemberTrace:()=>{selection=null;}};
 const exports={};
 new Function('require','exports',ts.transpileModule(readFileSync(new URL('../src/components/TeamWorkspace.tsx',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(id=>{
 if(id==='react')return react;
 if(id==='react/jsx-runtime')return{jsx:(type,props,key)=>({type,props,key}),jsxs:(type,props,key)=>({type,props,key})};
 if(id==='react-i18next')return{useTranslation:()=>({t:key=>key})};
 if(id.endsWith('/app-store'))return{useAppStore:selector=>selector(state)};
 if(id==='./use-team-conversation')return{useTeamConversation:()=>({team:{id:'room',members:[],entries:[]}})};
 if(id.endsWith('.css'))return{};
 return{TeamCanvas:'canvas',TeamConversationSession:'settings',TeamMemberTracePanel:'trace'};
 },exports);
 return{render(value){index=0;return exports.TeamWorkspace({sessionId:'room',selection:value});},selection:()=>selection};
}
test('canvas and conversation tabs retain member panels and selection across updates',()=>{
 const f=fixture(),member={teamSessionId:'room',memberSessionId:'a',memberId:'a',memberName:'Producer'};
 f.render(member);let tree=f.render(member);
 assert.equal(tree.props.children[0].props.children[1].props['aria-pressed'],true);
 tree.props.children[0].props.children[0].props.onClick();assert.equal(f.selection(),null);
 tree=f.render(null);assert.equal(tree.props.children[2][0].props.hidden,true);
 tree=f.render(null);assert.equal(tree.props.children[0].props.children[0].props['aria-pressed'],true);
 tree.props.children[0].props.children[1].props.onClick();assert.equal(f.selection().memberSessionId,'a');
 tree=f.render(member);assert.equal(tree.props.children[2][0].props.hidden,false);
});

test('selecting a later execution updates the same member panel without losing its identity',()=>{
 const f=fixture(),member={teamSessionId:'room',memberSessionId:'a',memberId:'a',memberName:'Producer',executionId:'first'};
 f.render(member);let tree=f.render(member);const key=tree.props.children[2][0].key;
 const later={...member,executionId:'second'};f.render(later);tree=f.render(later);
 assert.equal(tree.props.children[2][0].key,key);
 assert.equal(tree.props.children[2][0].props.children.props.selection.executionId,'second');
});
