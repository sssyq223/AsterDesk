import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
const root=process.env.ASTERDESK_TEST_ROOT || new URL('../../../',import.meta.url).pathname;
const source=readFileSync(process.env.ASTERDESK_LAUNCH_SOURCE || new URL('../electron/main/runtime/session-launch.ts',import.meta.url),'utf8');
const providerExpr=source.match(/const requestedProviderId = ([\s\S]*?);/)[1];
const modelExpr=source.match(/const modelId = isExtensionAgent([\s\S]*?);/)[1];
function resolve(assistantCoordinator,settings,overrides,session,providers){
 const requestedProviderId=Function('assistantCoordinator','settings','overrides','session',`return ${providerExpr}`)(assistantCoordinator,settings,overrides,session);
 const provider=providers.find(p=>p.id===requestedProviderId)||providers[0];
 const modelId=Function('assistantCoordinator','settings','overrides','session','provider','requestedProviderId','isExtensionAgent',`return isExtensionAgent${modelExpr}`)(assistantCoordinator,settings,overrides,session,provider,requestedProviderId,false);
 return {providerId:provider.id,modelId};
}
const providers=[{id:'default',models:[{id:'first'},{id:'chosen'}]},{id:'old',models:[{id:'old-model'}]}];
const settings={defaultProviderId:'default',defaultModelId:'chosen'},session={providerId:'old',modelId:'old-model'};
test('assistant uses application default provider and model ahead of saved/override selection',()=>{
 assert.deepEqual(resolve(true,settings,{providerId:'old',modelId:'old-model'},session,providers),{providerId:'default',modelId:'chosen'});
});
test('ordinary worker sessions retain their existing model selection',()=>{
 assert.deepEqual(resolve(false,settings,{},session,providers),{providerId:'old',modelId:'old-model'});
});
test('assistant follows a changed default on the next launch',()=>{
 assert.deepEqual(resolve(true,{...settings,defaultModelId:'first'},{},session,providers),{providerId:'default',modelId:'first'});
});
test('without an application default the existing fallback is preserved',()=>{
 assert.deepEqual(resolve(true,{}, {},session,providers),{providerId:'old',modelId:'old-model'});
});
