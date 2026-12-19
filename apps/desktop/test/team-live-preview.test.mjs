import test from 'node:test';import assert from 'node:assert/strict';import ts from 'typescript';import {readFileSync,existsSync} from 'node:fs';import {dirname,resolve} from 'node:path';import {fileURLToPath} from 'node:url';import {createRequire} from 'node:module';
const src=fileURLToPath(new URL('../src/',import.meta.url));
function fixture(){
 let index=0,states=[],effects=[],listener;const reads=[],cache=new Map(),store={agentStatuses:{member:{activity:{phase:'waiting-model',since:0}}},showToast(){}};
 const react={useState(initial){const n=index++;if(!(n in states))states[n]=typeof initial==='function'?initial():initial;return[states[n],v=>states[n]=typeof v==='function'?v(states[n]):v];},useRef(initial){return states[index++]??={current:initial};},useCallback(fn){index++;return fn;},useEffect(fn,deps){const n=index++,old=states[n];if(!old||deps.some((v,i)=>v!==old.deps[i])){states[n]={deps};effects.push(()=>{old?.cleanup?.();states[n].cleanup=fn();});}}};
 const api={getSession(id){return new Promise(ok=>reads.push({id,ok}));},onAgentEvent(fn){listener=fn;return()=>listener=null;}};
 function load(file){if(cache.has(file))return cache.get(file);const exports={};cache.set(file,exports);new Function('require','exports',ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText)(id=>{
  if(id.endsWith('.css'))return {};if(id==='./icons')return {IconSparkles:()=>({type:'span',props:{}})};if(id==='react')return react;if(id==='react/jsx-runtime')return{jsx:(type,props)=>typeof type==='function'?type(props):({type,props}),jsxs:(type,props)=>typeof type==='function'?type(props):({type,props})};
  if(id==='react-i18next')return{useTranslation:()=>({t:key=>key})};if(id.endsWith('/api'))return{api};if(id.endsWith('/app-store'))return{useAppStore:Object.assign(selector=>selector(store),{getState:()=>store})};
  if(id==='@asterdesk/shared')return load(resolve(src,'../../../packages/shared/src/message-stream.ts'));
  if(id.startsWith('@asterdesk/chat-ui/'))return createRequire(file)(resolve(src,'../../../packages/chat-ui/dist',id.slice('@asterdesk/chat-ui/'.length)+'.js'));
  const base=resolve(dirname(file),id),target=[base,base+'.ts',base+'.tsx'].find(existsSync);assert.ok(target,id);return load(target);
 },exports);return exports;}
 const preview=load(resolve(src,'components/TeamMemberPreview.tsx')),status=load(resolve(src,'components/TeamRunStatus.tsx')),roster=load(resolve(src,'components/TeamRosterOverview.tsx'));store.openTeamMemberTrace=value=>store.selection=value;
 return{reads,store,status,roster:team=>roster.TeamRosterOverview({team}),render(){index=0;return preview.TeamMemberPreview({sessionId:'member',since:'2026-12-19T00:00:00Z'});},start(){effects.splice(0).forEach(fn=>fn());},emit(event){listener?.({sessionId:'member',ts:1000,event});},cleanup(){states.forEach(s=>s?.cleanup?.());}};
}
const flush=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
const text=node=>typeof node==='string'?node:Array.isArray(node)?node.map(text).join(''):node?.props?text(node.props.children):'';
test('member preview streams real frames, shows reconnect, resumes, and unsubscribes',async()=>{
 const f=fixture();f.render();f.start();assert.equal(f.reads.length,1);f.reads[0].ok({session:{messages:[{id:'old',role:'assistant',content:'previous task',createdAt:'2026-12-18T00:00:00Z',status:'complete'}]}});await flush();
 assert.ok(text(f.render()).includes('waitingModel'));assert.ok(!text(f.render()).includes('previous task'));
 const message={id:'live',role:'assistant',content:'',createdAt:'2026-12-19T00:00:01Z',status:'streaming'};
 f.emit({type:'message_start',message});f.emit({type:'message_update',stream:'delta',message,deltaText:'First'});assert.ok(text(f.render()).includes('First'));assert.ok(text(f.render()).includes('typing'));
 f.store.agentStatuses.member.activity={phase:'retrying',since:100,attempt:1};assert.ok(text(f.render()).includes('reconnecting'));
 f.store.agentStatuses.member.activity=undefined;f.emit({type:'message_update',stream:'delta',message,deltaText:' second'});assert.ok(text(f.render()).includes('First second'));assert.ok(!text(f.render()).includes('reconnecting'));
 f.emit({type:'message_end',message:{...message,content:'First second',status:'complete'}});assert.ok(text(f.render()).includes('First second'));f.cleanup();
});
test('live state uses retry precedence and does not latch a reconnect',()=>{
 const {status}=fixture();assert.equal(status.teamRunStatusKey(undefined,false),'waitingModel');assert.equal(status.teamRunStatusKey(undefined,true),'typing');assert.equal(status.teamRunStatusKey({phase:'waiting-model',since:0,retryAttempt:1},true),'reconnecting');assert.equal(status.teamRunStatusKey({phase:'waiting-model',since:1},true),'typing');assert.equal(status.teamRunStatusKey({phase:'waiting-subagents',since:0,subagentCount:2}), 'waitingMembers');
});

test('the roster explains an empty team and opens each real member conversation',()=>{
 const f=fixture(),leader={id:'lead',sessionId:'room',name:'Leader',role:'Lead'},member={id:'m',sessionId:'member',name:'Reviewer',role:'Review'};
 assert.ok(text(f.roster({id:'room',members:[leader]})).includes('waitingForMembers'));
 const tree=f.roster({id:'room',members:[leader,member]}),buttons=tree.props.children[1].props.children;
 assert.equal(buttons.length,2);buttons[1].props.onClick();assert.equal(f.store.selection.memberSessionId,'member');assert.equal(f.store.selection.teamSessionId,'room');
 assert.ok(text(tree).includes('discussionMode'));f.store.agentStatuses.member.isRunning=true;assert.ok(text(f.roster({id:'room',members:[leader,member]})).includes('waitingModel'));
 const removed=f.roster({id:'room',members:[{...member,sessionId:null}]}).props.children[1].props.children[0];assert.equal(removed.props.disabled,true);
});
