import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const binding = { id: 'model', thinkingLevels: ['off', 'medium', 'high'], defaultThinkingLevel: 'high' };

test('assistant model configuration is explicit UI action, not prompt-time synchronization', () => {
 const ipc=readFileSync(new URL('../electron/main/ipc/agent-ipc.ts',import.meta.url),'utf8');
 assert.equal(ipc.includes('syncAssistantModelSettings'),false);
 const ui=readFileSync(new URL('../src/components/AssistantModelSettings.tsx',import.meta.url),'utf8');
 assert.ok(ui.includes('api.assistantOpen()'));
 assert.ok(ui.includes('api.configureSession(source.id'));
 assert.ok(ui.includes('mode: latest.session.mode'));
 assert.ok(ui.includes('permissionChanged ? { permissionMode: permission } : {}'));
 assert.ok(ui.includes('saving.current || running'));
 assert.ok(ui.indexOf('api.configureSession')>ui.indexOf('const apply ='));
 const dialog=readFileSync(new URL('../src/components/AssistantPersonaDialog.tsx',import.meta.url),'utf8');
 assert.ok(dialog.includes('<AssistantModelSettings'));
});

test('assistant honors explicit session model and thinking without configuration writes', async (t) => {
 const { mkdtempSync, rmSync } = await import('node:fs');
 const { join } = await import('node:path');
 const { createSessionLaunchRuntime } = await import('../electron/main/runtime/session-launch.ts');
 const { capabilitiesFromModelConfig, modelConfigWithBinding } = await import('@asterdesk/agent-runtime');
 const root=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'assistant-launch-contract-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const provider={id:'fixture-provider',vendorKey:'fixture',name:'Fixture',enabled:true,authKind:'none',baseUrl:'http://127.0.0.1:1/v1',apiStyle:'openai-chat',models:[binding]};
 const shell={id:'windows-powershell',label:'PowerShell',dialect:'powershell',available:true,isDefault:true};
 const calls=[];
 const host={isAvailable:()=>true,call:async(method,params)=>{
  if(method==='session.configure'){calls.push([method,params]);return {};}
  if(method==='commandShells.list')return {configuredId:shell.id,effective:shell,fallback:false,choices:[shell]};
  if(method==='plugins.list')return {plugins:[]};
  if(method==='providers.list')return {providers:[provider]};
  if(method==='providers.getSecret')return {};
  if(method==='agents.active')return {subagents:[]};
  if(method==='skills.active')return {skills:[]};
  if(method==='mcp.active')return {servers:[]};
  if(method==='project.memory.get')return {};
  throw Error('Unexpected Host call '+method);
 }};
 const runtime=createSessionLaunchRuntime({
  runtimeState:{host},isAssistantSession:async()=>true,
  logger:{app(){}},userMcp:{setRecords(){},toolsForProject:async()=>[]},
  plugins:{listLoaded:()=>[],getSkills:()=>[],getTools:()=>[],getAgentExtensions:()=>[]},
  sessionProjects:new Map(),dataDir:root,vendorOAuth:{},
  modelsDevCatalog:{ensureLoaded:async()=>{},findModel:()=>undefined},
  getWorkspacePath:()=>root,pluginActiveInProject:()=>true,
  bindingForModel:(row,id)=>row.models.find(m=>m.id===id),modelsDevModelFor:()=>undefined,
  effectiveSubagentModelConfig:(row,id,catalog)=>{const modelConfig=modelConfigWithBinding(catalog,row.models.find(m=>m.id===id));return {modelConfig,capabilities:capabilitiesFromModelConfig(modelConfig)};},
  normalizeThinkingLevel:level=>level ?? 'off',
 });
 const configured={providerId:provider.id,modelId:'model',thinkingLevel:'medium',mode:'agent',permissionMode:'auto'};
 const settings={defaultProviderId:'different-default',defaultModelId:'different-model'};
 const resolved=await runtime.resolveAgentRuntimeLaunch('assistant',configured,settings);
 assert.equal(resolved.providerId,provider.id);
 assert.equal(resolved.modelId,'model');
 assert.equal(resolved.sidecarParams.assistantCoordinator,true);
 assert.equal(resolved.sidecarParams.taskProgressEnabled,false);
 assert.equal(resolved.sidecarParams.thinkingLevel,'medium');
 assert.equal(configured.permissionMode,'auto');
 for (const level of ['off','high','omit']) {
  const next=await runtime.resolveAgentRuntimeLaunch('assistant',{...configured,thinkingLevel:level},settings);
  assert.equal(next.sidecarParams.thinkingLevel,level);
 }
 assert.equal(calls.length,0,'resolving and sending must never configure an assistant');
});
