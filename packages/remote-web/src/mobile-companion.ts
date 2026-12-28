import { winterStyles } from "./mobile-winter.js";

export const companionStyles = String.raw`
:root[data-glass="aurora"]{--sky:radial-gradient(ellipse at 5% 8%,#bcefe8,transparent 62%),radial-gradient(ellipse at 100% 38%,#e0ceff,transparent 64%),linear-gradient(150deg,#e2f2ff,#ffe5df);--pane:#ffffffb8;--edge:#ffffffdb}
:root[data-glass] body,:root[data-glass] #main,:root[data-glass] #app #sessionDrawer{background:var(--sky)}
:root[data-glass] :is(.conversation,.composer,#chat,.drawer-view,#mobileSettings,#sessions,#sessions .thread-item){background:transparent}
:root[data-glass] :is(.conversation-head,.composer-shell,#tabbar,.mobile-settings-group,.settings-head){background:var(--pane);backdrop-filter:blur(14px);box-shadow:inset 0 0 0 1px var(--edge),0 6px 24px #07183812}
#settingsTheme{max-width:48%;color:var(--text);background:var(--surface-raised);border:1px solid var(--line);border-radius:10px;padding:8px}
#predictionBar{display:flex;align-items:center;gap:4px;padding:0 4px;background:var(--surface-raised);border-radius:16px;margin-bottom:6px;min-width:0}
#predictionBar button{background:transparent;color:var(--text);border:0;min-height:44px;min-width:44px}
#takePrediction{flex:1;text-align:left;white-space:normal;overflow-wrap:anywhere;max-height:6em;overflow:auto}
#takePrediction:before{content:"↹";margin-right:8px;color:var(--muted)}
${winterStyles}
`;

export const companionThemeScript = String.raw`
function resolveMobileTheme(choice,host){
  if(choice!=='desktop')return choice;
  if(['plugin:local.aurora-scenic:aurora','plugin:local.glass-themes:aurora'].includes(host))return 'aurora';
  if(['plugin:local.winter-glass:winter-night','plugin:local.glass-themes:winter-night'].includes(host))return 'winter';
  if(host==='dark'||host==='light')return host;
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches?'dark':'light'
}
function paintMobileTheme(){
  const theme=resolveMobileTheme(mobilePreferences.theme,appearanceSnapshot?.theme),root=document.documentElement;
  root.dataset.theme=theme==='winter'||theme==='dark'?'dark':'light';
  if(theme==='winter'||theme==='aurora')root.dataset.glass=theme;else delete root.dataset.glass;
  applyAppearanceTokens()
}
`;

export const companionPredictionScript = String.raw`
const predictionBar=$('#predictionBar'),takePrediction=$('#takePrediction'),predictionInput=$('#prompt');
let predictionTimer, predictionEpoch=0, predictionValid=null;
function clearPrediction(){
  predictionEpoch++;clearTimeout(predictionTimer);predictionValid=null;
  const wasVisible=!predictionBar.hidden;
  predictionBar.hidden=true;takePrediction.textContent='';
  if(wasVisible&&typeof syncComposerInset==='function')syncComposerInset()
}
function requestPrediction(turnId){
  clearPrediction();
  const epoch=predictionEpoch,sessionId=currentSession,selection=sessionSelection,socket=ws;
  const valid=()=>epoch===predictionEpoch&&socket===ws&&sessionId===currentSession&&selection===sessionSelection&&
    !turnState.active&&!predictionInput.value&&!pendingAttachments.length;
  if(!socket||!sessionId||!valid())return;
  const params=turnId?{sessionId,predictionTurnId:turnId}:{sessionId,includePrediction:true};
  const delays=turnId?[400,800,1500,2500,4000,6000,8000]:[0,800,1500,3000,5000];
  async function read(){
    if(!valid())return;
    let result;
    try{result=await call('session/get',params)}
    catch{if(valid())globalThis.__asterdeskMobileDiagnostics?.record('prediction-unavailable',{});return}
    if(!valid())return;
    if(result.prediction===null&&delays.length){predictionTimer=setTimeout(read,delays.shift());return}
    if(typeof result.prediction!=='string'||!result.prediction.trim()||result.prediction.length>2048)return;
    predictionValid=valid;takePrediction.textContent=result.prediction;predictionBar.hidden=false;
    if(typeof syncComposerInset==='function')syncComposerInset()
  }
  predictionTimer=setTimeout(read,delays.shift())
}
function acceptPrediction(){
  if(!predictionValid?.()){clearPrediction();return}
  predictionInput.value=takePrediction.textContent;clearPrediction();
  predictionInput.dispatchEvent(new Event('input',{bubbles:true}));predictionInput.focus()
}
takePrediction.onclick=acceptPrediction;
$('#dropPrediction').onclick=clearPrediction;
predictionInput.addEventListener('input',clearPrediction);
predictionInput.addEventListener('compositionstart',clearPrediction);
predictionInput.addEventListener('keydown',event=>{
  if(predictionBar.hidden||event.isComposing||event.altKey||event.metaKey||event.ctrlKey||event.shiftKey)return;
  if(event.key==='Escape'){clearPrediction();event.preventDefault()}
  if(event.key==='Tab'&&predictionValid?.()){event.preventDefault();acceptPrediction()}
});
`;
