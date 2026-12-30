import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';
import { loadStyles } from './helpers/styles.mjs';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

test('real delegate turns settle to a clock and conclusion, expand on click and stay inside the dock', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'subagent-process-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {createInstance} from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {SubagentTranscript} from ${modulePath(join(root, 'src/features/chat/transcript/SubagentTranscript.tsx'))};
import {ActivityGroup} from ${modulePath(join(root, 'src/features/chat/transcript/ActivityGroup.tsx'))};
import {ToolRow} from ${modulePath(join(root, 'src/features/chat/transcript/ToolRow.tsx'))};
import {useAppStore} from ${modulePath(join(root, 'src/stores/app-store.ts'))};
import {api} from ${modulePath(join(root, 'src/lib/api.ts'))};
import {zhCN} from ${modulePath(join(root, '../../packages/i18n/src/locales/zh-CN/index.ts'))};
import {SubagentPanel} from ${modulePath(join(root, 'src/components/workpanel/SubagentPanel.tsx'))};
import {buildTranscriptEntries,reuseTranscriptEntries} from ${modulePath(join(root, 'src/lib/assistant-turns.ts'))};
import {findSubagentConversation} from ${modulePath(join(root, 'src/lib/subagent-transcript.ts'))};
import {isDelegationActivityItem} from ${modulePath(join(root, 'src/lib/subagent-topology.ts'))};
` + String.raw`
const checks=[],samples=[];
const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message)};
const frame=()=>new Promise(requestAnimationFrame);
const root=createRoot(document.getElementById('root'));
const cardRoot=createRoot(document.getElementById('card'));
const row=(id,role,content,second=0,extra={})=>({id,role,content,status:'complete',
  createdAt:new Date(Date.parse('2026-11-13T00:00:00Z')+second*1000).toISOString(),parentToolCallId:'call',...extra});
const path='C:/workspace/'+'long-directory-name/'.repeat(18)+'report.md';
const abbreviated='..._backup_before_fix2_20261123_231614.json';
const backupPath='C:/workspace/workflows/for循环提示词批量出图v1_backup_before_fix2_20261123_231614.json';
const brief=row('task','tool','',0,{toolCallId:'call',toolArgs:{task:'检查布局，完成后保留结论。'}});
const progress=row('progress','assistant','中间进展：正在核查文件。',2);
const tools=['Read','Bash','Grep'].map((toolName,i)=>row('tool-'+i,'tool','已完成',5+i,{toolName,
  toolStatus:'success',toolArgs:toolName==='Bash'?{command:'echo '+path}:{path,pattern:'x'.repeat(200)}}));
const conclusion='最终结论：已完成验证。\n\n- 长路径：'+String.fromCharCode(96)+path+String.fromCharCode(96)+
  '\n  - 嵌套列表：'+String.fromCharCode(96)+path+String.fromCharCode(96)+
  '\n\n'+String.fromCharCode(96).repeat(3)+'js\n'+('const value = veryLongIdentifier; '.repeat(30))+'\n'+String.fromCharCode(96).repeat(3)+
  '\n\n| 文件 | 结果 |\n| --- | --- |\n| '+path+' | 通过 |'+
  '\n\n旧消息备份：'+String.fromCharCode(96)+abbreviated+String.fromCharCode(96)+
  '\n\n正确备份：[备份 JSON](<'+backupPath+'>)';
