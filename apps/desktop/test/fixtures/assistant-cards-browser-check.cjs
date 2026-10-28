const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=process.env.ASTERDESK_TEST_ROOT,scratch=process.env.PI_SCRATCH_DIR;
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const stub=`import React from 'react';export const useBlockingOverlay=()=>{};export const CentralDialog=({children})=><div className="fixture-overlay">{children}</div>;export const Button=props=><button {...props}/>;export const AssistantPanel=()=>null;export const api={assistantCreate:()=>{throw Error('not allowed')},assistantControl:()=>{throw Error('not allowed')}};export const useAssistantTaskSnapshot=()=>({snapshot:{sessions:[{sessionId:'a'}],proposals:Array.from({length:4},(_,i)=>({requestId:'p'+i,sourceSessionId:'a',title:'旧任务提案 '+(i+1)})),tasks:[]},busy:false,mutate:()=>{},refresh:()=>{}});export const ProposalCard=({proposal})=><article className="assistant-task"><p>{('任务详情，仅在用户展开后显示。').repeat(70)}</p><button>确认并派工</button></article>;`;
 const entry=`import React from 'react';import{createRoot}from'react-dom/client';import{AssistantChatTasks}from'./apps/desktop/src/components/AssistantChatTasks';createRoot(document.getElementById('root')).render(<AssistantChatTasks sessionId="a"/>);`;
 const bundle=await build({absWorkingDir:root,stdin:{contents:entry,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',write:false,outfile:path.join(scratch,'assistant-cards-fixture.js'),nodePaths:[root+'/node_modules',root+'/apps/desktop/node_modules'],plugins:[{name:'fixture-boundaries',setup(b){b.onResolve({filter:/\/(api|use-assistant-task-snapshot|blocking-overlay|CentralDialog|AssistantProposalCard|AssistantPanel|ui)$/},a=>({path:a.path,namespace:'stub'}));b.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:stub,loader:'tsx',resolveDir:root}));}}]});
 const js=bundle.outputFiles.find(f=>f.path.endsWith('.js')).text,css=bundle.outputFiles.find(f=>f.path.endsWith('.css')).text;
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try{
 const page=await browser.newPage({viewport:{width:1000,height:850}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setContent(`<meta charset="utf-8"><style>${css}:root{--ds-text-primary:#222;--ds-text-secondary:#666;--ds-bg-primary:white;--ds-border-subtle:#ddd}body{font:16px Arial;background:#f7f8fa}.fixture-overlay{position:fixed;inset:0;background:#0003;display:grid;place-items:center}.assistant-task-dialog{width:700px;max-height:80vh}button{padding:8px 14px;cursor:pointer}</style><p id="conversation">对话记录保持原位</p><div id="root"></div><script>${js.replaceAll('</script','<\\/script')}</script>`);
 await page.getByRole('button',{name:'待确认 4 · 展开',exact:true}).waitFor();assert.equal(await page.getByRole('dialog').count(),0);
 const before=await page.locator('#conversation').boundingBox();await page.getByRole('button',{name:'待确认 4 · 展开',exact:true}).click();
 assert.equal(await page.locator('details').count(),4);assert.equal(await page.locator('details[open]').count(),0);assert.ok((await page.getByRole('dialog').boundingBox()).height<500);assert.deepEqual(await page.locator('#conversation').boundingBox(),before);
 await page.screenshot({path:path.join(scratch,'assistant-cards-collapsed.png')});
 await page.locator('summary').first().focus();await page.keyboard.press('Enter');assert.equal(await page.locator('details[open]').count(),1);await page.keyboard.press('Escape');assert.equal(await page.getByRole('dialog').count(),0);assert.deepEqual(errors,[]);
 console.log('PASS: actual AssistantChatTasks + production CSS, four collapsed proposals, no auto-popup, keyboard expand/close, transcript position unchanged. API/card contents/shell mocked.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
