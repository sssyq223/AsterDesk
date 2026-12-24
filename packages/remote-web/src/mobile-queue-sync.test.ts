import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
 const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
 if (first < 0 || last < 0) throw Error(start);
 return source.slice(first, last);
}
function harness() {
 return new Function(`
 const storage=new Map(),localStorage={getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
 const prompt={value:'改完提交推送一版',style:{},scrollHeight:30},button={dataset:{},setAttribute:()=>{}},$=selector=>selector==='#prompt'?prompt:button;
 const DRAFT_KEY_PREFIX='draft:',NEW_CONVERSATION_DRAFT='new',WebSocket={OPEN:1};
 let ws={readyState:1},currentSession='s',sessionSelection=1,creatingConversation=false,activeTurnId='active',turnState={active:true},pendingAttachments=[],queuedTurns=[],timerHandle=null,transcript=new Map(),hasMoreHistory=false;
 ${section('function recordCompaction(', 'function startCompaction(')}
 const envelopeTime=envelope=>Date.parse(envelope?.occurredAt)||Date.now();
 const serverNow=()=>Date.now();
 const selectedSessionSync={revision:0},text=v=>String(v??'');
 ${section('function messageText(', 'function formatElapsed(')}
 ${section('function applyMessageEvent(', 'function applyProviderReconnect(')}
 ${section('const draftVersions=', 'function syncComposerInset(')}
 ${section('const submittedPrompts=', 'function queuedTurnCopy(')}
 ${section('function renderSubmitControl(', 'const PERMISSION_LABELS=')}
 let historyCursor=null,historyTurns=new Map();
 ${section('function handleSessionEvent(', 'function rpc(')}
 ${section('function applySelectedSnapshot(', 'async function reconcileSelectedSession(')}
 let remoteContextUsage=null,oldestItemId=null,pendingInteractions=[];
 const applyRemoteContextUsage=()=>{},enqueueInteraction=()=>{},renderComposerControls=()=>renderSubmitControl();
 const renderQueue=()=>renderSubmitControl(),renderTranscript=()=>renderSubmitControl(),renderPendingAttachments=()=>renderSubmitControl();
 const isFirstConversationRequest=()=>false,mobileUuid=()=>String(++sequence);
 ${section('function applyHistoryTurns(', 'async function completeHistoryTurn(')}
 const placements=[];const beginSubmittedReading=(...args)=>placements.push(args),resetSubmittedReading=()=>{},startTimer=()=>{turnState.active=true},scrollToLatest=()=>{},finishTimer=()=>{turnState.active=false},showToast=()=>{};
 let sequence=0,resolve,reject;
 const call=()=>new Promise((done,fail)=>{resolve=done;reject=fail});
 ${section("$('#send').onclick=", "$('#attach').onclick=")}
 saveCurrentDraft();renderSubmitControl();
 return {
  send:()=>button.onclick(),resolve:value=>resolve(value),fail:()=>reject(Error('连接已断开')),
  disconnect:()=>{reject(Error('连接已断开'));saveCurrentDraft();sessionSelection++},
  reconnect:snapshot=>{saveCurrentDraft();applySelectedSnapshot({session:{id:'s',status:'running'},snapshot});applyDraft(loadDraft('s'))},
  fallback:()=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.queued',turnId:'late'}),
  event:turns=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'session.changed',payload:{queuedTurns:turns}}),
  foreign:()=>handleSessionEvent({scope:'session',sessionId:'other',kind:'session.changed',payload:{queuedTurns:[]}}),
  queued:turn=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.queued',payload:{turn}}),
  idle:()=>{turnState.active=false;activeTurnId=null},
  started:turnId=>handleSessionEvent({scope:'session',sessionId:currentSession,kind:'turn.started',turnId}),
  message:message=>applyMessageEvent({type:'message_end',message},'complete',{turnId:message.turnId}),
  edit:value=>{prompt.value=value;saveCurrentDraft();renderSubmitControl()},
  attach:id=>pendingAttachments.push({id,name:id}),
  switchSession:()=>{saveCurrentDraft();currentSession='other';sessionSelection++;transcript=new Map();applyDraft('other draft');saveCurrentDraft()},
  state:()=>({draft:prompt.value,saved:loadDraft('s'),other:loadDraft('other'),queue:queuedTurns,action:button.dataset.action,active:turnState.active,placements,messages:[...transcript.values()],attachments:pendingAttachments})
 };
 `)();
}
const queued = { id: 'q', status: 'queued', idempotencyKey: 'mobile-1', queuedInput: { text: '改完提交推送一版' } };
describe('mobile live queue and send recovery', () => {
 it('anchors an ordinary follow-up when sent and a queued request only when it starts', async () => {
  const direct=harness();direct.idle();const pending=direct.send();
  expect(direct.state().placements).toEqual([['1']]);direct.resolve({turn:{id:'direct',status:'running'}});await pending;
  const queue=harness(),waiting=queue.send();expect(queue.state().placements).toEqual([]);
  queue.resolve({turn:queued});await waiting;expect(queue.state().placements).toEqual([]);
  queue.message({id:'1',role:'user',turnId:'q',content:'改完提交推送一版'});
  expect(queue.state().messages[0].status).toBe('queued');expect(queue.state().placements).toEqual([]);
  queue.started('q');expect(queue.state().placements).toEqual([['1',false]]);
  queue.started('q');expect(queue.state().placements).toHaveLength(1);
 });
 it('applies desktop additions, edits, reorder and removal without changing the draft or running control', () => {
  const api=harness();api.edit('');api.event([queued]);
  expect(api.state()).toMatchObject({queue:[queued],draft:'',action:'stop',active:true});
  const second={...queued,id:'q2',queuedInput:{text:'second'}};
  api.event([second,{...queued,queuedInput:{text:'edited'}}]);expect(api.state().queue.map((turn: {id:string})=>turn.id)).toEqual(['q2','q']);
  expect(api.state().queue[1].queuedInput.text).toBe('edited');api.foreign();expect(api.state().queue).toHaveLength(2);
  api.event([]);expect(api.state()).toMatchObject({queue:[],draft:'',action:'stop',active:true});
 });
 it('does not restore an accepted queue prompt when the response is lost', async () => {
  const api=harness(),pending=api.send();api.queued(queued);api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'',saved:'',queue:[queued],action:'stop'});
 });
 it('clears only the failed submission restored before a recovered queue confirms acceptance', async () => {
  const api=harness(),pending=api.send();api.fail();await pending;
  expect(api.state().draft).toBe('改完提交推送一版');api.event([queued]);
  expect(api.state()).toMatchObject({draft:'',saved:'',queue:[queued],action:'stop'});
  expect(api.state().messages[0]).toMatchObject({status:'queued',turnId:'q'});
 });
 it('preserves a newer draft even if edited back to the original text', async () => {
  const api=harness(),pending=api.send();api.fail();await pending;api.edit('new text');api.edit('改完提交推送一版');api.event([queued]);
  expect(api.state().draft).toBe('改完提交推送一版');expect(api.state().saved).toBe('改完提交推送一版');
 });
 it('preserves new text and attachments when an earlier send succeeds', async () => {
  const api=harness();api.attach('old');const pending=api.send();api.edit('new text');api.attach('new');api.resolve({turn:queued});await pending;
  expect(api.state()).toMatchObject({draft:'new text',saved:'new text',attachments:[{id:'new'}]});
 });
 it('does not overwrite a new draft on send failure', async () => {
  const api=harness(),pending=api.send();api.edit('new text');api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'new text',saved:'new text'});
 });
 it.each(['success','failure'])('isolates a late %s from another selected session', async outcome => {
  const api=harness(),pending=api.send();api.switchSession();
  if(outcome==='success')api.resolve({turn:queued});else api.fail();await pending;
  expect(api.state()).toMatchObject({draft:'other draft',other:'other draft',queue:[],messages:[]});
  expect(api.state().saved).toBe(outcome==='failure'?'改完提交推送一版':'');
 });
 it('retains a rejected send through the actual reconnect draft-save and snapshot order', async () => {
  const api=harness(),pending=api.send();api.disconnect();await pending;api.reconnect({items:[],queuedTurns:[]});
  expect(api.state()).toMatchObject({draft:'改完提交推送一版',saved:'改完提交推送一版'});
 });
 it.each(['queued','running','completed'])('confirms a lost response from a %s recovery snapshot', async status => {
  const api=harness();api.attach('old');const pending=api.send();api.disconnect();await pending;
  const snapshot=status==='queued'?{queuedTurns:[queued],items:[]}:status==='running'?{queuedTurns:[],activeTurn:{...queued,status:'running'},items:[]}:{queuedTurns:[],items:[{id:'1',itemType:'message',turnId:'q',content:{id:'1',role:'user',text:'改完提交推送一版'}}]};
  api.reconnect(snapshot);expect(api.state()).toMatchObject({draft:'',saved:'',attachments:[],action:'stop'});
 });
 it('ignores a delayed turn/get fallback after selecting another session', async () => {
  const api=harness();api.fallback();api.switchSession();api.resolve({turn:queued});await Promise.resolve();
  expect(api.state()).toMatchObject({queue:[],draft:'other draft'});
 });
 it('retains queue content when an ordered metadata event omits prompt text', () => {
  const api=harness();api.event([queued]);api.event([{id:'q',status:'queued',queuePosition:2}]);
  expect(api.state().queue[0]).toMatchObject({queuedInput:queued.queuedInput,queuePosition:2});
 });
});
