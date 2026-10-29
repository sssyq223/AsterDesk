import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Execute the production callback, not a duplicate policy implementation.
test('automatic reload logs both outcomes but only failure raises a toast',()=>{
 const source=readFileSync(new URL('../electron/main/services/plugin-services.ts',import.meta.url),'utf8');
 const start=source.indexOf('onPluginReloaded: (');
 const end=source.indexOf('\n    },',start);
 assert.ok(start>=0 && end>start);
 const events=[],logs=[],closed=[];
 const callback=vm.runInNewContext('('+source.slice(start+'onPluginReloaded: '.length,end)+'\n})',{
  logger:{app:(...args)=>logs.push(args)},sendToRenderer:(...args)=>events.push(args),
  IPC:{event:{toast:'toast',pluginChanged:'changed'}},pluginViews:{closePlugin:id=>closed.push(id)},
  BROWSER_PLUGIN_ID:'browser',browserHost:{disposeGuest(){}},
 });
 callback({pluginId:'orchestrator',name:'Session Orchestrator',ok:true});
 assert.equal(logs.length,1);assert.equal(events.filter(e=>e[0]==='toast').length,0);
 assert.equal(events.filter(e=>e[0]==='changed').length,1);assert.deepEqual(closed,['orchestrator']);
 callback({pluginId:'orchestrator',name:'Session Orchestrator',ok:false,message:'load failed'});
 assert.equal(logs.length,2);assert.equal(logs[1][1],'error');
 assert.equal(events.filter(e=>e[0]==='toast').length,1);assert.match(events.find(e=>e[0]==='toast')[1].message,/load failed/);
});
