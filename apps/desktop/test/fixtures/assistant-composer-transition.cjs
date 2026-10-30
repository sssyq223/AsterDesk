const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\','/'),scratch=process.env.PI_SCRATCH_DIR;
if(!root||!scratch)throw Error('ASTERDESK_TEST_ROOT and PI_SCRATCH_DIR required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const dir=path.join(scratch,'composer-transition-check');fs.mkdirSync(dir,{recursive:true});
 // Exercise production ChatSurface and its identity hook. The surrounding composer
 // controls are stubbed, but its presentation-selection statements are actual source.
 const source=fs.readFileSync(root+'/apps/desktop/src/components/Composer.tsx','utf8');
 const selection=source.match(/  const localAssistant = useAssistantPresentation[^\n]+\n  const assistant = assistantPresentation \?\? localAssistant;/)?.[0];assert.ok(selection);
 const entry=`import React from'react';import{createRoot}from'react-dom/client';import{ChatSurface}from'${root}/apps/desktop/src/components/ChatSurface';import{update}from'./app-store';window.update=update;createRoot(document.getElementById('root')).render(<ChatSurface/>);`;
 const mocks={
 'react-i18next':`export const useTranslation=()=>({t:k=>k});`,
 'app-store':`import{useSyncExternalStore}from'react';let state={activeSessionId:'assistant',retainedSessionIds:['assistant'],messages:[],sessions:[{id:'assistant',messageCount:0},{id:'ordinary',messageCount:0}],pendingPermissions:{},pendingAsks:{},sessionHistory:{}};const listeners=new Set();export const update=next=>{state={...state,...next};for(const f of listeners)f()};export const useAppStore=selector=>useSyncExternalStore(f=>{listeners.add(f);return()=>listeners.delete(f)},()=>selector(state));`,
 'api':`window.identityCalls=0;export const api={assistantSnapshot:()=>{window.identityCalls++;return new Promise(resolve=>setTimeout(()=>resolve({sessions:[{sessionId:'assistant'}]}),200))}};`,
 'Composer':`import React,{useLayoutEffect}from'react';import{useAppStore}from'./app-store';import{useAssistantPresentation}from'${root}/apps/desktop/src/lib/assistant-presentation';export const Composer=({variant,assistantPresentation})=>{const activeSessionId=useAppStore(s=>s.activeSessionId);${selection}useLayoutEffect(()=>{(window.paints??=[]).push({variant,assistant,id:activeSessionId})});return <div data-testid="composer" data-variant={variant} data-assistant={String(assistant)}>Composer</div>};`,
 'AssistantChatIdentity':`export const AssistantChatIdentity=()=>null,AssistantWelcome=()=>null;`,
 'HomeMascotLogo':`export const HomeMascotLogo=()=>null;`,
 'HomeProjectSwitcher':`export const HomeProjectSwitcher=()=>null;`,
 'icons':`export const IconX=()=>null;`,
 'ui':`export const TooltipButton=()=>null;`,
 'OnboardingChecklist':`export const OnboardingChecklist=()=>null;`,
 'SessionPane':`export const SessionPane=()=>null;`,
 'ConversationWidthHandles':`export const ConversationWidthHandles=()=>null;`,
 'pending-permissions':`export const headPermission=()=>undefined;`,
 'pending-asks':`export const headAsk=()=>undefined;`,
 };
 await build({stdin:{contents:entry,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:dir+'/app.js',jsx:'automatic',plugins:[{name:'fixture',setup(b){b.onResolve({filter:/.*/},a=>{const k=a.path.split('/').pop();if(mocks[k])return{path:k,namespace:'mock'}});b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'tsx',resolveDir:root+'/apps/desktop'}));}}]});
 fs.writeFileSync(dir+'/index.html','<!doctype html><div id="root"></div><script src="app.js"></script>');
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try{const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('file:///'+dir.replace(/\\/g,'/')+'/index.html');await page.waitForSelector('[data-assistant="true"][data-variant="home"]');
 const calls=await page.evaluate(()=>{window.paints=[];return window.identityCalls});
 await page.evaluate(()=>window.update({messages:[{id:'user',role:'user',content:'inspect'}]}));await page.waitForSelector('[data-variant="docked"]');await page.waitForTimeout(250);
 const paints=await page.evaluate(()=>window.paints);assert.ok(paints.length);assert.ok(paints.every(p=>p.assistant===true),JSON.stringify(paints));assert.equal(await page.evaluate(()=>window.identityCalls),calls);
 await page.evaluate(()=>{window.paints=[];window.update({activeSessionId:'ordinary',retainedSessionIds:['ordinary']})});await page.waitForSelector('[data-assistant="false"]');assert.ok((await page.evaluate(()=>window.paints)).every(p=>!p.assistant));
 await page.evaluate(()=>window.update({activeSessionId:'assistant',retainedSessionIds:['assistant']}));await page.waitForSelector('[data-assistant="true"]');await page.waitForTimeout(250);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({firstSendAllPaintsAssistant:true,noDuplicateIdentityRequest:true,ordinarySwitchIsNotAssistant:true,returnToAssistant:true,pageErrors:errors},null,2));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
