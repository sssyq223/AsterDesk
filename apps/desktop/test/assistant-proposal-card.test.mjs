import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const source=readFileSync(new URL('../src/components/AssistantProposalCard.tsx',import.meta.url),'utf8');
function harness(proposal){
 const slots=[];let cursor=0;const calls=[];
 const jsx=(type,props)=>typeof type==='function'?type(props):({type,props});const exports={};
 const require=name=>{
  if(name==='react')return {useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return [slots[i],value=>slots[i]=value]}};
  if(name==='react-i18next')return {useTranslation:()=>({t:(_key,options)=>options.defaultValue})};
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
  return {Button:'Button'};
 };
 new Function('require','exports',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(require,exports);
 return {calls,render(busy=false, extra={}){cursor=0;return exports.ProposalCard({proposal,projectPath:'D:/repo',busy,...extra,onConfirm:(id,options)=>calls.push([id,options]),onDiscard(){}})}};
}
function nodes(tree){if(!tree||typeof tree!=='object')return [];if(Array.isArray(tree))return tree.flatMap(nodes);return [tree,...nodes(tree.props?.children)]}
const find=(tree,type)=>nodes(tree).find(n=>n.type===type);
const checkbox=(tree,name)=>nodes(tree).find(n=>n.type==='input'&&n.props.name===name);
const proposal={requestId:'p',sourceSessionId:'assistant',title:'Task',objective:'Inspect',acceptance:'Report',createdAt:1,sessionId:'old',candidates:[{sessionId:'old',summary:'Existing context',reusable:true},{sessionId:'busy',summary:'Busy context',reusable:false}]};
const immediate={startAt:null,modelKey:null,thinkingLevel:null};
test('first confirmation includes selection; changing it requires renewed consent',()=>{
 const h=harness(proposal);let tree=h.render();
 assert.equal(find(tree,'select').props.value,'old');
 assert.equal(find(tree,'Button').props.disabled,true);
 checkbox(tree,'consent').props.onChange({target:{checked:true}});tree=h.render();
 find(tree,'Button').props.onClick();assert.deepEqual(h.calls,[['old',immediate]]);
 find(tree,'select').props.onChange({target:{value:''}});tree=h.render();
 assert.equal(checkbox(tree,'consent').props.checked,false);assert.equal(find(tree,'Button').props.disabled,true);
 find(tree,'Button').props.onClick();assert.deepEqual(h.calls,[['old',immediate]]);
 checkbox(tree,'consent').props.onChange({target:{checked:true}});tree=h.render();find(tree,'Button').props.onClick();
 assert.deepEqual(h.calls,[['old',immediate],[null,immediate]]);
 tree=h.render(true);assert.equal(find(tree,'select').props.disabled,true);find(tree,'Button').props.onClick();assert.equal(h.calls.length,2);
});
test('missing or unavailable recommendation cannot be confirmed',()=>{
 for(const sessionId of ['missing','busy']){
  const h=harness({...proposal,sessionId});let tree=h.render();
  assert.equal(checkbox(tree,'consent').props.disabled,true);
  checkbox(tree,'consent').props.onChange({target:{checked:true}});tree=h.render();
  assert.equal(find(tree,'Button').props.disabled,true);find(tree,'Button').props.onClick();assert.deepEqual(h.calls,[]);
 }
});
test('no review choice remains and switching the trigger mode invalidates consent',()=>{
 const h=harness(proposal);
 const tree=h.render();
 assert.equal(checkbox(tree,'independentReview'),undefined);
 assert.equal(nodes(tree).some(n=>n.type==='input'&&n.props.name==='review'),false);
 checkbox(tree,'consent').props.onChange({target:{checked:true}});
 find(h.render(),'Button').props.onClick();
 assert.deepEqual(h.calls,[['old',immediate]]);
 const scheduledMode=nodes(h.render()).find(n=>n.type==='button'&&n.props.children==='定时派工');
 scheduledMode.props.onClick();
 assert.equal(checkbox(h.render(),'consent').props.checked,false);
 assert.equal(find(h.render(),'Button').props.disabled,true);
});
test('embedded mode omits duplicate header when rendered inside a collapsible proposal fold',()=>{
 const h=harness(proposal);
 assert.ok(find(h.render(false),'header'));
 assert.equal(find(h.render(false,{embedded:true}),'header'),undefined);
});