const answer=row('answer','assistant',conclusion,13,{responseDurationMs:2000});
let run,active;
const render=(messages,isActive=false,tasks=[brief])=>{
 run={tasks,items:messages.map(message=>({kind:message.role==='tool'?'tool':'answer',message}))};active=isActive;
 flushSync(()=>{
  root.render(<I18nextProvider i18n={i18n}><SubagentTranscript run={run} isActive={active}/></I18nextProvider>);
  const message={...brief,toolName:'Task',toolStatus:'success',toolResult:{details:{delegationId:'delegate',status:active?'running':'completed'}}};
  cardRoot.render(<I18nextProvider i18n={i18n}><ToolRow message={message} delegate={run} variant="topology"/></I18nextProvider>);
 });
};
const header=()=>document.querySelector('.turn-process > .tool-activity-header');
const processBody=()=>document.querySelector('.turn-process-body');
const dock=()=>document.querySelector('.subagent-panel-scroll');
const visibleText=()=>document.getElementById('root').innerText;
const toggle=()=>flushSync(()=>header().click());
const checkCounts=expected=>{
 const card=document.querySelector('.subagent-topology-node-steps');
 check(card?.textContent===(expected?expected+' 个步骤':undefined),'card reflects '+expected+' actual process steps');
 const detail=[...document.querySelectorAll('#root .chat-process-steps')].reduce((sum,element)=>sum+Number(element.textContent.match(/\d+/)?.[0]??0),0);
 check(detail===expected,'detail process totals match card: '+detail+'/'+expected);
};
const rect=e=>e.getBoundingClientRect();
const i18n=createInstance();
window.resultPromise=(async()=>{
 await i18n.init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}}});
 useAppStore.setState({settings:{...useAppStore.getState().settings,showThinking:false}});
 const briefPreview=()=>document.querySelector('.message-row.user .message-text-preview');
 const briefToggle=()=>document.querySelector('.message-row.user .message-text-toggle');
 for(const lines of [1,8,9]){
  const text=Array.from({length:lines},(_,i)=>'任务说明 '+(i+1)).join('\n');
  const task={...brief,id:'brief-lines-'+lines,toolArgs:{task:text}};
  render([],false,[task]);await frame();await frame();
  const preview=briefPreview(),lineHeight=parseFloat(getComputedStyle(preview).lineHeight);
  check(Boolean(briefToggle())===(lines>8),'delegate brief uses the shared eight-line threshold: '+lines);
  check(rect(preview).height<=lineHeight*8+1,'delegate brief clips to eight visual lines: '+lines);
  check(preview.textContent===text,'delegate brief retains every source line: '+lines);
 }
 const longText=Array.from({length:24},(_,i)=>'任务说明 '+(i+1)+'：检查布局并保留完整原文。').join('\n');
 const longBrief={...brief,id:'long-brief',toolArgs:{task:longText}};
 render([],false,[longBrief]);await frame();await frame();
 check(briefToggle()?.getAttribute('aria-expanded')==='false','long delegate brief defaults to collapsed');
 for(const width of [800,560,360]){
  document.querySelector('.work-panel').style.setProperty('--work-panel-width',width+'px');
  await frame();await frame();
  const lineHeight=parseFloat(getComputedStyle(briefPreview()).lineHeight);
  check(rect(briefPreview()).height<=lineHeight*8+1,'delegate preview stays at eight lines at width '+width);
  check(dock().scrollWidth<=dock().clientWidth+1,'delegate brief stays inside dock at width '+width);
 }
 flushSync(()=>briefToggle().click());await frame();await frame();
 check(briefToggle().getAttribute('aria-expanded')==='true','delegate brief expands on click');
 check(rect(briefPreview()).height>parseFloat(getComputedStyle(briefPreview()).lineHeight)*8,'expanded delegate brief shows all lines');
 document.querySelector('.work-panel').style.setProperty('--work-panel-width','800px');
 await frame();await frame();
 check(briefToggle().getAttribute('aria-expanded')==='true','resizing retains delegate brief expansion');
 flushSync(()=>briefToggle().click());await frame();await frame();
 check(briefToggle().getAttribute('aria-expanded')==='false','delegate brief collapses again');
 check(briefPreview().textContent===longText,'collapse preserves the complete delegate task');
 render([progress,...tools],true);await frame();await frame();
 check(header().innerText.includes('4 个步骤'),'live aggregate steps include progress and tools');
 checkCounts(4);
 check(visibleText().includes('中间进展'),'live progress stays visible');
 render([progress,...tools,{...answer,status:'streaming'}],true);await frame();
 check(document.querySelector('[data-message-id="answer"]')?.closest('.turn-process')===null,'streamed answer stays outside process');
 render([progress,...tools,answer]);await frame();await frame();
 check(header().innerText.includes('用时15秒'),'settled clock uses request and response timestamps');
 check(header().innerText.includes('4 个步骤'),'settled steps remain stable');
 checkCounts(4);
 check(header().getAttribute('aria-expanded')==='false','completion defaults to collapsed');
 check(!visibleText().includes('中间进展'),'completed progress is hidden');
 check([...processBody().querySelectorAll('.tool-activity-group')].every(element=>!element.checkVisibility()),'completed tools are hidden');
 check(document.querySelectorAll('[data-message-id="answer"]').length===1,'conclusion appears once');
 check(visibleText().includes('最终结论'),'conclusion remains readable');
 const pathLink=document.querySelector('[data-message-id="answer"] .chat-markdown-file-link');
 check(pathLink?.textContent==='report.md','delegate file reference displays only its name');
 check(pathLink.title===path,'file hover retains complete target path');
 const priorResolve=api.fsResolveRef,priorOpen=useAppStore.getState().openFileInWorkPanel;
 let resolvedPath,openedPath;
 api.fsResolveRef=async raw=>{resolvedPath=raw;return {match:{root:'scratch',absolutePath:raw}}};
 useAppStore.setState({openFileInWorkPanel:raw=>{openedPath=raw}});
 pathLink.click();await new Promise(resolve=>setTimeout(resolve,0));
 check(resolvedPath===path&&openedPath===path,'file click opens full target in work-panel preview');
 const oldRef=[...document.querySelectorAll('[data-message-id="answer"] code')].find(code=>code.textContent===abbreviated);
 check(oldRef&&!oldRef.closest('a'),'abbreviated historical JSON reference is not clickable');
 check(!oldRef.closest('[title]'),'abbreviated JSON does not advertise a preview tooltip');
 resolvedPath=undefined;openedPath=undefined;oldRef.click();await new Promise(resolve=>setTimeout(resolve,0));
 check(resolvedPath===undefined&&openedPath===undefined,'clicking abbreviated JSON never requests file resolution');
 const backupLink=[...document.querySelectorAll('[data-message-id="answer"] .chat-markdown-file-link')].find(link=>link.textContent==='备份 JSON');
 check(backupLink?.title===backupPath,'named JSON link retains its complete destination');
 backupLink.click();await new Promise(resolve=>setTimeout(resolve,0));
 check(resolvedPath===backupPath&&openedPath===backupPath,'named JSON link opens the complete file target');
 api.fsResolveRef=priorResolve;useAppStore.setState({openFileInWorkPanel:priorOpen});
 toggle();await frame();await frame();
 check(header().getAttribute('aria-expanded')==='true','click expands process');
 check(processBody().innerText.includes('中间进展'),'expansion reveals intermediate messages');
 check(processBody().querySelector('.tool-activity-group'),'expansion reveals tool summary');
 flushSync(()=>processBody().querySelector('.tool-activity-group > button').click());await frame();await frame();
 check(processBody().querySelector('.tool-row'),'tool summary opens actual tool rows');
 for(const theme of ['light','dark']){
  document.documentElement.dataset.theme=theme;
  for(const width of [800,560,360,800]){
   document.querySelector('.work-panel').style.setProperty('--work-panel-width',width+'px');
   await frame();await frame();
   const overflow=[...document.querySelectorAll('.subagent-transcript :is(.message-col,.message-line,.assistant-turn-fragment,.turn-process,.tool-activity-group,.prose-chat)')]
    .filter(e=>rect(e).width>0&&(rect(e).left<rect(dock()).left-1||rect(e).right>rect(dock()).right+1))
    .map(e=>({class:e.className,left:rect(e).left,right:rect(e).right,width:rect(e).width}));
   const sample={theme,width,scroll:dock().scrollWidth,client:dock().clientWidth,overflow};samples.push(sample);
   check(!overflow.length,'message boxes stay inside '+theme+'/'+width+': '+JSON.stringify(overflow));
   check(dock().scrollWidth<=dock().clientWidth+1,'long paths and summaries do not widen '+theme+'/'+width+': '+JSON.stringify(sample));
   const pre=document.querySelector('.prose-chat pre');
   check(pre.scrollWidth>pre.clientWidth,'long code scrolls within its block at '+width);
  }
 }
 toggle();await frame();await frame();
 await Promise.allSettled(document.querySelector('.turn-process').getAnimations({subtree:true})
  .filter(animation=>animation.effect.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished));await frame();
 check(!visibleText().includes('中间进展'),'click collapses intermediate content again');
 toggle();await frame();await frame();
 check(processBody().querySelector('.tool-row'),'reopening retains tool content');
 const second={...brief,id:'resume',toolCallId:'resume',createdAt:'2026-11-13T00:01:00Z',toolArgs:{task:'继续检查'}};
 const resumed={...answer,id:'resumed-answer',parentToolCallId:'resume',createdAt:'2026-11-13T00:01:05Z',content:'继续后的最终结论'};
 render([progress,...tools,answer,resumed],false,[brief,second]);await frame();
 check(document.querySelectorAll('.message-row.user').length===2,'resume preserves both briefs');
 checkCounts(4);
 check(document.querySelectorAll('[data-message-id="answer"]').length===1&&visibleText().includes('继续后的最终结论'),'resume preserves ordered unique conclusions');
 render([{...progress,status:'aborted',content:'中断前的进展'},...tools]);await frame();
 check(visibleText().includes('中断前的进展'),'interrupted partial stays readable');
 const failed={...answer,id:'failed',content:'失败前的说明',status:'error',error:{code:'MODEL_ERROR',message:'模型请求失败'}};
 render([progress,...tools,failed]);await frame();
 const errorCard=document.querySelector('.message-error');
 check(errorCard?.checkVisibility()&&!errorCard.closest('.turn-process'),'failure card stays outside collapsed process');
 flushSync(()=>errorCard.querySelector('.message-error-toggle').click());await frame();
 check(visibleText().includes('模型请求失败'),'raw error remains accessible through its detail toggle');
 render([progress,...tools,answer]);await frame();await frame();
 const thought=row('thought','assistant','',1,{thinking:'检查文件',status:'streaming'});
 run={tasks:[brief],items:[{kind:'thinking',message:thought}]};
 const renderThought=(message,isActive)=>{
  flushSync(()=>{
   root.render(<I18nextProvider i18n={i18n}><SubagentTranscript run={{tasks:[brief],items:[{kind:'thinking',message}]}} isActive={isActive}/></I18nextProvider>);
   cardRoot.render(<I18nextProvider i18n={i18n}><ToolRow message={{...brief,toolName:'Task',toolStatus:'success',toolResult:{details:{delegationId:'delegate',status:isActive?'running':'completed'}}}} delegate={{tasks:[brief],items:[{kind:'thinking',message}]}} variant="topology"/></I18nextProvider>);
  });
 };
 renderThought(thought,true);await frame();checkCounts(1);
 renderThought({...thought,status:'complete'},false);await frame();checkCounts(0);
 render([progress,...tools,answer]);await frame();await frame();checkCounts(4);
 // Literal HTML from a delegate report reaches the real rehypeRaw/sanitize pipeline.
 const summaryReport='<summary>\n第一阶段已实施，保持未提交；分支与 HEAD 仍为指定值。根因包括删除后 Git 归属元数据消失、刷新键遗漏计数、项目内写入被过滤，以及文件汇总未更新最近触碰顺序；现按会话隔离保留有界观察记录，支持 Composer 重挂载。\n</summary>\n\n<changes>\n\n- 保留实际变更列表。\n\n</changes>';
 for(const theme of ['light','dark']){
  document.documentElement.dataset.theme=theme;
  render([{...answer,content:summaryReport}]);await frame();await frame();
  const summary=document.querySelector('[data-message-id="answer"] summary');
  check(summary?.textContent.includes('第一阶段已实施'),'literal delegate summary survives Markdown sanitization in '+theme);
  const style=getComputedStyle(summary);
  check(style.display==='block'&&style.listStyleType==='none','standalone report summary paints no browser marker in '+theme+': '+style.display+'/'+style.listStyleType);
  check(Math.abs(rect(summary).left-rect(summary.closest('.prose-chat')).left)<1,'report summary aligns with answer prose in '+theme);
  check(document.querySelector('[data-message-id="answer"] li')!==null,'report change bullets retain list semantics in '+theme);
  render([{...answer,content:'<details>\n<summary>实际折叠标题</summary>\n\n折叠内容仍可展开。\n\n</details>'}]);await frame();await frame();
  const details=document.querySelector('[data-message-id="answer"] details');
  const trigger=details?.querySelector(':scope > summary');
  check(Boolean(trigger)&&!details.open,'actual details starts collapsed in '+theme);
  check(getComputedStyle(trigger).display==='list-item','actual details retains native disclosure marker in '+theme);
  trigger.click();await frame();
  check(details.open,'actual details opens on summary click in '+theme);
  trigger.click();await frame();
  check(!details.open,'actual details closes on summary click in '+theme);
 }
 render([progress,...tools,answer]);await frame();await frame();
 document.documentElement.dataset.theme='light';
 if(header().getAttribute('aria-expanded')==='true')toggle();
 // Enter through real Task cards and the store event reducer, keeping the dock mounted.
 const sessionId='delegate-panel-fixture';
 const receipt=id=>useAppStore.getState().messages.find(message=>message.toolCallId===id);
 let previousEntries;
 function LiveCards(){
  const messages=useAppStore(state=>state.messages);
  previousEntries=reuseTranscriptEntries(previousEntries,buildTranscriptEntries(messages).entries);
  return previousEntries.flatMap(entry=>entry.kind==='assistant-turn'?entry.parts.flatMap(part=>
   part.kind==='activity'?part.items.filter(item=>item.kind==='tool').map(item=><ToolRow key={item.message.id}
    message={item.message} delegate={item.delegate} variant={isDelegationActivityItem(item)?'topology':'default'}/>):[]):[]);
 }
 function LivePanel(){
  const selection=useAppStore(state=>state.subagentPanel);
  return selection?<SubagentPanel selection={selection}/>:null;
 }
 flushSync(()=>{
  useAppStore.setState({activeSessionId:sessionId,messages:[],subagentPanel:null,transcriptViews:{},
   runningSessions:{[sessionId]:true},latestTurnResults:{}});
  root.render(<I18nextProvider i18n={i18n}><LivePanel/></I18nextProvider>);
  cardRoot.render(<I18nextProvider i18n={i18n}><LiveCards/></I18nextProvider>);
 });
 let tick=Date.now(),parentTurnId='delegate-fixture-turn';
 const emit=async(event,parentToolCallId)=>{
  flushSync(()=>useAppStore.getState().handleAgentEvent({sessionId,turnId:parentToolCallId?'child-'+parentToolCallId:parentTurnId,ts:++tick,event,
   ...(parentToolCallId?{parentToolCallId,agentName:'explorer'}:{})}));
  await frame();await frame();
 };
 const startTask=async(id,task,resume)=>{
  await emit({type:'tool_start',toolCallId:id,toolName:'Task',args:{agent:'explorer',task,...(resume?{resume}:{})}});
  await emit({type:'tool_end',toolCallId:id,result:{details:{delegationId:'del-'+id,status:'running'}},isError:false});
 };
 const settleTask=async id=>{
  const message=receipt(id);
  await emit({type:'message_end',message:{...message,toolResult:{details:{delegationId:'del-'+id,status:'completed'}}}});
 };
 const childMessage=(id,call,content,status='streaming')=>({id,role:'assistant',content,status,
  createdAt:new Date(tick).toISOString(),parentToolCallId:call,agentName:'explorer'});
 const editStep=async(call,id)=>{
  const path=id+'.ts';
  await emit({type:'tool_start',toolCallId:id,toolName:'Edit',args:{path}},call);
  await emit({type:'tool_end',toolCallId:id,result:{details:{root:'workspace',review:{
   version:1,snapshotId:'snapshot-'+id,messageId:id,path,operation:'edit',status:'modified',state:'active',
   additions:4,deletions:1,hunks:[{header:'@@ -1,1 +1,2 @@',lines:[
    {type:'del',text:'before'},{type:'add',text:'after'},{type:'add',text:'more'}]}],reversible:true,
  }}},isError:false},call);
 };
 const panelText=()=>document.querySelector('[data-testid="subagent-panel"]').innerText;
 const latestCard=()=>[...document.querySelectorAll('#card .subagent-topology-node')].at(-1);
 await startTask('first','First delegated brief');
 flushSync(()=>document.querySelector('#card .subagent-topology-node-header').click());await frame();await frame();
 check(panelText().includes('First delegated brief'),'clicking the real Task card opens its brief');
 const liveMessage=childMessage('live-child','first','Checking first child');
 await emit({type:'message_start',message:liveMessage},'first');
 await editStep('first','first-edit');
 const showMark=async mark=>{
  const message=receipt('first');
  await emit({type:'message_end',message:{...message,toolResult:{details:{
   ...message.toolResult.details,delegateCompactions:[mark],
  }}}});
 };
 const anchor={id:'child-mark',throughMessageId:'first:tool:first-edit',summaryTokens:0,summarized:false};
 await showMark({...anchor,generation:0,phase:'running',attempt:1});
 check(panelText().includes(i18n.t('chat.compactionRowRunning')),'open child panel shows live compaction');
 await showMark({...anchor,generation:2,summarized:true,summaryTokens:14});
 check(panelText().includes(i18n.t('chat.compactionRow',{times:2}))&&!panelText().includes(i18n.t('chat.compactionRowRunning')),
  'completion replaces the live child mark without reopening');
 check(document.querySelectorAll('[data-compaction-id="child-mark"]').length===1,'child mark stays out of parent transcript');
 const childHeader=()=>document.querySelector('[data-testid="subagent-panel"] .turn-process-body .tool-activity-header');
 const childSummary=childHeader().innerText;
 const writes=useAppStore.getState().getWriteProgress();
 flushSync(()=>{
  writes.observe({sessionId,ts:++tick,event:{type:'message_start',message:{id:'parent-stream',role:'assistant',status:'streaming',content:''}}});
  writes.observe({sessionId,ts:++tick,event:{type:'write_progress',messageId:'parent-stream',toolCallId:'parent-write',toolName:'Write',path:'parent-only.ts',lines:42}});
 });
 await frame();
 check(writes.getPending(sessionId)?.[0]?.toolCallId==='parent-write' && childSummary.trim() &&
  childHeader().innerText===childSummary && !panelText().includes('parent-only.ts') && !childHeader().querySelector('.write-progress-total'),
  'an active delegate retains its own tool summary during a parent write');
 flushSync(()=>writes.clear(sessionId));
 await emit({type:'message_update',message:{...liveMessage,content:'Checking first child and streaming'},deltaText:' and streaming'},'first');
 check(panelText().includes('Checking first child and streaming'),'mounted panel follows message updates without reopening');
 check(latestCard().querySelector('.subagent-topology-node-steps')?.textContent==='2 个步骤','live card counts child progress and its tool');
 await emit({type:'tool_start',toolCallId:'rejected-resume',toolName:'Task',args:{agent:'explorer',task:'Rejected brief',resume:'del-first'}});
 check(panelText().includes('Checking first child and streaming'),'pending resume does not detach the live panel history');
 await emit({type:'tool_end',toolCallId:'rejected-resume',result:{isError:true,content:[{type:'text',text:'Delegation is still running; call TaskWait first'}]},isError:true});
 check(panelText().includes('Checking first child and streaming'),'rejected running resume keeps original live child history');
 const failedRow=document.querySelector('#card .tool-row:not(.subagent-topology-node)');
 flushSync(()=>failedRow.querySelector('button').click());await frame();
 check(!failedRow.querySelector('.subagent-run'),'failed parent row never borrows a child conversation');
 const afterRefusal={...liveMessage,content:'Checking first child and streaming after refusal'};
 await emit({type:'message_update',message:afterRefusal,deltaText:' after refusal'},'first');
 check(panelText().includes(afterRefusal.content),'child keeps streaming into the same panel after rejected resume');
 await emit({type:'message_end',message:{...afterRefusal,status:'complete'}},'first');
 await emit({type:'message_end',message:childMessage('first-final','first','First final report','complete')},'first');
 await settleTask('first');
 await startTask('second','Second delegated brief','del-first');
 check(panelText().includes('First final report')&&panelText().includes('Second delegated brief'),
  'accepted resume keeps settled history before its first new child event');
 check(latestCard().querySelector('.subagent-topology-node-steps')?.textContent==='2 个步骤',
  'accepted resume retains old steps before new work starts');
 await editStep('second','second-edit');
 const secondMessage=childMessage('second-child','second','Second final report','complete');
 await emit({type:'message_end',message:secondMessage},'second');
 await settleTask('second');
 await startTask('third','Third delegated brief','del-first');
 await editStep('third','third-edit');
 const thirdMessage=childMessage('third-child','third','Third live report');
 await emit({type:'message_start',message:thirdMessage},'third');
 const positions=['First delegated brief','First final report','Second delegated brief','Second final report','Third delegated brief','Third live report']
  .map(text=>panelText().indexOf(text));
 check(positions.every((position,index)=>position>=0&&(!index||position>positions[index-1])),
  'older-id resume preserves ordered briefs, processes and reports in the open panel');
 check(document.querySelectorAll('[data-testid="subagent-panel"] .message-row.user').length===3,'rejected brief never becomes a conversation turn');
 check(latestCard().querySelector('.subagent-topology-node-steps')?.textContent==='4 个步骤','latest card retains process counts from all successful rounds');
 for(const [index,id] of ['first','second','third'].entries()){
  const card=document.querySelector('#card .subagent-topology-node[data-message-id="'+receipt(id).id+'"]');
  check(card?.querySelector('.subagent-topology-node-steps')?.textContent===(index+2)+' 个步骤',id+' historical card retains its own process count');
  check(card?.querySelector('.subagent-topology-node-files-label')?.textContent===i18n.t('chat.composerChanges.files',{fileCount:index+1}),id+' historical card retains changed files');
  check(card?.querySelector('.diff-count-add')?.textContent==='+'+((index+1)*4),id+' historical card retains additions');
  check(card?.querySelector('.diff-count-del')?.textContent==='−'+(index+1),id+' historical card retains deletions');
 }
 const panel=document.querySelector('[data-testid="subagent-panel"]');
 const oldSecondCard=document.querySelectorAll('#card .subagent-topology-node-header')[1];
 flushSync(()=>oldSecondCard.click());await frame();await frame();
 check(document.querySelector('[data-testid="subagent-panel"]')===panel&&panelText().includes('Third live report'),
  'clicking an older resume card keeps the same latest mounted conversation');
 for(const header of document.querySelectorAll('#card .subagent-topology-node-header')){
  flushSync(()=>{useAppStore.setState({subagentPanel:null});});await frame();
  flushSync(()=>header.click());await frame();await frame();
  check(panelText().includes('Third live report'),'every historical card reopens the latest complete conversation');
 }
 await startTask('readonly','Read-only delegated brief');
 await emit({type:'tool_start',toolCallId:'readonly-read',toolName:'Read',args:{path:'fixture.ts'}},'readonly');
 await emit({type:'tool_end',toolCallId:'readonly-read',result:'fixture contents',isError:false},'readonly');
 await settleTask('readonly');
 check(latestCard().querySelector('.subagent-topology-node-steps')?.textContent==='1 个步骤','settled read-only card keeps its step');
 check(latestCard().querySelector('.subagent-topology-node-files-label')?.textContent===i18n.t('chat.subagentNoFileChanges'),
  'settled read-only card explicitly reports no recorded file changes');
 // Exercise the user-reachable activity group -> topology -> dock path.
 function BackgroundCards(){
  const messages=useAppStore(state=>state.messages);
  const running=useAppStore(state=>state.runningSessions[sessionId]??false);
  const entries=buildTranscriptEntries(messages).entries;
  return entries.filter(entry=>entry.kind==='assistant-turn').flatMap(entry=>entry.parts.filter(part=>part.kind==='activity'))
   .map((part,index)=><ActivityGroup key={index} items={part.items} isActive={running} turnActive={running}/>);
 }
 for(const stopped of [false,true]){
  flushSync(()=>{
   useAppStore.setState({messages:[],subagentPanel:null,transcriptViews:{},agentStatuses:{},
    runningSessions:{[sessionId]:true},latestTurnResults:{}});
   cardRoot.render(<I18nextProvider i18n={i18n}><BackgroundCards key={String(stopped)}/></I18nextProvider>);
  });
  const id=stopped?'background-stop':'background-natural';
  api.getStatus=async()=>({status:{sessionId,isRunning:false,runningSubagents:1,runningDelegationIds:['del-'+id]}});
  parentTurnId='parent-'+id;
  await emit({type:'message_end',message:{id:'user-'+id,role:'user',content:'Start background work',
   status:'complete',createdAt:new Date(tick).toISOString()}});
  await startTask(id,'Background brief '+id);
  await emit({type:'message_start',message:childMessage('initial-'+id,id,'Initial child progress')},id);
  if(document.querySelector('#card .tool-activity-header[aria-expanded="false"]')){flushSync(()=>document.querySelector('#card .tool-activity-header').click());await frame();}
  check(!!document.querySelector('#card .subagent-topology-node-header'),'background node mounted');
  flushSync(()=>document.querySelector('#card .subagent-topology-node-header').click());await frame();await frame();
  const mountedPanel=document.querySelector('[data-testid="subagent-panel"]');
  await emit(stopped?{type:'error',error:{code:'TURN_ABORTED',message:'Stopped',retriable:false}}:{type:'agent_end',messages:[]});
  check(!useAppStore.getState().runningSessions[sessionId],'parent is inactive after '+id);
  if(document.querySelector('#card .tool-activity-header[aria-expanded="false"]')){flushSync(()=>document.querySelector('#card .tool-activity-header').click());await frame();}
  check(!!document.querySelector('#card .subagent-topology-node.outcome-running'),
   'outer topology retains actual background running status after '+id);
  check(!!document.querySelector('#root .subagent-detail-badge.outcome-running'),'detail agrees with running topology after '+id);
  const late=childMessage('late-'+id,id,'Late progress '+id);
  await emit({type:'message_start',message:late},id);
  if(document.querySelector('#root .assistant-process-peek')){flushSync(()=>document.querySelector('#root .assistant-process-peek').click());await frame();}
  check(document.querySelector('[data-testid="subagent-panel"]')===mountedPanel&&
   findSubagentConversation(useAppStore.getState().messages,'del-'+id)?.item.delegate?.items.some(({message})=>message.id===late.id),
   'inactive parent retains the mounted dock and receives late child progress after '+id);
  if(stopped){
   api.getStatus=async()=>({status:{sessionId,isRunning:false}});
   flushSync(()=>useAppStore.setState({agentStatuses:{[sessionId]:{sessionId,isRunning:false,runningSubagents:0}}}));
   await frame();await frame();
   check(!!document.querySelector('#card .subagent-topology-node.outcome-aborted'),'missing child stops spinning after runtime loss');
   check(!!document.querySelector('#root .subagent-detail-badge.outcome-aborted'),'dock agrees after runtime loss');
   flushSync(()=>useAppStore.setState({runningSessions:{[sessionId]:true}}));
   await frame();
   check(!document.querySelector('#card .subagent-topology-node.outcome-running'),'new parent work cannot revive a missing child');
   flushSync(()=>useAppStore.setState({runningSessions:{}}));
  }
  const status=stopped?'failed':'completed',message=receipt(id);
  await emit({type:'message_end',message:{...message,toolResult:{details:{delegationId:'del-'+id,status,
   startedAt:tick-100,completedAt:tick}}}});
  check(!useAppStore.getState().runningSessions[sessionId],'child settlement never revives parent '+id);
  if(document.querySelector('#card .tool-activity-header[aria-expanded="false"]')){flushSync(()=>document.querySelector('#card .tool-activity-header').click());await frame();}
  check(!!document.querySelector('#card .subagent-topology-node.outcome-'+status),
   'outer topology shows the settled background '+status+' when expanded');
  check(!!document.querySelector('#root .subagent-detail-badge.outcome-'+status),'dock agrees with background '+status);
  check(!document.querySelector('#card .subagent-topology-node.outcome-running'),'terminal background card stops running');
 }
 flushSync(()=>{root.unmount();cardRoot.unmount()});
 return {checks,samples};
})().catch(error=>({error:String(error),stack:error.stack,checks,samples}));
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      resolve: { alias: [
        { find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') },
        { find: 'react-i18next', replacement: require.resolve('react-i18next') },
      ] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'SubagentProcess', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const css = await loadStyles();
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><html data-platform="win32" data-theme="light"><meta charset="utf-8"><style>${css}</style>
      <style>*{box-sizing:border-box}body{margin:0;font:14px/1.6 sans-serif}.work-panel{height:850px;animation:none}.subagent-detail-hero{position:static}</style>
      <aside class="work-panel" style="--work-panel-width:800px"><div class="work-panel-viewport"><div class="work-panel-main"><div class="work-panel-body">
      <section class="subagent-panel"><div class="subagent-panel-scroll"><div><div class="subagent-detail"><header class="subagent-detail-hero">修复者 · 已完成</header>
      <div class="subagent-run"><div class="subagent-run-follow"><div class="subagent-run-rows is-panel-flow"><div id="root"></div></div></div></div>
      </div></div></div></section></div></div></div></aside><div id="card" class="thread-content"></div><script>${script.replaceAll('</script', '<\\/script')}</script></html>`);
    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    browserClosed = new Promise(resolve => child.once('close', resolve));
    const endpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', data => { stderr += data; const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) resolve(match[1]); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Browser exited ' + code + ': ' + stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    let id = 0;
    const pending = new Map();
    socket.on('message', raw => { const msg = JSON.parse(raw); if (msg.id) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(msg.error) : p.resolve(msg.result); } });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const loaded = new Promise(resolve => { const listener = raw => { const msg = JSON.parse(raw); if (msg.method === 'Page.loadEventFired' && msg.sessionId === sessionId) { socket.off('message', listener); resolve(); } }; socket.on('message', listener); });
    await send('Page.navigate', { url: pathToFileURL(page).href }, sessionId);
    await loaded;
    const evaluated = await send('Runtime.evaluate', { expression: 'window.resultPromise', awaitPromise: true, returnByValue: true }, sessionId);
    assert.equal(evaluated.exceptionDetails, undefined, JSON.stringify(evaluated));
    const result = evaluated.result.value;
    assert.ok(result, 'browser fixture result missing');
    if (process.env.ASTERDESK_SUBAGENT_SCREENSHOT) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
      writeFileSync(process.env.ASTERDESK_SUBAGENT_SCREENSHOT, Buffer.from(data, 'base64'));
    }
    assert.equal(result.error, undefined, JSON.stringify(result, null, 2));
    assert.equal(result.samples.length, 8);
    console.log('Subagent process assertions: ' + result.checks.length);
    console.log('Subagent process bounds: ' + JSON.stringify(result.samples));
  } finally {
    await closeFixtureBrowser(child, socket, browserClosed);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
