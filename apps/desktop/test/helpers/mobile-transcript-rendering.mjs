import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Execute shipped client functions, failing explicitly if a boundary moves.
export function mobileSection(script, start, end) {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `mobile function boundaries: ${start} / ${end}`);
  return script.slice(first, last);
}

export async function assertMobileTranscriptRendering(script) {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const server = await createServer({
    root, configFile: false, appType: "custom",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    esbuild: { jsx: "automatic" },
    resolve: { alias: [
      { find: /^@asterdesk\/chat-ui\/transcript$/, replacement: `${root}/packages/chat-ui/src/transcript.tsx` },
      { find: /^@asterdesk\/chat-ui\/markdown$/, replacement: `${root}/packages/chat-ui/src/markdown.tsx` },
      { find: /^@asterdesk\/chat-ui$/, replacement: `${root}/packages/chat-ui/src/sidebar.tsx` },
    ] },
    ssr: { noExternal: [/^@asterdesk\//] },
    plugins: [{
      name: 'test-node-commonjs-decoder', enforce: 'pre',
      transform(_source, id) {
        if (!id.replaceAll('\\', '/').endsWith('/remote-web/browser/vendor/jsqr.cjs')) return;
        // Keep the actual decoder, but load its UMD/CommonJS wrapper with Node rather than SSR ESM.
        return `import { createRequire } from 'node:module'; export default createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(`${root}/packages/remote-web/browser/vendor/jsqr.cjs`)});`;
      },
    }, {
      name: "test-mobile-ssr-mount", enforce: "pre",
      transform(source, id) {
        if (id.replaceAll("\\", "/").endsWith("/remote-web/browser/sidebar.tsx")) {
          const mount = /export function renderSidebar\(element: HTMLElement, props: Props\) \{[\s\S]*?\n\}/;
          assert.match(source, mount);
          return source.replace(mount, "export function renderSidebar(element: HTMLElement, props: Props) { (element as any).rendered = <Sidebar {...props}/>; }");
        }
        if (!id.replaceAll("\\", "/").endsWith("/remote-web/browser/transcript.tsx")) return;
        // Only replace the DOM mount. All production React components and the
        // public renderTranscript/renderInteractions entry points run unchanged.
        const mount = /function mount\(element: HTMLElement, node: ReactNode\) \{[\s\S]*?\n\}/;
        assert.match(source, mount);
        return source.replace(mount, "function mount(element: HTMLElement, node: ReactNode) { (element as any).rendered = node; }");
      },
    }],
  });
  try {
    const renderer = await server.ssrLoadModule("/packages/remote-web/browser/transcript.tsx");
    const { groupHistoryTurns } = await server.ssrLoadModule('/packages/remote-web/browser/history.ts');
    {
      const { buildTranscriptEntries } = await server.ssrLoadModule('/apps/desktop/src/lib/assistant-turns.ts');
      const { projectTurnProcess, projectThinkingVisibility, turnProcessStepCount } = await server.ssrLoadModule('/apps/desktop/src/lib/turn-process.ts');
      const counterInput = new Function('text',mobileSection(script,'function messageText(','function formatElapsed(')+';return {normalizeMessage,storableMessage};')(value=>value==null?'':String(value));
      const metricApi = new Function(
        mobileSection(script, 'const countTurnProcessSteps=', 'const applyMessageUpdate=') +
        mobileSection(script, 'function turnProcessMetrics(', 'let transcriptScrollSignature=') +
        ';return (responses,active)=>turnProcessMetrics({responses},active).steps;'
      )();
      const msg = (id, role, text, extra = {}) => ({id, role, text, content:text, status:'complete', createdAt:'2026-01-01T00:00:00.000Z', ...extra});
      const req = msg('counter-user', 'user', 'request');
      const cases = [
        [msg('progress','assistant','progress'),msg('tool','tool','result')],
        [msg('p1','assistant','one'),msg('t1','tool','result'),msg('p2','assistant','two'),msg('t2','tool','result',{status:'streaming'})],
        [msg('progress','assistant','progress'),msg('tool','tool','result'),msg('answer','assistant','answer')],
        [msg('thought','assistant','',{thinking:'thinking',status:'streaming'})],
        [msg('thought','assistant','',{thinking:'thinking',status:'streaming'}),msg('answer','assistant','answer',{status:'streaming'})],
        [msg('thought','assistant','progress',{thinking:'thinking'}),msg('tool','tool','result')],
        [msg('thought1','assistant','',{thinking:'one'}),msg('thought2','assistant','',{thinking:'two'}),msg('tool','tool','result')],
        [msg('search','assistant','',{hostedSearch:{rounds:[{id:'search-1',status:'completed'},{id:'search-2',status:'completed'}]}}),msg('answer','assistant','answer')],
        [msg('tool','tool','result'),msg('steering','user','continue',{steering:true}),msg('p','assistant','progress'),msg('next','tool','result')],
        [msg('progress','assistant','progress'),msg('empty','assistant','',{status:'streaming'})],
        [msg('progress','assistant','progress'),msg('child','tool','nested',{parentToolCallId:'parent'})],
        [msg('progress','assistant','progress'),msg('error','assistant','',{error:{message:'failed'},status:'error'})],
      ];
      for (const active of [false,true]) for (const responses of cases) {
        const {entries} = buildTranscriptEntries([req,...responses]);
        const entry = entries.find(e=>e.kind==='assistant-turn');
        assert.ok(entry, 'desktop turn must exist');
        const {process,responses:answers} = projectTurnProcess(entry);
        const expected = turnProcessStepCount(projectThinkingVisibility(process,false).filter(p=>p.kind!=='message'||p.message.role!=='user'),'compact',active,answers.some(p=>p.message.content.trim()),false);
        assert.equal(metricApi(responses.map(message=>counterInput.normalizeMessage(message)).filter(counterInput.storableMessage),active),expected,JSON.stringify({active,responses}));
      }
      assert.equal(metricApi(cases[1],true),4,'two process replies and two tools remain four live steps');
      assert.equal(metricApi(cases[7],false),2,'provider search rounds count separately');
      const screenshot = [msg('p1','assistant','one'),...Array.from({length:6},(_,i)=>msg('t'+i,'tool','result')),msg('p2','assistant','two'),...Array.from({length:8},(_,i)=>msg('u'+i,'tool','result')),msg('p3','assistant','three'),msg('last','tool','',{status:'streaming'})];
      assert.equal(metricApi(screenshot,true),18,'live trailing tool retains all three process replies');
    }

    const { sessionActivityPreview } = await server.ssrLoadModule("/packages/remote-web/browser/session-preview.ts");
    assert.equal(sessionActivityPreview({ kind: "assistant", text: "正在检查手机列表" }), "正在检查手机列表");
    assert.equal(sessionActivityPreview(undefined), "");
    assert.equal(sessionActivityPreview({kind:"provider",phase:"waiting-model",since:1000}), "等待模型响应");
    assert.equal(sessionActivityPreview({kind:"provider",phase:"retrying",since:1000,attempt:2}), "正在重连 · 第 2 次");
    const preview = sessionActivityPreview({ kind: "tools", tools: [
      { id: "p", toolName: "Process", toolArgs: { action: "logs" }, status: "running" },
      { id: "r", toolName: "Read", toolArgs: { path: "src/mobile.ts" }, status: "completed" },
    ] });
    assert.match(preview, /正在读取进程日志/);
    assert.ok(preview.includes("已读取文件") && preview.includes("src/mobile.ts"));
    const timers = [], rows = [{ id: "other", status: "running" }, { id: "current", status: "running" }];
    let paints = 0, pulls = 0;
    const activityApi = new Function("sessions", "setTimeout", "decorateSessionRows", "refresh",
      mobileSection(script, "let catalogRefreshSequence=", "async function refresh()") +
      mobileSection(script, "function handleSessionEvent(", "function rpc(") +
      "return {apply:handleSessionEvent,updates:activityUpdates};"
    )(rows, callback => { timers.push(callback); return timers.length; }, () => paints++, () => pulls++);
    activityApi.apply({ scope: "host", kind: "session.activity", sessionId: "other", payload: { activity: { kind: "assistant", text: "读取完成" } } });
    activityApi.apply({ scope: "host", kind: "session.activity", sessionId: "other", payload: { activity: { kind: "assistant", text: "开始验证" } } });
    assert.equal(rows[0].activity.text, "开始验证");
    assert.equal(rows[1].activity, undefined);
    assert.equal(timers.length, 1, "streaming updates coalesce without refreshing the catalogue");
    timers.shift()(); assert.equal(paints, 1); assert.equal(pulls, 0);
    activityApi.apply({ scope: "host", kind: "session.activity", sessionId: "other", payload: { activity: null } });
    assert.equal(rows[0].activity, undefined);

    const { getToolAction } = await server.ssrLoadModule("/packages/chat-ui/src/tool-display.ts");
    const { MobileQueuedPrompts } = await server.ssrLoadModule("/packages/remote-web/browser/queued-prompts.tsx");
    const queueHtml = renderToStaticMarkup(createElement(MobileQueuedPrompts, {
      items: Array.from({ length: 7 }, (_, i) => ({ id: String(i), summary: `消息 ${i}`, title: `完整消息 ${i}` })), busy: false,
    }));
    assert.match(queueHtml, /class="composer-queued-prompts" role="list"/);
    assert.equal((queueHtml.match(/role="listitem"/g) ?? []).length, 7, "overflow rows stay reachable");
    assert.equal((queueHtml.match(/lucide-trash-2/g) ?? []).length, 7);
    assert.equal((queueHtml.match(/lucide-pencil/g) ?? []).length, 7);
    const element = { classList: { toggle() {} } };
    let lastProps;
    const actions = [];
    let transcriptRenders = 0;
    const adapter = new Function("AsterDeskSidebar", "chat", "actions", `
      const text=value=>value==null?'':String(value);
      ${mobileSection(script, "// These shared presentation", "const PINNED_SESSIONS_KEY=")}
      let currentSession='test-session',currentSessionMeta=null,transcript=new Map(),turnState={},models=[],mobilePreferences={},hasMoreHistory=false,loadingHistory=false;
      let submittedReading=null,transcriptScrollSignature='';
      const historyTurns=new Map(),historyPaging={error:false};
      const requestProviderRetry=()=>actions.push(['retry']);
      const headerNode={hidden:true,dataset:{}},headerText={textContent:''};
      const sessions=[], $=selector=>selector==='#headerState'?headerNode:selector==='#headerStateText'?headerText:selector==='#prompt'?null:chat, viewportNearBottom=()=>true, resetSubmittedReading=()=>{}, renderContext=()=>{}, scrollIfPinned=()=>{};
      const loadOlderHistory=()=>actions.push(['history']),openSideAskForMessage=id=>actions.push(['sideask',id]);
      const refresh=async()=>{},selectSession=async session=>actions.push(['source',session.id]),showToast=message=>actions.push(['toast',message]);
      const readMobileMessageChunk=async()=>{throw new Error('Unexpected message detail read in rendering test')};
      ${mobileSection(script, "function messageText(", "function formatElapsed(")}
      ${mobileSection(script, "const mobileTimestampFormats=", "const CLIENT_VERSION=")}
      ${mobileSection(script, "function formatMessageTimestamp(", "let transcriptScrollSignature=")}
      ${mobileSection(script, "function positionCompactionMessages(", "function startCompaction(")}
      ${mobileSection(script, "function transcriptContentSignature(", "function formatTokens(")}
      ${mobileSection(script, 'function syncComposerPlaceholder(', 'function syncSettingsMeta(')}
      ${mobileSection(script, 'let serverClockOffset=', 'function startTimer(')}
      return {render(messages,options={}) {
        transcript=new Map(messages.map(message=>[message.id,message]));
        turnState={active:false,startedAt:0,endedAt:0,status:'已完成',...options.turnState};
        models=options.models||[];mobilePreferences={expandTools:false,...options.preferences};
        hasMoreHistory=!!options.hasMoreHistory;loadingHistory=!!options.loadingHistory;
        providerRetryRequest=options.retryPending?{sessionId:currentSession,selection:sessionSelection}:null;
        renderTranscript();
      },formatMessageTimestamp,messageModelLabel,tick:updateElapsed,header:()=>headerText.textContent};
    `)({
      ...renderer,
      getToolAction,
      groupHistoryTurns,
      renderTranscript(target, props) { transcriptRenders++; lastProps = props; renderer.renderTranscript(target, props); },
    }, element, actions);
    const render = (messages, options) => {
      adapter.render(messages, options);
      return renderToStaticMarkup(element.rendered);
    };
    const realNow = Date.now;
    try {
      Date.now = () => 10000;
      render([], {turnState:{active:true,startedAt:1000,status:'正在工作'}});
      const clockRenderCount=transcriptRenders;
      for (const [now,header,label] of [[1000,'00:00','用时0秒'],[1001,'00:01','用时1秒'],[5300,'00:05','用时5秒'],[60000,'00:59','用时59秒'],[60001,'01:00','用时1分0秒'],[61001,'01:01','用时1分1秒'],[121001,'02:01','用时2分1秒']]) {
        Date.now=()=>now;adapter.tick();
        assert.equal(adapter.header(),'正在工作 · '+header,'header uses the same tick and rounding as the live turn');
        assert.ok(renderToStaticMarkup(element.rendered).includes(label),'live turn follows ticks without new transcript events');
      }
      assert.equal(transcriptRenders,clockRenderCount,'clock ticks never render the full transcript again');
      Date.now=()=>200001;
      assert.match(render([], {turnState:{active:true,startedAt:200000,status:'正在工作'}}),/用时1秒/);
      assert.equal(adapter.header(),'正在工作 · 00:01','switching turns replaces the previous start time');
      const clockMessages=[{id:'clock-prompt',role:'user',text:'clock',createdAt:new Date(1000).toISOString()},{id:'clock-answer',role:'assistant',text:'done',createdAt:new Date(5300).toISOString()}];
      const stopped=render(clockMessages,{turnState:{active:false,startedAt:1000,endedAt:5300,status:'已完成'}});
      assert.match(stopped,/用时5秒/);
      assert.equal(adapter.header(),'','a settled turn removes its running header clock');
      Date.now=()=>300000;adapter.tick();
      assert.match(renderToStaticMarkup(element.rendered),/用时5秒/,'settled duration remains fixed after later ticks');
      Date.now=()=>10000;
      const waiting = render([], {turnState:{active:true,startedAt:1000,providerWaiting:{since:2000}}});
      // A later assistant reply must not revive a terminal command whose
      // message still carries a stale streaming flag.
      for (const toolStatus of ['success','error','denied']) {
        const html=render([
          {id:'request',role:'user',text:'检查构建',createdAt:new Date(1000).toISOString()},
          {id:'finished-command',role:'tool',text:'done',createdAt:new Date(2000).toISOString(),toolName:'Bash',toolArgs:{command:'cargo check'},toolStatus,status:'streaming'},
          {id:'later-reply',role:'assistant',text:'构建发现问题，现已修正，继续检查',createdAt:new Date(3000).toISOString()},
        ],{turnState:{active:true,startedAt:1000},preferences:{expandTools:false}});
        assert.match(html,/已运行命令/);
        assert.doesNotMatch(html,/正在运行命令/);
      }
      assert.match(waiting, /data-phase="waiting-model"/);
      assert.match(waiting, /等待模型响应/);
      assert.match(waiting, /class="working-elapsed">8s</);
      assert.doesNotMatch(waiting, /正在重连/);
      const reconnect = render([], {turnState:{active:true,startedAt:1000,providerReconnect:{since:2000,attempt:2}}});
      assert.match(reconnect, /正在重连 · 第 2\/20 次/);
      assert.doesNotMatch(reconnect, /等待模型响应/);
      const settled = render([], {turnState:{active:false,providerWaiting:{since:2000}}});
      assert.doesNotMatch(settled, /等待模型响应|run-activity-indicator/);
    } finally { Date.now = realNow; }
    // Execute the shipped LAN/Relay event adapter and render its real React output.
    for (const mode of ['lan', 'relay']) {
      const runtime = new Function(
        mobileSection(script, "// These shared presentation", "const PINNED_SESSIONS_KEY=") +
        "const text=value=>value==null?'':String(value);let currentSession='s',currentSessionMeta=null,requestPrediction=()=>{},activeTurnId='t',timerHandle=null,turnState={active:true,startedAt:1000,endedAt:0,status:'正在工作'},transcript=new Map(),hasMoreHistory=false;const clearInterval=()=>{},renderTranscript=()=>{},renderComposerControls=()=>{},removeQueuedTurn=()=>{},applyRemoteContextUsage=()=>{},renderContext=()=>{};" +
        mobileSection(script, 'function messageText(', 'function formatElapsed(') +
        mobileSection(script, 'function envelopeTime(', 'function startTimer(') +
        mobileSection(script, 'function finishTimer(', 'function rpc(') +
        ";return {notify(kind,event,at=2000){handleSessionEvent({scope:'session',sessionId:'s',turnId:'t',kind,occurredAt:new Date(at).toISOString(),payload:{event}})},messages:()=>[...transcript.values()],state:()=>turnState};"
      )();
      const markup = () => render(runtime.messages(), {turnState:runtime.state(),preferences:{expandTools:true}});
      runtime.notify('item.started',{type:'tool_start',toolCallId:'write',toolName:'Write',args:{path:'src/file.ts'}});
      runtime.notify('item.completed',{type:'tool_end',toolCallId:'write',result:'done'});
      runtime.notify('item.started',{type:'tool_start',toolCallId:'process',toolName:'Process',args:{action:'start',command:'pnpm build'}});
      runtime.notify('item.completed',{type:'tool_end',toolCallId:'process',result:'started'});
      runtime.notify('item.started',{type:'tool_start',toolCallId:'bash',toolName:'Bash',args:{command:'pnpm test'}});
      let live = markup();
      assert.match(live,/tool-activity-group[^"\n]*is-tool-running/, mode+' live shared style');
      assert.match(live,/tool-row status-running is-tool-running/, mode+' live row');
      assert.match(live,/tool-row-state is-running" role="status">运行中/);
      const heading = live.match(/<div class="tool-activity-group[^"]*"><button[^>]*class="tool-activity-header"[^>]*>([\s\S]*?)<\/button>/)?.[1];
      assert.ok(heading?.includes('正在运行命令') && heading.includes('pnpm test'),mode+' current operation and detail stay visible');
      assert.ok(!heading.includes('已写入文件') && !heading.includes('已启动后台进程'),mode+' old labels cannot hide the live command');
      runtime.notify('tool.progress',{type:'tool_update',toolCallId:'bash',partialResult:'still running'},5000);
      assert.match(markup(),/tool-row-state is-running" role="status">运行中/);
      runtime.notify('item.completed',{type:'tool_end',toolCallId:'bash',result:'passed'},6000);
      const completed = markup();
      assert.doesNotMatch(completed,/is-tool-running|tool-row-state is-running/);
      const completedHeading = completed.match(/<div class="tool-activity-group[^"]*"><button[^>]*class="tool-activity-header"[^>]*>([\s\S]*?)<\/button>/)?.[1];
      assert.match(completedHeading,/已写入文件、已启动后台进程、已运行命令/);
      assert.doesNotMatch(completedHeading,/正在/);
      const thoughtIdentity={id:'runtime-thought',role:'assistant',content:'',createdAt:new Date().toISOString()};
      runtime.notify('item.delta',{type:'message_update',stream:'delta',message:thoughtIdentity,deltaThinking:'OLD_PREVIEW\n**CURRENT_PREVIEW**'});
      assert.match(markup(),/<strong>CURRENT_PREVIEW<\/strong>/,mode+' first thinking delta is live');
      assert.doesNotMatch(markup(),/OLD_PREVIEW|已思考|tool-row thinking/);
      assert.equal((markup().match(/class="tool-activity-group/g)||[]).length,1,mode+' thinking shares the tool group');
      runtime.notify('item.delta',{type:'message_update',stream:'delta',message:thoughtIdentity,deltaText:'ANSWER_STARTED'});
      assert.doesNotMatch(markup(),/CURRENT_PREVIEW|已思考|tool-row thinking/,mode+' same-message answer hides thinking before message_end');
      runtime.notify('item.started',{type:'message_start',message:{id:'next-thought',role:'assistant',content:'',thinking:'LATER_THOUGHT',createdAt:new Date().toISOString()}});
      assert.match(markup(),/LATER_THOUGHT/);
      runtime.notify('item.started',{type:'tool_start',toolCallId:'next-read',toolName:'Read',args:{path:'next.ts'}});
      assert.doesNotMatch(markup(),/LATER_THOUGHT|CURRENT_PREVIEW|已思考/);
      assert.match(markup(),/正在阅读文件/);
      const activityHeaders = [...markup().matchAll(/<div class="tool-activity-group[^"]*"><button[^>]*class="tool-activity-header"[^>]*>([\s\S]*?)<\/button>/g)].map(match=>match[1]);
      assert.equal(activityHeaders.length,2,mode+' assistant text separates old tools from the current operation');
      assert.doesNotMatch(activityHeaders[0],/正在|class="tool-activity-label running"/);
      assert.match(activityHeaders[0],/已运行命令/);
      assert.match(activityHeaders[1],/正在阅读文件/);
      runtime.notify('item.completed',{type:'tool_end',toolCallId:'next-read',result:'done'},6000);
      const realNow = Date.now;
      try {
        Date.now=()=>11000;
        assert.match(markup(),/用时10秒/,'completed tool does not freeze an active turn at six seconds');
        Date.now=()=>12000;
        assert.match(markup(),/用时11秒/);
        runtime.notify('item.completed',{type:'message_end',message:{id:'final-live',role:'assistant',content:'done',createdAt:new Date(12000).toISOString()}},12000);
        runtime.notify('turn.completed',undefined,13000);
        assert.doesNotMatch(markup(),/is-tool-running|tool-row-state is-running/);
        assert.match(markup(),/已写入文件、已启动后台进程、已运行命令/);
        Date.now=()=>20000;
        assert.match(markup(),/用时11秒/,'settled turns preserve the final visible output boundary');
        assert.doesNotMatch(markup(),/用时19秒/);
      } finally { Date.now=realNow; }
    }
    const start = "2026-09-30T10:30:00";
    const at = seconds => new Date(new Date(start).getTime() + seconds * 1000).toISOString();
    const row = (id, role, text, extra = {}) => ({ id, role, text, status: "complete", createdAt: at(0), ...extra });
    const request = row("request", "user", "QUESTION", { modelId: "USER_MODEL_MUST_NOT_SHOW" });
    const progress = row("progress", "assistant", "PROGRESS", { modelId: "gpt-5.6-sol", providerId: "provider-a", responseDurationMs: 1000, createdAt: at(1) });
    const tool = (id, seconds, extra = {}) => row(id, "tool", "", { toolName: "Bash", toolStatus: "success", createdAt: at(seconds), ...extra });
    const final = row("final", "assistant", "FINAL_ANSWER", { createdAt: at(7), responseDurationMs: 1000 });
    const messages = [request, progress, tool("bash-1", 3), tool("bash-2", 4), final];
    const ordered = (html, tokens) => {
      let previous = -1;
      for (const token of tokens) {
        const index = html.indexOf(token);
        assert.ok(index > previous, `${token} must exist after the previous transcript item`);
        previous = index;
      }
    };
    const completed = render(messages);
    ordered(completed, ['data-message-id="request"', 'class="turn-process', "用时8秒", 'data-message-id="final"', "FINAL_ANSWER"]);
    assert.match(completed, /3 个步骤/, "the final answer is excluded, each tool and intermediate response is counted");
    assert.doesNotMatch(completed, /PROGRESS|data-message-id="bash-1"/, "completed process details start collapsed");
    assert.match(completed, /message-meta-model">GPT-5\.6 Sol</, "the conclusion inherits the recorded assistant model");
    assert.doesNotMatch(completed, /USER_MODEL_MUST_NOT_SHOW/);
    const timestamp = adapter.formatMessageTimestamp(final.createdAt);
    assert.ok(completed.includes(`dateTime="${timestamp.dateTime}"`) || completed.includes(`datetime="${timestamp.dateTime}"`));
    assert.ok(completed.includes(timestamp.short), "recorded message time is rendered");
    assert.equal(adapter.formatMessageTimestamp(start, new Date("2026-09-30T12:00:00").getTime()).short, "今天 10:30");
    assert.equal(adapter.formatMessageTimestamp("invalid"), null);
    assert.match(completed, /class="message-meta-sideask"/, "completed answers expose Side Ask");
    lastProps.onSideAsk("final");
    lastProps.onHistory();
    assert.deepEqual(actions, [["sideask", "final"], ["history"]], "the client supplies working action callbacks");
    assert.equal(typeof lastProps.loadAttachmentImage, "function", "authenticated attachment loader reaches React");

    const expanded = render(messages, { preferences: { expandTools: true } });
    ordered(expanded, ["PROGRESS", 'id="tools-bash-1"', 'data-message-id="bash-1"', 'data-message-id="bash-2"', "FINAL_ANSWER"]);
    assert.match(expanded, /aria-expanded="true" aria-controls="tools-bash-1"/);
    assert.match(expanded, /已运行命令/);
    assert.doesNotMatch(expanded, /tool-activity-count/, "step totals belong to the turn, not each tool batch");
    const processStart = tool("process-start", 2, { toolName: "functions.Process", toolArgs: { action: "start", command: "Get-CimInstance Win32_Process" } });
    const processLogs = tool("process-logs", 3, { toolName: "Process", toolArgs: { action: "logs", processId: "PRIVATE_PROCESS_ID" } });
    const processHtml = render([request, processStart, processLogs, final], { preferences: { expandTools: true } });
    assert.match(processHtml, /class="tool-activity-icon"[^>]*><svg[^>]*lucide-wrench/, "a completed batch uses the wrench");
    assert.match(processHtml, /data-message-id="process-start"[^>]*>.*?class="tool-row-icon"><svg[^>]*lucide-square-play/, "a process start row uses the same play glyph as desktop");
    assert.match(processHtml, /已启动后台进程、已读取进程日志/, "a batch distinguishes different actions of the same tool");
    assert.match(processHtml, /aria-label="已启动后台进程"/);
    assert.match(processHtml, /aria-label="已读取进程日志"/);
    assert.match(processHtml, /class="tool-row-summary"[^>]*>Get-CimInstance Win32_Process</);
    assert.doesNotMatch(processHtml, /调用工具|PRIVATE_PROCESS_ID|<pre>/, "raw payloads remain behind the individual disclosure");
    const mixedProcess = render([request, processStart, { ...processLogs, toolStatus: "running" }], { turnState: { active: true }, preferences: { expandTools: true } });
    assert.match(mixedProcess, /class="tool-activity-icon"[^>]*><svg[^>]*lucide-wrench/, "the wrench remains visible while the batch is running");
    const mixedHeading = mixedProcess.match(/<div class="tool-activity-group[^"]*"><button[^>]*>([\s\S]*?)<\/button>/)?.[1];
    assert.match(mixedHeading, /正在读取进程日志/, "the current operation leads the live batch");
    assert.doesNotMatch(mixedHeading, /已启动后台进程/, "completed actions remain in details, not ahead of current work");
    assert.match(mixedProcess, /data-message-id="process-start"[^>]*[\s\S]*?aria-label="已启动后台进程"/, "completed detail retains its completed tense");
    assert.doesNotMatch(mixedProcess, /正在工作|turn-process-phase/, "active tools do not add a redundant runtime status line");
    const genericWorking = render([request, { ...processLogs, toolStatus: "running" }], { turnState: { active: true, status: "正在工作" } });
    assert.doesNotMatch(genericWorking, /正在工作|turn-process-phase/, "explicit generic status is hidden while tool activity remains visible");
    assert.match(genericWorking, /正在读取进程日志/);
    const otherTools = render([request,
      tool("file-read", 1, { toolName: "Read", toolArgs: { path: "src/example.ts" } }),
      tool("file-search", 2, { toolName: "Grep", toolArgs: { pattern: "example" } }),
      tool("bash-wait", 2, { toolName: "Bash", toolArgs: { action: "wait", taskId: "PRIVATE_TASK_ID" } }),
      tool("custom", 3, { toolName: "functions.CustomCheck", toolArgs: { secret: "PRIVATE_ARGUMENT" } }),
      final], { preferences: { expandTools: true } });
    assert.match(otherTools, /已读取文件、已搜索内容、已读取命令结果、已CustomCheck/);
    assert.match(otherTools, /data-message-id="file-read"[^>]*>.*?class="tool-row-icon"><svg[^>]*lucide-file-text/);
    assert.match(otherTools, /data-message-id="file-search"[^>]*>.*?class="tool-row-icon"><svg[^>]*lucide-search/);
    assert.match(otherTools, /class="tool-row-summary"[^>]*>src\/example\.ts</);
    assert.doesNotMatch(otherTools, /PRIVATE_TASK_ID|PRIVATE_ARGUMENT/);
    const separated = render([request, tool("batch-a", 1), tool("batch-b", 2), row("between", "assistant", "BETWEEN"), tool("batch-c", 3), final], { preferences: { expandTools: true } });
    ordered(separated, ['id="tools-batch-a"', 'data-message-id="batch-a"', 'data-message-id="batch-b"', "BETWEEN", 'id="tools-batch-c"', 'data-message-id="batch-c"']);
    assert.equal((separated.match(/class="tool-activity-group/g) || []).length, 2, "only consecutive tools share a disclosure");
    assert.match(separated, /4 个步骤/);

    const clockNow = Date.now;
    try {
      Date.now=()=>5000;
      const live = render([request, tool("running", 1, { toolStatus: "running" }), { ...final, status: "streaming" }], { turnState: { active: true, startedAt: 1000, visibleEndedAt: 3000 } });
      ordered(live, ['class="turn-process', "用时4秒", "正在运行命令", "FINAL_ANSWER"]);
      assert.doesNotMatch(live, /class="message-meta-sideask"/, "streaming replies cannot start Side Ask");
      const frozen = render(messages, { turnState: { startedAt: 1000, endedAt: 3000, visibleEndedAt: 3000 } });
      assert.match(frozen, /用时2秒/, "recorded visible completion wins over history duration");
      const compacting = render([{id:'compaction-live',role:'compaction',text:'正在压缩上下文…',status:'streaming',createdAt:new Date(1000).toISOString()}], { turnState: { active: true, startedAt: 1000, visibleEndedAt: 3000, status: "正在压缩上下文…", activity: "compaction" } });
      assert.match(compacting, /正在压缩上下文…/);
      assert.match(compacting, /用时4秒/, "active compaction also uses the live clock");
      assert.match(render(messages, { turnState: { startedAt: 1000, endedAt: 3000, status: "上下文压缩完成", activity: "compaction" } }), /用时2秒/);
    } finally { Date.now=clockNow; }
    for (const status of ["已停止", "发送失败"]) {
      const interrupted = render(messages, { turnState: { status } });
      ordered(interrupted, ['class="turn-process', "PROGRESS", "FINAL_ANSWER"]);
      assert.doesNotMatch(interrupted, /class="message-meta-sideask"/, "interrupted responses remain process details rather than completed conclusions");
    }

    const ownModel = render([request, progress, { ...final, modelId: "gpt-6-astra", providerId: "provider-b" }], { models: [
      { modelId: "gpt-6-astra", providerId: "provider-a", label: "WRONG_ACCOUNT" },
      { modelId: "gpt-6-astra", providerId: "provider-b", label: "gpt-6-astra" },
    ] });
    assert.match(ownModel, /message-meta-model">GPT-6 Astra</);
    assert.doesNotMatch(ownModel, /WRONG_ACCOUNT/);
    const thinking = row("thinking", "assistant", "", { thinking: "PRIVATE_THINKING" });
    const hiddenHistory = render([request, tool('before-hidden',1), thinking, tool('after-hidden',3), final], {preferences:{expandTools:true}});
    assert.doesNotMatch(hiddenHistory,/PRIVATE_THINKING|已思考|tool-row thinking/,'expanding tools never archives hidden thoughts');
    assert.equal((hiddenHistory.match(/class="tool-activity-group/g) || []).length,1,'hidden thoughts do not split adjacent tools');
    ordered(hiddenHistory,['data-message-id="before-hidden"','data-message-id="after-hidden"','FINAL_ANSWER']);
    const printedHistory = render([request, tool('before-printed',1), thinking, tool('after-printed',3), final], {preferences:{expandTools:true,showThinking:true}});
    assert.equal((printedHistory.match(/class="tool-activity-group/g) || []).length,1,'printed thought rows belong to the tool disclosure');
    ordered(printedHistory,['data-message-id="before-printed"','tool-row thinking','已思考','data-message-id="after-printed"','FINAL_ANSWER']);
    assert.doesNotMatch(render([request, thinking, final]), /data-message-id="thinking"|PRIVATE_THINKING|已思考/);
    const restoredThought = render([request, thinking, final], { preferences: { expandTools: true, showThinking: true } });
    ordered(restoredThought, ['tool-row thinking', '已思考', 'FINAL_ANSWER']);
    assert.doesNotMatch(restoredThought, /PRIVATE_THINKING/, 'full thought remains behind its disclosure');
    const liveThought = row('live-thought', 'assistant', '', { thinking: 'FIRST_LINE\n## **LATEST_LINE**', status: 'streaming' });
    const liveOptions = { turnState: { active: true, status: '正在工作' } };
    const liveThoughtHtml = render([request, tool('before-thought', 1), liveThought], liveOptions);
    assert.match(liveThoughtHtml, /tool-activity-label running[^>]*>[\s\S]*<strong>LATEST_LINE<\/strong>/);
    assert.doesNotMatch(liveThoughtHtml, /已思考|tool-row thinking/);
    assert.equal((liveThoughtHtml.match(/class="tool-activity-group/g) || []).length, 1);
    assert.doesNotMatch(liveThoughtHtml, /FIRST_LINE|正在工作/);
    const answerWithThinking = render([request, { ...final, thinking: 'RETAINED_THOUGHT' }], {preferences:{showThinking:true,expandTools:true}});
    ordered(answerWithThinking, ['已思考', 'FINAL_ANSWER']);
    assert.doesNotMatch(answerWithThinking, /正在思考/);
    assert.doesNotMatch(render([request, { ...thinking, thinking: '   ' }, final], { preferences: { expandTools: true } }), /tool-row thinking/);
    const settledOldThought = render([request, liveThought, { ...final, status: 'streaming' }], liveOptions);
    assert.doesNotMatch(settledOldThought, /正在思考|LATEST_LINE/);
    const { ThinkingRowView, ThinkingPreview, latestThinkingPreviewLine } = await server.ssrLoadModule('/packages/chat-ui/src/transcript.tsx');
    const expandedThought = renderToStaticMarkup(createElement(ThinkingRowView, {
      open: true, streaming: false, detailsId: 'thought-body', label: '已思考', toggleLabel: '收起思考内容', onToggle() {},
      preview: createElement(ThinkingPreview, { source: latestThinkingPreviewLine('LATEST_LINE') }),
    }, createElement('div', { className: 'thinking-prose' }, 'FULL_THOUGHT')));
    assert.match(expandedThought, /aria-expanded="true"/);
    assert.match(expandedThought, /id="thought-body"[\s\S]*FULL_THOUGHT/);
    assert.doesNotMatch(expandedThought, /LATEST_LINE/, 'expanded body replaces the short preview');
    const eventApi = new Function('text',
      'let transcript=new Map(),hasMoreHistory=false,turnState={active:true};' +
      mobileSection(script, 'const applyMessageUpdate=', 'const chatView=') +
      mobileSection(script, 'function messageText(', 'function formatElapsed(') +
      mobileSection(script, 'function applyMessageEvent(', 'function handleSessionEvent(') +
      'return {apply:applyMessageEvent,get:()=>transcript.get("delta-thought"),normalizeItem,visibleMessage};'
    )(value => value == null ? '' : String(value));
    eventApi.apply({ type: 'message_start', message: { id: 'delta-thought', role: 'assistant', content: '', thinking: '' } }, 'streaming');
    for (const deltaThinking of ['FIRST_LINE\n', '**LATEST_LINE**']) eventApi.apply({ type: 'message_update', stream: 'delta', message: { id: 'delta-thought', role: 'assistant' }, deltaThinking });
    assert.equal(eventApi.get().thinking, 'FIRST_LINE\n**LATEST_LINE**');
    assert.equal(Boolean(eventApi.visibleMessage(eventApi.get())), true);
    eventApi.apply({ type: 'message_update', stream: 'delta', message: { id: 'delta-thought', role: 'assistant' }, resetThinking: true, deltaThinking: 'REPLACED' });
    assert.equal(eventApi.get().thinking, 'REPLACED');
    const historyThought = eventApi.normalizeItem({ id: 'saved', itemType: 'message', status: 'complete', content: { role: 'assistant', content: '', thinking: 'HISTORY_THOUGHT' } });
    assert.equal(historyThought.thinking, 'HISTORY_THOUGHT');
    assert.equal(Boolean(eventApi.visibleMessage(historyThought)), true);
    const internal = row("internal", "assistant", "<environment_context>PRIVATE_CONTEXT</environment_context>");
    assert.doesNotMatch(render([request, internal, final]), /PRIVATE_CONTEXT/);
    const reconnectState={active:true,startedAt:Date.now(),status:'正在重连',providerReconnect:{attempt:2,maxAttempts:8,since:Date.now()}};
    const retryHtml=render([request],{turnState:reconnectState,onRetryNow:()=>{}});
    assert.match(retryHtml,/正在重连/);
    assert.match(retryHtml,/<button[^>]*>立即重试<\/button>/,"reconnecting exposes the immediate retry action");
    const pendingRetryHtml=render([request],{turnState:reconnectState,onRetryNow:()=>{},retryPending:true});
    assert.match(pendingRetryHtml,/<button[^>]*disabled=""[^>]*>正在重试…<\/button>/,"pending retries disable the action");

    const waitingState={active:true,startedAt:Date.parse(at(0)),status:'等待模型响应',providerWaiting:{since:Date.parse(at(2))}};
    assert.match(render([request],{turnState:waitingState}),/等待模型响应/,"a new request still shows its initial model wait");
    assert.doesNotMatch(render([request,tool('waiting-tool',3,{status:'streaming',toolStatus:'running'})],{turnState:waitingState}),/等待模型响应/,"running tools own the progress row");
    assert.doesNotMatch(render([request,tool('finished-tool',3)],{turnState:waitingState}),/等待模型响应/,"a completed tool activity group also replaces ordinary waiting, as on desktop");
    assert.doesNotMatch(render([request,row('streaming-reply','assistant','STREAMED_REPLY',{status:'streaming',createdAt:at(1)})],{turnState:waitingState}),/等待模型响应/,"a streamed reply owns progress even when its creation time predates waiting");
    assert.doesNotMatch(render([request,row('newer-reply','assistant','NEWER_REPLY',{createdAt:at(3)})],{turnState:waitingState}),/等待模型响应/,"newer visible output replaces a stale waiting snapshot");
    assert.match(render([request,progress],{turnState:waitingState}),/等待模型响应/,"a genuinely newer wait after an older reply remains visible");
    assert.match(render([request,tool('retry-tool',3)],{turnState:reconnectState}),/立即重试/,"tool activity does not suppress actual provider reconnect controls");
    const imageMessage = row("user-image", "user", "", { attachments: [
      { id: "image", name: "phone.png", mimeType: "image/png" },
      { id: "file", name: "notes.txt", mimeType: "text/plain" },
    ] });
    const renderedImage = render([imageMessage]);
    assert.match(renderedImage, /data-message-id="user-image"/);
    assert.doesNotMatch(render([row("queued-image", "user", "", { status: "queued", attachments: imageMessage.attachments })]), /data-message-id="queued-image"|remote-image-thumbnail/, 'queued images stay outside the transcript');
    assert.match(renderedImage, /class="message-attachment-image message-attachment-square remote-image-thumbnail"[^>]*aria-label="正在加载 phone\.png"[^>]*aria-busy="true"/);
    assert.match(renderedImage, /附件 · notes\.txt/);
    ordered(renderedImage, ['class="message-attachments message-user-images"', 'remote-image-thumbnail', 'class="message-bubble"', '附件 · notes.txt']);
    const imageOnly = render([row("image-only", "user", "", { attachments: [{ kind: "image", name: "only.png" }] })]);
    assert.match(imageOnly, /message-user-images/);
    assert.doesNotMatch(imageOnly, /class="message-bubble"/, "image-only messages have no empty text plate");
    const imageText = render([row("image-text", "user", "IMAGE_CAPTION", { attachments: [{ mimeType: "image/png", name: "caption.png" }] })]);
    ordered(imageText, ['message-user-images', 'remote-image-thumbnail', 'class="message-bubble"', 'IMAGE_CAPTION']);
    assert.doesNotMatch(renderedImage, /<img/, "pending image previews must not invent an unauthenticated URL");
    const markdown = render([request, { ...final, text: "**BOLD_TEXT**\n\n```js\nconst safe = 1;\n```\n\n| 方案 | 可行性 | 说明 |\n| --- | :---: | ---: |\n| A | yes | detail |\n\n<script>unsafe()</script>\n\n[bad](javascript:alert(1)) ![remote](https://example.invalid/image.png)" }]);
    assert.match(markdown, /<strong>BOLD_TEXT<\/strong>/);
    assert.match(markdown, /<pre>/);
    assert.match(markdown, /class="table-wrap"><table>/);
    assert.match(markdown, /<th>方案<\/th><th style="text-align:center">可行性<\/th><th style="text-align:right">说明<\/th>/);
    assert.doesNotMatch(markdown, /<script>|href="javascript:|<img/);
    const historyLoading = render([], { hasMoreHistory: true, loadingHistory: true });
    assert.match(historyLoading, /class="history-header"[^>]*role="status"[^>]*aria-label="正在加载更早历史"[^>]*><span class="history-spinner" aria-hidden="true"><\/span>/);
    assert.doesNotMatch(historyLoading, /加载更早步骤|正在加载历史…/, "history loading shows only the top spinner");
    assert.doesNotMatch(historyLoading, /<button[^>]*class="history-load"/, "automatic history loading has no repeated manual action");

    // The reader's disclosure toggles remain production state updates; SSR
    // covers both initial preferences without replacing any child component.
    const source = await readFile(new URL("../../../../packages/remote-web/browser/transcript.tsx", import.meta.url), "utf8");
    assert.match(source, /onToggle=\{\(\) => setOpen\(!open\)\}/);
    assert.match(source, /onClick=\{\(\) => props\.onSideAsk\(message\.id\)\}/);
    assert.match(source, /permissionMode:mode/);
    for (const allowedDecisions of [["allow-once"], ["allow-session"], ["deny"]]) {
      renderer.renderInteractions(element, { item: { key: "approval", type: "approval", request: { id: "approval", allowedDecisions } }, queued: 0, busy: false, connected: true, resolve: async () => true, onError: assert.fail });
      const html = renderToStaticMarkup(element.rendered);
      for (const [decision, label] of [["allow-once", "允许一次"], ["allow-session", "允许本次对话"], ["deny", "拒绝"]]) {
        assert.equal(html.includes(`>${label}</button>`), allowedDecisions.includes(decision), `approval action ${decision} follows allowed decisions`);
      }
    }
    renderer.renderInteractions(element, { item: { key: "plan", type: "approval", request: { id: "plan", kind: "plan", allowedPermissionModes: ["ask", "accept-edits", "auto"] } }, queued: 1, busy: false, connected: true, resolve: async () => true, onError: assert.fail });
    const plan = renderToStaticMarkup(element.rendered);
    assert.match(plan, /批准执行计划/);
    assert.match(plan, /type="radio"[^>]*checked=""[^>]*value="ask"/);
    assert.match(plan, /value="accept-edits"/);
    assert.match(plan, /value="auto"/);
    for (const multiSelect of [false, true]) {
      renderer.renderInteractions(element, { item: { key: "input", type: "input", request: { id: "input", questions: [{ id: "q", question: "继续吗", options: ["继续", "停止"], multiSelect }] } }, queued: 0, busy: false, connected: true, resolve: async () => true, onError: assert.fail });
      assert.match(renderToStaticMarkup(element.rendered), new RegExp(`role="${multiSelect ? "checkbox" : "radio"}"`));
    }
    const sidebar = await server.ssrLoadModule("/packages/remote-web/browser/sidebar.tsx");
    const sidebarActions = [], sidebarElement = {};
    let sidebarProps;
    const sidebarApi = new Function("AsterDeskSidebar", "element", "actions", `
      const sessions=[{id:'session-a',title:'PHONE_SESSION',status:'running'}],currentSession='session-a',$=()=>element;
      const selectSession=session=>actions.push(['select',session.id]),deleteSession=session=>actions.push(['delete',session.id]),decorateSessionRows=()=>{};
      ${mobileSection(script, "let sidebarSnapshot=null;", "function renderProjectSelect(")}
      sidebarSnapshot={version:1,pinned:['session-a'],projects:[],sessions:[]};
      return renderProjects;
    `)({ renderSidebar(target, props) { sidebarProps = props; sidebar.renderSidebar(target, props); } }, sidebarElement, sidebarActions);
    sidebarApi();
    const sidebarHtml = renderToStaticMarkup(sidebarElement.rendered);
    assert.match(sidebarHtml, /PHONE_SESSION/);
    assert.equal((sidebarHtml.match(/class="sidebar-section-chevron"[^>]*viewBox="0 0 24 24"[^>]*><path d="m6 9 6 6 6-6"/g) || []).length, 2, "project and session sections render centered expanded SVG chevrons");
    for (const section of ["projects", "sessions"]) {
      assert.match(sidebarHtml, new RegExp(`aria-expanded="true" aria-controls="mobile-sidebar-${section}-content"`), "expanded section controls identify their content");
      assert.match(sidebarHtml, new RegExp(`id="mobile-sidebar-${section}-content"`));
    }
    assert.match(sidebarHtml, /class="mobile-row-delete" aria-label="删除会话 PHONE_SESSION"/);
    assert.doesNotMatch(sidebarHtml, /swipe-pin|取消置顶/, "flat phone rows expose deletion without the retired pin action");
    assert.deepEqual(sidebarProps.snapshot, { version: 1, pinned: [], projects: [], sessions: ['session-a'] }, "the phone uses the shared flat session list");
    sidebarProps.onSelect('session-a');
    sidebarProps.onDelete('session-a');
    assert.deepEqual(sidebarActions, [['select', 'session-a'], ['delete', 'session-a']]);
    assertMobileSidebarSwipe(script);
    await assertMobileQueueActions(script);
  } finally {
    await server.close();
  }
}

// The queue remains an imperative DOM surface. Run its actual event handlers
// against a small DOM boundary and record the real RPC payloads.
async function assertMobileQueueActions(script) {
  class Element {
    children = []; dataset = {}; attributes = {}; className = ""; textContent = ""; value = "";
    hidden = false; disabled = false; closed = false;
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); return child; }
    replaceChildren(...children) { this.children = children; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener() {}
    showModal() {}
    focus() {}
    close() { this.closed = true; }
    remove() {}
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...((selector.startsWith(".") ? child.className.split(" ").includes(selector.slice(1)) : child.tag === selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
  }
  const stack = new Element(), body = new Element(), calls = [], notices = [];
  const document = { body, createElement: tag => Object.assign(new Element(), { tag }) };
  const queued = { id: "queued", status: "queued", queuedInput: { text: "QUESTION\nSECOND LINE", attachmentNames: ["phone.png"] } };
  const second = { id: "second", status: "queued", queuedInput: { text: "NEXT QUESTION", attachmentNames: [] } };
  const message = { id: "queued-row", role: "user", turnId: queued.id, text: queued.queuedInput.text, status: "queued" };
  const secondMessage = { id: "second-row", role: "user", turnId: second.id, text: second.queuedInput.text, status: "queued" };
  let queueProps, edited = queued;
  const api = new Function("document", "stack", "call", "notices", "initial", "messages", "AsterDeskSidebar", `
    ${mobileSection(script, "// These shared presentation", "const PINNED_SESSIONS_KEY=")}
    const currentSession='test-session',activeTurnId='active-turn',transcript=new Map(messages.map(message=>[message.id,message])),$=()=>stack;
    let queuedTurns=[initial],renderCount=0;
    const syncComposerInset=()=>{},renderTranscript=()=>renderCount++,showToast=value=>notices.push(value);
    const readingTargets=[],beginSubmittedReading=(id,steering)=>readingTargets.push({id,steering});
    const selectedSessionSync={revision:0};
    ${mobileSection(script, "const submittedPrompts=", "function interactionKey(")}
    ${mobileSection(script, "function handleSessionEvent(", "function rpc(")}
    return {renderQueue,moveQueueTurn,receive:handleSessionEvent,setQueue:turns=>{queuedTurns=turns;renderQueue()},messages:()=>[...transcript.values()],renderCount:()=>renderCount,readingTargets};
  `)(document, stack, async (method, payload) => {
    calls.push([method, payload]);
    if (method === "turn/edit") {
      edited = { ...queued, queuedInput: { ...queued.queuedInput, text: payload.text } };
      return { turn: edited };
    }
    if (method === "turn/reorder") return { moved: true, queuedTurns: [second, edited] };
    if (method === "turn/send-now") return { turn: { ...edited, status: "running", delivery: "steered" } };
    if (method === "turn/cancel") return { canceled: true };
    assert.fail(`Unexpected queue RPC: ${method}`);
  }, notices, queued, [message, secondMessage], { renderQueuedPrompts: (_element, props) => { queueProps = props; } });
  api.renderQueue();
  assert.equal(stack.hidden, false);
  assert.equal(queueProps.items.length, 1);
  assert.equal(queueProps.items[0].summary, "QUESTION SECOND LINE");
  assert.match(queueProps.items[0].title, /附件：phone\.png/);
  assert.equal(typeof queueProps.items[0].bindDrag, "function");
  queueProps.items[0].onEdit();
  const dialog = body.children[0];
  assert.equal(dialog.querySelectorAll("textarea")[0].value, queued.queuedInput.text);
  dialog.querySelectorAll("textarea")[0].value = "EDITED QUESTION";
  assert.equal(dialog.querySelectorAll("p")[0].textContent, "原附件将保留");
  await dialog.querySelectorAll("button").find(button => button.textContent === "保存").onclick();
  assert.deepEqual(calls.shift(), ["turn/edit", { turnId: "queued", text: "EDITED QUESTION" }]);
  assert.equal(message.text, "EDITED QUESTION");
  assert.equal(queueProps.items[0].summary, "EDITED QUESTION");
  assert.match(queueProps.items[0].title, /附件：phone\.png/, "editing preserves the original attachment");
  assert.equal(dialog.closed, true);
  api.setQueue([edited, second]);
  await api.moveQueueTurn(second.id, 0);
  assert.deepEqual(calls.shift(), ["turn/reorder", { turnId: "second", direction: { sessionId: "test-session", targetId: "queued", placement: "before" } }]);
  assert.deepEqual(queueProps.items.map(item => item.id), ["second", "queued"], "reordering applies the authoritative queue order");
  assert.equal(message.status, "queued", "reordering leaves the prompt queued");
  queueProps.items.find(item => item.id === queued.id).onSendNow();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.shift(), ["turn/send-now", { turnId: "queued", expectedTurnId: "active-turn" }]);
  assert.equal(message.status, "sent");
  assert.equal(message.steering, true);
  assert.equal(message.turnId, "active-turn", "an immediately steered message belongs to the running turn");
  assert.deepEqual(api.readingTargets, [{ id: message.id, steering: true }], "send-now positions the steered message for reading");
  assert.deepEqual(queueProps.items.map(item => item.id), ["second"]);
  await queueProps.items[0].onRemove();
  assert.deepEqual(calls.shift(), ["turn/cancel", { turnId: "second" }]);
  assert.equal(api.messages().some(item => item.id === secondMessage.id), false, "cancellation removes the queued transcript placeholder");
  assert.equal(stack.hidden, true);
  assert.equal(queueProps.items.length, 0);
  assert.equal(queueProps.busy, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(notices, ["已取消排队消息"]);
  assert.ok(api.renderCount() >= 3, "editing, sending now, and cancellation refresh the transcript");
  const receiveQueue = turns => api.receive({ scope: "session", sessionId: "test-session", kind: "session.changed", payload: { queuedTurns: turns } });
  receiveQueue([queued, second]);
  assert.equal(stack.hidden, false, "desktop queue additions render without a session reattach");
  assert.deepEqual(queueProps.items.map(item => item.id), ["queued", "second"]);
  receiveQueue([second, edited]);
  assert.deepEqual(queueProps.items.map(item => item.id), ["second", "queued"]);
  assert.equal(queueProps.items[1].summary, "EDITED QUESTION");
  api.receive({ scope: "session", sessionId: "other", kind: "session.changed", payload: { queuedTurns: [] } });
  assert.equal(queueProps.items.length, 2, "another session cannot replace this queue");
  receiveQueue([]);
  assert.equal(stack.hidden, true, "desktop dispatch or cancellation hides the emptied queue");
}

function assertMobileSidebarSwipe(script) {
  const handlers = new Map(), classes = new Set(), styles = new Map(), captures = [], scheduled = [];
  const row = {
    dataset: {},
    classList: { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) },
    style: { setProperty: (key, value) => styles.set(key, value), removeProperty: key => styles.delete(key) },
    setPointerCapture: id => captures.push(id),
    addEventListener: (type, handler) => handlers.set(type, handler),
  };
  const api = new Function("document", "setTimeout", `
    let openSwipeRow=null;
    const closeSwipeRow=target=>{const row=target||openSwipeRow;if(row)row.classList.remove('open');if(row===openSwipeRow)openSwipeRow=null};
    ${mobileSection(script, "function bindListSwipe(){", "/* 会话页头部的状态行")}
    return bindListSwipe;
  `)({ querySelectorAll: () => [row] }, callback => scheduled.push(callback));
  api(); api();
  assert.equal(row.dataset.swipeBound, "1");
  const event = (x, y = 0) => ({ pointerId: 1, pointerType: "touch", clientX: x, clientY: y });
  handlers.get("pointerdown")(event(100));
  handlers.get("pointermove")(event(98, 30));
  handlers.get("pointerup")(event(98, 30));
  assert.equal(captures.length, 0, "vertical scrolling must retain native pointer ownership");
  assert.equal(classes.has("open"), false);
  handlers.get("pointerdown")(event(100));
  assert.equal(captures.length, 0, "a tap must reach the session button");
  handlers.get("pointermove")(event(61));
  assert.deepEqual(captures, [1]);
  assert.equal(styles.get("--shift"), "-39px");
  handlers.get("pointerup")(event(61));
  assert.equal(classes.has("open"), true, "a swipe beyond halfway reveals the delete action");
  assert.equal(styles.has("--shift"), false);
  const click = () => {
    let prevented = false, stopped = false;
    handlers.get("click")({ preventDefault: () => { prevented = true; }, stopImmediatePropagation: () => { stopped = true; } });
    return [prevented, stopped];
  };
  assert.deepEqual(click(), [true, true], "the synthetic click after a drag must not select a session");
  scheduled.splice(0).forEach(callback => callback());
  assert.deepEqual(click(), [true, true], "tapping an open row closes its actions");
  assert.equal(classes.has("open"), false);
  assert.deepEqual(click(), [false, false], "closed rows allow ordinary session selection");
  handlers.get("pointerdown")(event(100));
  handlers.get("pointermove")(event(63));
  handlers.get("pointerup")(event(63));
  assert.equal(classes.has("open"), false, "a swipe below halfway leaves actions closed");
}
