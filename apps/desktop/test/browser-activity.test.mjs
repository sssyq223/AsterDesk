import assert from 'node:assert/strict';
import test from 'node:test';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import ts from 'typescript';
const module={exports:{}};
const source=ts.transpileModule(readFileSync(new URL('../electron/main/browser-activity.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
new Function('require','module','exports',source)(()=>({AsyncLocalStorage}),module,module.exports);
const {BrowserActivity}=module.exports;
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

test('overlapping operations retain presence until the final owner finishes',async()=>{
 const activity=new BrowserActivity(),events=[],a=deferred(),b=deferred();
 const context={sessionId:'A',turnId:'turn',signal:new AbortController().signal};
 const changed=on=>events.push(on);
 const first=activity.run(context,async()=>{activity.touch(1,changed);await a.promise;});
 const second=activity.run(context,async()=>{activity.touch(1,changed);await b.promise;});
 assert.deepEqual(events,[true]);a.resolve();await first;assert.deepEqual(events,[true]);
 b.resolve();await second;assert.deepEqual(events,[true,false]);
});
test('errors, abort, and turn cleanup cannot clear another session or a newer turn',async()=>{
 const activity=new BrowserActivity(),events=[],a=deferred(),b=deferred(),controller=new AbortController();
 const first=activity.run({sessionId:'A',turnId:'old',signal:controller.signal},async()=>{activity.touch(1,on=>events.push(['A',on]));await a.promise;activity.touch(1,on=>events.push(['late',on]));});
 const second=activity.run({sessionId:'B',turnId:'new',signal:new AbortController().signal},async()=>{activity.touch(2,on=>events.push(['B',on]));await b.promise;throw Error('fixture failure');});
 activity.clear('B','old');assert.deepEqual(events,[['A',true],['B',true]]);
 controller.abort();assert.deepEqual(events.at(-1),['A',false]);a.resolve();await first;
 assert.equal(events.some(([name])=>name==='late'),false);
 b.resolve();await assert.rejects(second,/fixture failure/);assert.deepEqual(events.at(-1),['B',false]);
});
test('a gesture guard stays bound to its original scope after nested or replacement activity',async()=>{
 const activity=new BrowserActivity(),controller=new AbortController();let outerGuard,innerGuard;
 const outer=activity.run({sessionId:'A',turnId:'one',signal:controller.signal},async()=>{
  outerGuard=activity.guard();
  await activity.run({sessionId:'A',turnId:'two',signal:new AbortController().signal},async()=>{
   innerGuard=activity.guard();
   assert.doesNotThrow(outerGuard);
   controller.abort(new Error('stop gesture'));
   assert.throws(outerGuard,/stop gesture/);
   assert.doesNotThrow(innerGuard);
  });
  assert.throws(innerGuard,/Browser activity ended/);
  assert.throws(outerGuard,/stop gesture/);
 });
 await outer;
 await activity.run({sessionId:'A',turnId:'replacement',signal:new AbortController().signal},async()=>{
  assert.throws(outerGuard,/stop gesture/);
  assert.doesNotThrow(()=>activity.guard());
 });
});
test('already cancelled operations never start and idle connections have no activity scope',async()=>{
 const activity=new BrowserActivity();activity.touch(1,()=>assert.fail('idle marker'));
 await assert.rejects(activity.run({sessionId:'A',signal:AbortSignal.abort()},async()=>assert.fail('cancelled call ran')));
});

test('production child-call broker scopes browser presence to the trusted invocation and cancellation',async()=>{
 const nativeRequire=createRequire(import.meta.url);
 const invocationSource=readFileSync(new URL('../electron/main/plugin-tool-invocations.ts',import.meta.url),'utf8');
 const exports={};new Function('require','exports',ts.transpileModule(invocationSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(nativeRequire,exports);
 const source=readFileSync(new URL('../electron/main/plugin-runtime.ts',import.meta.url),'utf8');
 const tree=ts.createSourceFile('runtime.ts',source,ts.ScriptTarget.Latest,true);
 const cls=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='PluginRuntime');
 const method=cls.members.find(n=>n.name?.getText(tree)==='handleChildMessage');
 const code=ts.transpileModule('class Bridge {'+method.getText(tree)+'}',{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const Bridge=new Function('apiError','pluginCallErrorCode',code+';return Bridge;')((code,message)=>Object.assign(Error(message),{code}),()=> 'PLUGIN_TOOL_ABORTED');
 const activity=new BrowserActivity(),pending=deferred(),started=deferred(),response=deferred(),events=[];
 const loaded={manifest:{id:'pi.browser'},child:{postMessage:message=>response.resolve(message)}};
 const bridge=new Bridge();bridge.loaded=new Map([['pi.browser',loaded]]);bridge.toolInvocations=new exports.PluginToolInvocations();
 bridge.services={browser:{withActivity:(context,op)=>{assert.equal(context.sessionId,'trusted');return activity.run(context,op);}}};
 bridge.dispatchHostCall=async()=>{activity.touch(1,on=>events.push(on));started.resolve();await pending.promise;activity.touch(1,()=>assert.fail('late activity'));};
 const invocation=bridge.toolInvocations.begin(loaded,{pluginId:'pi.browser',sessionId:'trusted',toolName:'Browser'});
 bridge.handleChildMessage(loaded,{t:'call',id:'rpc',invocationId:invocation.id,api:'browser.evaluate',args:[{sessionId:'forged'}]});
 await started.promise;assert.deepEqual(events,[true]);bridge.toolInvocations.finish(invocation);
 assert.deepEqual(events,[true,false]);assert.equal((await response.promise).ok,false);pending.resolve();
});
