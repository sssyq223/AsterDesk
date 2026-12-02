import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const catalogModule = {};
new Function('exports', ts.transpileModule(readFileSync(new URL('../../../packages/i18n/src/locales/en/index.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(catalogModule);
const translate = key => key.split('.').reduce((value, part) => value?.[part], catalogModule.en) ?? key;
const source=readFileSync(new URL('../src/components/UnifiedMemoryManager.tsx',import.meta.url),'utf8');
function harness(){
 const slots=[];let cursor=0,overlayCalls=0,closed=0;const calls=[];let resolve,reject;
 const pending=new Promise((ok,fail)=>{resolve=ok;reject=fail});
 const react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i]},useEffect(){}};
 const jsx=(type,props)=>({type,props});const exports={};
 const api={manageMemory:args=>{calls.push(args);return pending},memorySettingsSet:args=>{calls.push(args);return pending}};
 const require=name=>{
  if(name==='react')return react;
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
  if(name==='react-i18next')return {useTranslation:()=>({ i18n: { language: 'en' }, t: translate })};
  if(name.endsWith('/api'))return {api};
  if(name.endsWith('/blocking-overlay'))return {useBlockingOverlay:()=>overlayCalls++};
  if(name.endsWith('/app-store'))return {useAppStore:fn=>fn({sessions:[],projects:[],settings:{},sessionMeta:{}})};
  if(name.endsWith('/CentralDialog'))return {CentralDialog:'CentralDialog'};
  if(name.endsWith('.css'))return {};
  return {Button:'Button',Input:'Input',Textarea:'Textarea'};
 };
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 new Function('require','exports',js)(require,exports);
 const render=()=>exports.UnifiedMemoryManager({onClose:()=>closed++});
 return {render(){cursor=0;return render()},calls,resolve,reject,get overlayCalls(){return overlayCalls},get closed(){return closed}};
}
function nodes(tree){if(!tree||typeof tree!=='object')return [];if(Array.isArray(tree))return tree.flatMap(nodes);return [tree,...nodes(tree.props?.children)]}
function button(tree,label){const b=nodes(tree).find(n=>n.type==='Button'&&n.props.children===label);assert.ok(b,'button '+label);return b}
function search(tree){return nodes(tree).find(n=>n.props?.['aria-label']==='Search memories')}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
for(const failure of [false,true]) test(`saving blocks Enter, duplicate mutations and close; ${failure?'failure retains draft':'success unlocks'}`,async()=>{
 const h=harness();let tree=h.render();assert.equal(h.overlayCalls,1);
 button(tree,'Add memory').props.onClick();tree=h.render();
 nodes(tree).find(n=>n.props?.['aria-label']==='Title').props.onChange({target:{value:'Test title'}});tree=h.render(); nodes(tree).find(n=>n.type==='Textarea').props.onChange({target:{value:'Test content'}});tree=h.render();
 const oldSearch=search(tree);oldSearch.props.onChange({target:{value:'different query'}});tree=h.render();
 const save=button(tree,'Save');const oldClose=tree.props.onClose;
 save.props.onClick();save.props.onClick();oldClose();search(tree).props.onKeyDown({key:'Enter'});
 assert.equal(h.calls.length,1);assert.equal(h.closed,0);
 tree=h.render();assert.equal(search(tree).props.disabled,true);assert.ok(button(tree,'Save'));
 if(failure)h.reject(new Error('save failed'));else h.resolve({});
 await flush();tree=h.render();assert.equal(search(tree).props.disabled,false);
 if(failure){assert.ok(button(tree,'Save'));assert.ok(nodes(tree).some(n=>n.props?.role==='alert'))}
 else assert.ok(nodes(tree).some(n=>n.props?.role==='status'));
 tree.props.onClose();assert.equal(h.closed,1);
});
