/** Explicitly enabled, bounded timing trace. No message, draft or image bytes. */
export const mobileDiagnosticsScript = String.raw`
(() => {
 if (new URLSearchParams(location.search).get('mobile-diagnostics') !== '1') return;
 const records = [], limit = 4096;
 const numeric = new Set(['at','durationMs','startedAt','previousStartedAt','endedAt','count','selection','elapsedMs']);
 const identity = new Set(['sessionId','previousSessionId','turnId','previousTurnId','view','previousView','phase','outcome']);
 const record = (event, data = {}) => {
  const row = {event, at: Date.now()};
  for (const [key, value] of Object.entries(data)) {
   if (numeric.has(key) && Number.isFinite(value)) row[key] = value;
   else if (identity.has(key) && (typeof value === 'string' || value === null)) row[key] = typeof value === 'string' ? value.slice(0,128) : null;
  }
  records.push(row); if (records.length > limit) records.shift();
  console.info('[mobile-diagnostics]' + JSON.stringify(row));
 };
 globalThis.__asterdeskMobileDiagnostics = {record, snapshot: () => records.map(row => ({...row}))};
 document.addEventListener('load', event => {if(event.target instanceof HTMLImageElement) record('image-loaded')}, true);
 document.addEventListener('error', event => {if(event.target instanceof HTMLImageElement) record('image-error')}, true);
 document.addEventListener('keydown', event => {if(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) record('input-dispatch',{durationMs: Math.max(0,performance.now()-event.timeStamp)})}, true);
 document.addEventListener('input', () => {const begin=performance.now();requestAnimationFrame(()=>record('input-frame',{durationMs:performance.now()-begin}))}, true);
 if (typeof PerformanceObserver !== 'undefined') {
  try {new PerformanceObserver(list => {for(const entry of list.getEntries()) record('longtask',{durationMs:entry.duration})}).observe({type:'longtask',buffered:true})} catch {}
 }
 let previous=performance.now();setInterval(()=>{const now=performance.now(),durationMs=Math.max(0,now-previous-250);previous=now;if(durationMs>50)record('event-loop-delay',{durationMs})},250);
 record('enabled');
})();`;
