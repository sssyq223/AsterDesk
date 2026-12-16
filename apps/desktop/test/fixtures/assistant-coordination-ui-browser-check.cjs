const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\','/'),scratch=process.env.PI_SCRATCH_DIR;
if(!root||!scratch)throw Error('ASTERDESK_TEST_ROOT and PI_SCRATCH_DIR are required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const dir=path.join(scratch,'assistant-ui-browser');fs.mkdirSync(dir,{recursive:true});
 const entry=`import React from 'react';import{createRoot}from'react-dom/client';
 import{AssistantTurn}from'${root}/apps/desktop/src/features/chat/transcript/AssistantTurn';
 import{SessionHoverCard}from'${root}/apps/desktop/src/features/sessions/SessionHoverCard';
 import{AssistantTimeProvider}from'${root}/apps/desktop/src/features/chat/transcript/AssistantTimeMarker';
 const root=createRoot(document.getElementById('root'));
 const reply=(id,content)=>({kind:'message',message:{id,role:'assistant',content,createdAt:new Date().toISOString()}});
 const error={id:'failed',role:'tool',toolStatus:'error',error:{message:"target permission mode exceeds the sending session's authorization"}};
 const receipt={id:'spawn',role:'tool',toolStatus:'success',toolName:'plugin_pi_session_orchestrator_SessionTask',toolArgs:{action:'spawn',title:'检查文档'},toolResult:{details:{accepted:true,sessionId:'worker',messageId:'delivery'}}};
 const parts=[reply('ack','我先安排检查。'),{kind:'activity',items:[{message:error},{message:receipt}]},reply('dispatch','已交给新会话处理。')];
 const anchor=document.getElementById('anchor');
 window.renderTrial=(append=false,onlyDuplicate=false)=>{window.onlyDuplicate=onlyDuplicate;root.render(<><AssistantTurn entry={{kind:'assistant-turn',anchorId:'turn',messages:[],parts:append?[...parts,reply('progress','正在读取文档。'),reply('final','检查已完成。')]:parts}} isActive={true}/><SessionHoverCard key={String(onlyDuplicate)} card={{session:{id:'worker',title:'检查文档',permissionMode:'ask',modelId:'test-model',updatedAt:Date.now()},target:anchor,temporary:true,space:'临时对话'}} refreshProject={async()=>({space:'临时对话'})} onOpenSession={()=>{}} keepVisible={()=>{}} scheduleHide={()=>{}}/></>)};
 const history=reply('history','Earlier reply');history.message.createdAt='2026-10-30T11:00:00';
 const first={...receipt,createdAt:'2026-10-30T13:04:50',toolArgs:{action:'spawn',title:'等待90秒后完成测试'}};
 const second={...receipt,id:'steer',createdAt:'2026-10-30T13:05:16',toolArgs:{action:'send',title:'补充测试验收标记'},toolResult:{details:{accepted:true,sessionId:'worker',messageId:'supplement'}}};
 const final=reply('followup','补充要求已转达给正在执行的原工作会话。');final.message.createdAt='2026-10-30T13:05:17';
 window.renderTimeTrial=(append=false)=>{const parts=[history,{kind:'activity',items:[{message:first}]},...(append?[{kind:'activity',items:[{message:second}]},final]:[])];const messages=parts.flatMap(p=>p.kind==='message'?[p.message]:p.items.map(i=>i.message));root.render(<AssistantTimeProvider messages={messages}><AssistantTurn entry={{kind:'assistant-turn',anchorId:'time-turn',messages,parts}} isActive={false}/></AssistantTimeProvider>)};
 const guide={kind:'message',message:{id:'guidance',role:'user',steering:true,content:'省点token',createdAt:new Date().toISOString()}};
 window.renderSteeringTrial=(settled=false,reload=false)=>{let parts=[{kind:'activity',items:[{message:{id:'busy',role:'tool',toolStatus:'running',content:''}}]},guide,...(settled?[reply('stopped','评审已停。')]:[])];if(reload)parts=JSON.parse(JSON.stringify(parts));root.render(<AssistantTurn key={reload?'reloaded':'live'} entry={{kind:'assistant-turn',anchorId:'steering-turn',parts}} isActive={!settled}/>)};
 window.renderTrial();`;
 const mocks={
 'react-i18next':`export const useTranslation=()=>({t:(key,p)=>({'sessionCollaboration.currentTask':'当前任务','sessionCollaboration.recentExchange':'最近往来','sessionCollaboration.result':'结果','sessionCollaboration.incomingFrom':'来自 助理','sessionCollaboration.outgoingTo':'发给 助理','sessionCollaboration.statusRunning':'进行中'}[key]||p?.defaultValue||key)});`,
 'app-store':`const state={plugins:[],selectSession:()=>{},loadSessionDetail:()=>{},archivedSessions:[],modelBindings:[],activeProject:{},activeSessionId:'assistant',appSettings:{},sideAskPanels:{},pendingForkSessionIds:{},setMessageThinkingExpanded:()=>{},showThinking:false,thinkingExpandedByDefault:false,copyMessage:()=>{},deleteMessage:()=>{},openSideAskPanel:()=>{},branchingMessageId:null};export const useAppStore=fn=>fn(state);`,
 'api':`export const api={getSessionCollaboration:async()=>({currentTask:{messageId:'delivery',senderSession:{sessionId:'assistant',title:'私人助理'},preview:'唯一当前任务'},recentExchanges:window.onlyDuplicate?[{messageId:'delivery',peer:{title:'私人助理'},preview:'唯一当前任务'}]:[{messageId:'delivery',peer:{title:'私人助理'},preview:'唯一当前任务'},{messageId:'other',peer:{title:'旧会话'},preview:'独立历史消息',direction:'incoming'}],status:'running',createdSessions:[]})};`,
 'session-collaboration-reader':`export const observeSessionCollaboration=(s,m,fn)=>{fn({currentTask:{messageId:m,status:'running'},status:'running'});return()=>{}};`,
 'session-runtime':`export const sessionRuntime={subscribe:()=>()=>{}};`,
 'TranscriptContext':`import{createContext}from'react';export const TranscriptContext=createContext(null);export const TranscriptProvider=({children})=>children;export const useTranscriptContext=()=>({assistantChatMode:true,sideAskSelection:null,toolCallAnchors:new Map(),messages:[]});export const useToolRunContext=()=>({});`,
 'assistant-turns':`export const assistantTurnMessages=e=>e.parts.flatMap(p=>p.kind==='message'?[p.message]:p.items.map(x=>x.message));export const assistantTurnContent=e=>assistantTurnMessages(e).filter(m=>m.role==='assistant').map(m=>m.content).join('');export const assistantTurnUsage=()=>undefined;export const assistantTurnResponseDuration=()=>undefined;export const assistantTurnResponseOutputTokens=()=>undefined;export const reuseReadonlyMap=(a,b)=>b;export const subagentRunsEqual=()=>true;`,
 'subagent-topology':`export const collectDelegationStatuses=()=>new Map();export const collectDelegationTimings=()=>new Map();`,
 'turn-process':`export const isFailedAssistantPart=()=>false;export const projectTurnProcess=()=>({});export const projectThinkingVisibility=()=>({});export const processPartHasVisibleContent=()=>false;export const resolveThinkingDisplayMode=()=> 'hidden';export const shouldGroupTurnProcess=()=>false;export const turnProcessStepCount=()=>0;`,
 'session-work-mode':`export const resolveSessionWorkMode=()=> 'agent';`,
 'message-action-menu':`export const useMessageActionMenu=()=>()=>{};export const showMessageActionMenu=()=>{};export const buildAssistantMessageMenuItems=()=>[];`,
 'ChatMessage':`import React from'react';export const ChatMessage=({message})=><div className="reply">{message.content}</div>;`,
 };
 const stubs=['ChatTimestamp','ElapsedTime','UsageIndicators','MessageAttachments','ActivityGroup','ModelBindingLabel','MessageMeta','TranscriptBlocks','ProcessDetailsSection','TranscriptPrimitives'];
 const allStub=`export const ChatTimestamp=()=>null,ElapsedTime=()=>null,ContextTokenIndicator=()=>null,StepMetaDetails=()=>null,TokenUsageMeta=()=>null,MessageAttachments=()=>null,ActivityGroup=()=>null,ModelBindingLabel=()=>null,MessageMeta=()=>null,TranscriptBlocks=()=>null,ProcessDetailsSection=()=>null,PendingDots=()=>null,StopIndicator=()=>null,RollbackError=()=>null;export const isAssistantProcessShell=()=>false;export const isPrivateAssistantTurn=()=>true;export const getAssistantCopyPayload=()=>null;export const hasContextCompaction=()=>false;export const contextCompactionCount=()=>0;`;
 for(const x of stubs)mocks[x]=allStub;
 mocks['assistant-turns'] += 'export const messageThinking=()=>undefined;';
 Object.assign(mocks, {
  'TurnProcess':'export const TurnProcess=()=>null;',
  'MessageRow':`import React from 'react';export const MessageRow=({message})=><div className={'message-row '+message.role} data-row-role={message.role}><div className="message-col"><div className="message-bubble">{message.content}</div></div></div>;`,
  'Markdown':`import React from 'react';export const Markdown=({children,content})=><div>{children||content}</div>;`,
  'shared':'export const AssistantErrorMessage=()=>null,CopyButton=()=>null,MessageMeta=()=>null;',
  'TranscriptMenu':'export const useChatTextActions=()=>({});export const useTranscriptMenu=()=>()=>{};',
  'menu-items':'export const assistantTurnMenuItems=()=>[];',
  'blocking-overlay':'export const useBlockingOverlay=()=>false;',
  'assistant-presentation':`import{createContext}from'react';export const AssistantPresentationContext=createContext(true);`,
  'streaming-text':`import{createContext}from'react';export const StreamingRevealContext=createContext(false);export const useStreamingText=t=>t;`,
 });
 mocks.ActivityGroup += 'export const activityItemsEqual=()=>true;export const hasRenderableActivity=()=>false;';
 mocks['turn-process'] = mocks['turn-process'].replace('projectTurnProcess=()=>({})','projectTurnProcess=e=>({process:[],responses:e.parts.filter(p=>p.kind==="message")})');
 mocks['turn-process'] = mocks['turn-process'].replace('projectThinkingVisibility=()=>({})','projectThinkingVisibility=()=>[]');
 mocks['app-store'] = mocks['app-store'].replace('const state={','const state={plugins:[],sessions:[],sessionMeta:{},');
 mocks['app-store'] = mocks['app-store'].replace('sessionMeta:{},','sessionMeta:{worker:{}},');
 mocks['session-collaboration-reader'] = `export const observeSessionCollaboration=o=>{let active=true;const settle=event=>{const {id,status,outcome}=event.detail;const receipts=window.receiptStates??={};receipts[id]={messageId:id,status,taskOutcome:outcome};o.onSummary({recentExchanges:Object.values(receipts)})};window.addEventListener('fixture-receipt',settle);o.read(o.sessionId,o.messageId).then(s=>{if(active)o.onSummary(s)});return()=>{active=false;window.removeEventListener('fixture-receipt',settle)}};`;
 mocks['react-i18next'] = mocks['react-i18next'].replace('({t:', "({i18n:{language:'zh-CN'},t:");
 mocks.Markdown = `import React from'react';export const Markdown=({source})=><div>{source}</div>;`;
 mocks.api = mocks.api.replace("preview:'唯一当前任务'", "text:'唯一当前任务'");
 mocks['react-i18next'] = mocks['react-i18next'].replace('sessionCollaboration.recentExchange', 'sessionCollaboration.recentMessages');
 await build({stdin:{contents:entry,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:dir+'/app.js',jsx:'automatic',loader:{'.css':'empty'},plugins:[{name:'isolated-ui',setup(b){b.onResolve({filter:/.*/},args=>{if(args.path.startsWith('@'))return;const key=args.path==='react-i18next'?'react-i18next':args.path.split('/').pop();if(mocks[key])return{path:key,namespace:'mock'}});b.onLoad({filter:/.*/,namespace:'mock'},args=>({contents:mocks[args.path],loader:'tsx',resolveDir:root+'/apps/desktop'}));}}]});
 fs.writeFileSync(dir+'/index.html',`<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;color:#222;padding:24px}.message{max-width:720px}.reply,.assistant-status-message{padding:16px;margin:12px 0;background:#f4f6f8;border-radius:18px}.assistant-status-message{color:#803d20}.sidebar-session-hover-card{background:white;border:1px solid #ccd5df;border-radius:16px;padding:18px;box-shadow:0 5px 24px #ccc;max-width:320px}.sidebar-session-hover-card-section{margin:12px 0}.sidebar-session-hover-card-section>span{display:block}.sidebar-session-hover-card-section-label{font-weight:bold}#anchor{position:absolute;left:800px;top:30px;width:80px;height:30px}.sidebar-session-hover-card-footer{font-size:12px}</style><div id="anchor">侧栏会话</div><div id="root"></div><script src="app.js"></script>`);
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('file:///'+dir.replace(/\\/g,'/')+'/index.html');
 await page.addStyleTag({content:fs.readFileSync(root+'/apps/desktop/src/components/assistant-work-links.css','utf8')});
 await page.waitForSelector('.assistant-work-links button',{timeout:4000}).catch(e=>{throw Error(errors.join(', ')||e.message)});await page.waitForSelector('.sidebar-session-hover-card');await page.waitForTimeout(150);
 const before=await page.locator('.assistant-work-links').boundingBox();await page.evaluate(()=>window.originalChip=document.querySelector('.assistant-work-links'));
 await page.evaluate(()=>window.renderTrial(true));await page.getByText('检查已完成。',{exact:true}).waitFor();const after=await page.locator('.assistant-work-links').boundingBox();
 assert.equal(await page.evaluate(()=>window.originalChip===document.querySelector('.assistant-work-links')),true);assert.equal(after.y,before.y);
 assert.equal(await page.getByText('唯一当前任务',{exact:true}).count(),1);assert.equal(await page.getByText('独立历史消息',{exact:true}).count(),1);
 await page.screenshot({path:dir+'/verified.png',fullPage:true});
 await page.evaluate(()=>window.renderTrial(true,true));await page.waitForTimeout(200);assert.equal(await page.getByText('最近往来',{exact:true}).count(),0);assert.equal(await page.getByText('唯一当前任务',{exact:true}).count(),1);
 await page.addStyleTag({content:fs.readFileSync(root+'/apps/desktop/src/features/chat/transcript/assistant-conversation.css','utf8')});
 await page.evaluate(()=>{const root=document.getElementById('root');root.classList.add('assistant-conversation');root.style.cssText='width:720px;margin:auto';document.getElementById('anchor').hidden=true});
 await page.addStyleTag({content:':root{--ds-text-muted:#718096;--text-sm:14px;--ds-surface-secondary:#f6f7f8}'});
 await page.clock.install({time:new Date(2026,9,30,14)});
 await page.evaluate(()=>window.renderTimeTrial());
 await page.waitForFunction(()=>document.querySelectorAll('.assistant-time-marker').length===2);
 assert.deepEqual(await page.locator('.assistant-time-marker').allTextContents(),['11:00','13:04']);
 await page.evaluate(()=>window.timeChip=document.querySelector('.assistant-work-links'));
 const cardY=(await page.locator('.assistant-work-links').boundingBox()).y;
 await page.evaluate(()=>window.renderTimeTrial(true));
 await page.getByText('补充要求已转达给正在执行的原工作会话。',{exact:true}).waitFor();
 assert.equal(await page.locator('.assistant-time-marker').count(),2);
 assert.match(await page.locator('.assistant-chat-bubble').last().getAttribute('title'),/13:05:17/);
 assert.equal(await page.locator('.message-action-timestamp').count(),0);
 assert.equal(await page.locator('.assistant-work-links').count(),2);
 assert.equal(await page.evaluate(()=>window.timeChip===document.querySelector('.assistant-work-links')),true);
 assert.equal((await page.locator('.assistant-work-links').first().boundingBox()).y,cardY);
 assert.equal(await page.evaluate(()=>{const marker=document.querySelectorAll('.assistant-time-marker')[1];return marker.nextElementSibling?.classList.contains('assistant-work-links')}),true);
 const centered=await page.locator('.assistant-time-marker').evaluateAll(els=>els.map(e=>{const r=e.getBoundingClientRect();return Math.abs(r.x+r.width/2-innerWidth/2)<1}));
 assert.ok(centered.every(Boolean));
 await page.screenshot({path:dir+'/task-time-verified.png',fullPage:true});
 const height=(await page.locator('.assistant-work-link').first().boundingBox()).height;
 assert.ok(height>=30 && height<=36, String(height));
 const receiptUpdate=(id,status,outcome)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent('fixture-receipt',{detail})),{id,status,outcome});
 await receiptUpdate('delivery','completed');
 await page.waitForFunction(()=>document.querySelectorAll('.assistant-work-links').length===1);
 assert.deepEqual(await page.locator('.assistant-time-marker').allTextContents(),['11:00','13:05']);
 await receiptUpdate('supplement','cancelled');
 await page.waitForFunction(()=>!document.querySelector('.assistant-work-links'));
 assert.deepEqual(await page.locator('.assistant-time-marker').allTextContents(),['11:00','13:05']);
 await receiptUpdate('delivery','completed',{state:'paused'});
 await page.waitForSelector('.assistant-work-pill[data-state="paused"]');
 assert.deepEqual(await page.locator('.assistant-time-marker').allTextContents(),['11:00','13:04']);
 await page.addStyleTag({content:fs.readFileSync(root+'/packages/chat-ui/src/messages.css','utf8').replace('@import "./queued-prompts.css";',fs.readFileSync(root+'/packages/chat-ui/src/queued-prompts.css','utf8'))});
 for(const [settled,reload] of [[false,false],[true,false],[true,true]]) {
  await page.evaluate(([a,b])=>window.renderSteeringTrial(a,b),[settled,reload]);
  await page.getByText('省点token',{exact:true}).waitFor();
  assert.equal(await page.getByText('省点token',{exact:true}).count(),1);
  assert.equal(await page.locator('.assistant-chat-replies > .message-row.user').count(),1);
  assert.equal(await page.locator('.assistant-chat-bubble').filter({hasText:'省点token'}).count(),0);
  if(settled) {
   await page.getByText('评审已停。',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>!!(document.querySelector('.message-row.user').compareDocumentPosition(document.querySelector('.assistant-chat-bubble'))&Node.DOCUMENT_POSITION_FOLLOWING)),true);
  }
  const aligned=await page.locator('.assistant-chat-replies > .message-row.user').evaluate(row=>{const r=row.getBoundingClientRect(),p=row.parentElement.getBoundingClientRect(),c=row.querySelector('.message-col').getBoundingClientRect();return Math.abs(r.width-p.width)<1&&Math.abs(c.right-r.right)<1});
  assert.equal(aligned,true);
 }
 await page.screenshot({path:dir+'/steering-visible.png',fullPage:true});
 assert.deepEqual(errors,[]);console.log(JSON.stringify({stableChipNode:true,stableChipY:after.y,uniqueCurrentTask:true,otherHistoryPreserved:true,emptyRecentSectionHidden:true,pageErrors:errors,screenshot:dir+'/verified.png'},null,2));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
