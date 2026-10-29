import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=readFileSync(new URL('../src/components/AssistantPermissionSettings.tsx',import.meta.url),'utf8');
const settle=()=>new Promise(ok=>setImmediate(ok));
function harness({failure=false,loadFailure=false}={}) {
 const slots=[];let cursor=0,effects=[],busy=false,finish;
 const calls=[];const result=new Promise((resolve,reject)=>{finish=failure?()=>reject(Error('permission save failed')):()=>resolve({session:{id:'dedicated-assistant',mode:'agent',permissionMode:'auto'}})});
 const react={useState(value){const i=cursor++;if(!(i in slots))slots[i]=value;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(value){const i=cursor++;if(!(i in slots))slots[i]={current:value};return slots[i]},useEffect(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])){slots[i]=deps;effects.push(fn)}}};
 const api={assistantOpen:async()=>({sessionId:'dedicated-assistant'}),getSession:async(id,options)=>{calls.push(['read',id,options]);if(loadFailure)throw Error('offline');return{session:{id,mode:'agent',permissionMode:'ask'}}},configureSession:async(id,config)=>{calls.push(['save',id,config]);return result}};
 const jsx=(type,props)=>({type,props});const exports={};
 new Function('require','exports',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(name=>name==='react'?react:name==='react/jsx-runtime'?{jsx,jsxs:jsx}:name.endsWith('/api')?{api}:{Button:'Button'},exports);
 return {calls,finish,render(){cursor=0;effects=[];const tree=exports.AssistantPermissionSettings({busy,onBusyChange:value=>busy=value});effects.forEach(fn=>fn());return tree}};
}
function nodes(tree){if(!tree||typeof tree!=='object')return[];if(Array.isArray(tree))return tree.flatMap(nodes);return[tree,...nodes(tree.props?.children)]}
const find=(tree,type)=>nodes(tree).find(n=>n.type===type);
const apply=tree=>nodes(tree).find(n=>n.type==='Button'&&n.props.children==='应用执行权限');
async function ready(options){const h=harness(options);h.render();await settle();return h}
test('loads only the dedicated assistant; opening and selecting never grant authority',async()=>{
 const h=await ready();let tree=h.render();assert.equal(find(tree,'select').props.value,'ask');assert.equal(apply(tree).props.disabled,true);
 assert.deepEqual(h.calls,[['read','dedicated-assistant',{messageLimit:1,contentLimit:1}]]);
 find(tree,'select').props.onChange({target:{value:'auto'}});tree=h.render();assert.equal(apply(tree).props.disabled,true);apply(tree).props.onClick();assert.equal(h.calls.length,1);
 find(tree,'input').props.onChange({target:{checked:true}});tree=h.render();assert.equal(apply(tree).props.disabled,false);
 find(tree,'select').props.onChange({target:{value:'inherit'}});tree=h.render();assert.equal(find(tree,'input').props.checked,false);assert.equal(apply(tree).props.disabled,true);
});
test('explicit consent applies only source permission, prevents duplicates and reconciles success',async()=>{
 const h=await ready();find(h.render(),'select').props.onChange({target:{value:'auto'}});find(h.render(),'input').props.onChange({target:{checked:true}});
 const button=apply(h.render());button.props.onClick();button.props.onClick();assert.equal(h.calls.filter(c=>c[0]==='save').length,1);
 assert.deepEqual(h.calls[1],['save','dedicated-assistant',{mode:'agent',permissionMode:'auto'}]);assert.equal(find(h.render(),'select').props.disabled,true);
 h.finish();await settle();const tree=h.render();assert.equal(find(tree,'select').props.value,'auto');assert.equal(apply(tree).props.disabled,true);assert.ok(nodes(tree).some(n=>n.props?.role==='status'));
});
test('save failure retains selected mode and confirmation for retry without claiming success',async()=>{
 const h=await ready({failure:true});find(h.render(),'select').props.onChange({target:{value:'auto'}});find(h.render(),'input').props.onChange({target:{checked:true}});apply(h.render()).props.onClick();h.finish();await settle();const tree=h.render();
 assert.equal(find(tree,'select').props.value,'auto');assert.equal(find(tree,'input').props.checked,true);assert.equal(apply(tree).props.disabled,false);assert.ok(nodes(tree).some(n=>n.props?.role==='alert'));assert.ok(!nodes(tree).some(n=>n.props?.role==='status'));
});
test('load failure cannot save any permission',async()=>{
 const h=await ready({loadFailure:true});const tree=h.render();assert.equal(find(tree,'select').props.disabled,true);assert.equal(apply(tree).props.disabled,true);apply(tree).props.onClick();assert.equal(h.calls.filter(c=>c[0]==='save').length,0);
});
test('persona dialog shares its synchronous close guard and includes selector in focus trap',()=>{
 const dialog=readFileSync(new URL('../src/components/AssistantPersonaDialog.tsx',import.meta.url),'utf8');assert.match(dialog,/AssistantPermissionSettings busy=\{busy\}/);assert.match(dialog,/saving.current = value; setBusy\(value\)/);assert.match(dialog,/select:not\(:disabled\)/);
});
