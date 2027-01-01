import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=readFileSync(new URL('../src/components/AssistantModelSettings.tsx',import.meta.url),'utf8');
const settle=()=>new Promise(ok=>setImmediate(ok));
function harness({failure=false,loadFailure=false,running=false}={}) {
 const slots=[];let cursor=0,effects=[],busy=false,ready=false,saved=0;
 const calls=[];let session={id:'dedicated-assistant',mode:'agent',permissionMode:'ask',providerId:'p',modelId:'a',thinkingLevel:'off'};
 const react={useState(value){const i=cursor++;if(!(i in slots))slots[i]=value;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(value){const i=cursor++;if(!(i in slots))slots[i]={current:value};return slots[i]},useEffect(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])){slots[i]=deps;effects.push(fn)}}};
 const api={assistantOpen:async()=>({sessionId:session.id}),getSession:async(id,options)=>{calls.push(['read',id,options]);if(loadFailure)throw Error('offline');return{session}},listProviders:async()=>({providers:[{id:'p',enabled:true,name:'Provider',models:[{id:'a'},{id:'b'}]}]}),getSettings:async()=>({}),configureSession:async(id,config)=>{calls.push(['save',id,config]);if(failure)throw Error('save failed');session={...session,...config};return{session}}};
 const useAppStore=fn=>fn({runningSessions:running?{[session.id]:true}:{},agentStatuses:{}});useAppStore.getState=()=>({refreshSessions:async()=>{}});
 const jsx=(type,props)=>({type,props});const exports={};
 new Function('require','exports',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(name=>name==='react'?react:name==='react/jsx-runtime'?{jsx,jsxs:jsx}:name==='@asterdesk/shared'?{initialThinkingLevelForBinding:()=> 'off',sessionThinkingMenuLevels:()=>['off','high']}:name.endsWith('/api')?{api}:name.endsWith('/app-store')?{useAppStore}:{AssistantPermissionSettings:'Permission'},exports);
 const onReadyChange=value=>ready=value;
 return {calls,get ready(){return ready},get saved(){return saved},setFailure(value){failure=value},render(){cursor=0;effects=[];const tree=exports.AssistantModelSettings({busy,isBusy:()=>busy,onBusyChange:value=>busy=value,onReadyChange,onSaved:()=>saved++});effects.forEach(fn=>fn());return tree}};
}
function nodes(tree){if(!tree||typeof tree!=='object')return[];if(Array.isArray(tree))return tree.flatMap(nodes);return[tree,...nodes(tree.props?.children)]}
const field=(tree,id)=>nodes(tree).find(n=>n.props?.id===id);
const permission=tree=>nodes(tree).find(n=>n.type==='Permission');
const submit=tree=>tree.props.onSubmit({preventDefault(){}});
const writes=h=>h.calls.filter(c=>c[0]==='save');
async function ready(options){const h=harness(options);h.render();await settle();h.render();return h}
test('opening and selecting only draft; full access and inherit require explicit consent',async()=>{
 const h=await ready();assert.equal(h.ready,false);assert.equal(writes(h).length,0);
 permission(h.render()).props.onChange('auto');let tree=h.render();assert.equal(h.ready,false);submit(tree);await settle();assert.equal(writes(h).length,0);
 permission(tree).props.onConsentChange(true);tree=h.render();assert.equal(h.ready,true);
 permission(tree).props.onChange('inherit');tree=h.render();assert.equal(permission(tree).props.consent,false);assert.equal(h.ready,false);
});
test('one Save applies both drafts once to dedicated assistant and uses current mode',async()=>{
 const h=await ready();field(h.render(),'assistant-model').props.onChange({target:{value:'["p","b"]'}});
 permission(h.render()).props.onChange('auto');permission(h.render()).props.onConsentChange(true);
 const tree=h.render();submit(tree);submit(tree);await settle();
 assert.deepEqual(writes(h),[['save','dedicated-assistant',{mode:'agent',providerId:'p',modelId:'b',thinkingLevel:'off',permissionMode:'auto'}]]);assert.equal(h.saved,1);
 h.render();assert.equal(h.ready,false);
});
test('model-only save omits authority; permission-only save omits model fields',async()=>{
 const model=await ready();field(model.render(),'assistant-thinking').props.onChange({target:{value:'high'}});submit(model.render());await settle();assert.equal('permissionMode' in writes(model)[0][2],false);
 const p=await ready();permission(p.render()).props.onChange('accept-edits');submit(p.render());await settle();assert.deepEqual(writes(p)[0][2],{mode:'agent',permissionMode:'accept-edits'});
});
test('save failure retains combined draft and consent for retry',async()=>{
 const h=await ready({failure:true});permission(h.render()).props.onChange('auto');permission(h.render()).props.onConsentChange(true);submit(h.render());await settle();let tree=h.render();assert.equal(h.saved,0);assert.equal(h.ready,true);assert.equal(permission(tree).props.consent,true);assert.equal(permission(tree).props.value,'auto');assert.ok(nodes(tree).some(n=>n.props?.role==='alert'));
 h.setFailure(false);submit(tree);await settle();assert.equal(h.saved,1);
});
test('loading failure and running assistant cannot write',async()=>{
 for(const options of [{loadFailure:true},{running:true}]){const h=await ready(options);permission(h.render()).props.onChange('accept-edits');submit(h.render());await settle();assert.equal(writes(h).length,0);assert.equal(h.ready,false);}
});
test('mounted tabs share compact footer Save and synchronous close guard',()=>{
 const dialog=readFileSync(new URL('../src/components/AssistantPersonaDialog.tsx',import.meta.url),'utf8');assert.match(dialog,/form="assistant-configuration-form"/);assert.match(dialog,/saving.current = value; setBusy\(value\)/);assert.equal((dialog.match(/role="tabpanel"/g)||[]).length,5);assert.match(dialog,/assistant-panel-wake/);assert.match(dialog,/assistant-panel-voice/);assert.equal(source.includes('应用模型设置'),false);
 const fields=readFileSync(new URL('../src/components/AssistantPermissionSettings.tsx',import.meta.url),'utf8');assert.equal(fields.includes('configureSession'),false);assert.equal(fields.includes('应用执行权限'),false);
});
