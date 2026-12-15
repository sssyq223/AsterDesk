const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = (process.env.ASTERDESK_TEST_ROOT || path.resolve(__dirname, '../../../../..')).replaceAll('\\', '/');
const scratch = process.env.PI_SCRATCH_DIR;
if (!scratch) throw Error('PI_SCRATCH_DIR required');
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || path.join(scratch, 'browser-check/node_modules/playwright'));

// Real Sidebar, NotificationCenter, ToastHost and store slices; only the IPC boundary is synthetic.
(async () => {
  const dir = path.join(scratch, 'assistant-report-notification-browser');
  fs.mkdirSync(dir, { recursive: true });
  const entry = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import i18n from 'i18next';
    import {initReactI18next} from 'react-i18next';
    import zh from '${root}/packages/i18n/src/locales/zh-CN/index';
    import {Sidebar} from '${root}/apps/desktop/src/components/Sidebar';
    import {ToastHost} from '${root}/apps/desktop/src/components/Toast';
    import {useAppStore} from '${root}/apps/desktop/src/stores/app-store';
    import '${root}/apps/desktop/src/styles/chrome.css';
    import '${root}/apps/desktop/src/styles/sessions.css';
    import '${root}/apps/desktop/src/styles/overlays.css';
    import '${root}/apps/desktop/src/components/assistant-panel.css';
    import '${root}/apps/desktop/src/components/assistant-menu.css';
    window.fixtureFocused=false;document.hasFocus=()=>window.fixtureFocused;
    window.records = []; window.reads = []; window.failLoad = false; window.holdLoad = false;
    const summary = {id:'assistant',title:'Custom identity name',mode:'agent',providerId:'fixture',modelId:'fixture',projectPath:null,createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'};
    window.detail = {session:{...summary,messages:[{id:'report-message',role:'assistant',content:'A task report, not a claim that all work is done.'}]}};
    window.store = useAppStore;
    useAppStore.setState({sessions:[summary],activeSessionId:'assistant',page:'chat',runningSessions:{assistant:true},settings:{language:'zh-CN'}});
    window.deliver = (id, report = true, reply = false, sessionId = "assistant") => {
      const row = {id,kind:'task.completed',sessionId,sessionTitle:'Custom identity name',turnId:id,createdAt:'2026-11-01T12:00:00Z',readAt:null,...(reply ? {assistantReply:true} : {}),...(report ? {assistantReport:{taskMessageId:'task-'+id,callbackMessageId:'callback-'+id}} : {})};
      if (!window.records.some(n=>n.id===id)) window.records = [row, ...window.records];
      useAppStore.getState().receiveNotification(row);
    };
    i18n.use(initReactI18next).init({lng:'zh-CN',resources:{'zh-CN':{translation:zh}},interpolation:{escapeValue:false}}).then(()=>{
      createRoot(document.getElementById('root')).render(<><Sidebar sidebarWidth={300} sidebarToggleShortcut="" onWidthChange={()=>{}} onWidthCommit={()=>{}} onResizeCollapse={()=>{}} onToggleSidebar={()=>{}} onNewTask={()=>{}} onOpenSearch={()=>{}}/><ToastHost/></>);
    });
  `;
  const mockApi = `
    export const api = new Proxy({
      assistantSnapshot:async()=>({primarySessionId:'assistant',sessions:[{sessionId:'assistant'},{sessionId:'legacy'}],registrations:[],reports:[]}),
      assistantOpen:async()=>({sessionId:'assistant'}),
      listNotifications:async()=>({notifications:window.records,unreadCount:window.records.filter(n=>!n.readAt).length}),
      markNotificationRead:async id=>{window.reads.push(id);window.records=window.records.map(n=>n.id===id?{...n,readAt:'read'}:n)},
      markAllNotificationsRead:async()=>{window.records=window.records.map(n=>({...n,readAt:'read'}))},
      getSession:async id=>{if(window.failLoad)throw Error('fixture load failure');if(window.holdLoad)return new Promise(resolve=>{window.finishLoad=()=>resolve(window.detail)});return {...window.detail,session:{...window.detail.session,id}}},
      pendingPlans:async()=>({plans:[]}), updatesGetState:async()=>null,
      showNativeNotification:async()=>({shown:false}),
    }, {get:(obj,key)=>obj[key]??(String(key).startsWith('on')?()=>()=>{}:async()=>({}))});
  `;
  await build({ stdin: { contents: entry, resolveDir: root + '/apps/desktop', loader: 'tsx' }, bundle: true, loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'}, platform: 'browser', format: 'iife', outfile: dir + '/app.js', jsx: 'automatic', plugins: [{ name: 'isolated-ipc', setup(b) {
    b.onResolve({ filter: /\/lib\/api$/ }, () => ({ path: 'api', namespace: 'mock' }));
    b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: mockApi, loader: 'js' }));
  } }] });
  fs.writeFileSync(dir + '/index.html', `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><style>
    :root{--ds-bg-sidebar:#f0f4f8;--ds-bg-primary:white;--ds-bg-elevated:white;--ds-bg-hover:#e2e8ef;--ds-text-primary:#172333;--ds-text-secondary:#445566;--ds-text-muted:#66778b;--ds-accent:#2469ab;--ds-accent-foreground:white;--ds-border-default:#ccd5df;--ds-success:#008c46;--text-xs:11px;--text-sm:12px;--text-md:13px;--text-base:14px;--radius-full:999px;--radius-sm:6px;--radius-2xs:4px;--z-toast:1000;--font-weight-semibold:600}
    *{box-sizing:border-box}body{margin:0;font:14px 'Segoe UI',sans-serif}button{font:inherit;border:0;background:none;cursor:pointer}#root{height:100vh}.sidebar{height:100vh}.toast-viewport{z-index:1000}
    </style><div id="root"></div><script src="app.js"></script>`);
  const browser = await chromium.launch({ executablePath: process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    page.setDefaultTimeout(5000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto('file:///' + dir.replaceAll('\\', '/') + '/index.html');
    await page.locator('[data-nav="assistant"]').waitFor();
    await page.evaluate(() => { window.deliver('report-1'); window.deliver('report-1'); window.deliver('ordinary', false); window.dispatchEvent(new Event('blur')); });
    const badge = page.locator('.assistant-report-unread');
    await badge.waitFor();
    assert.equal(await badge.textContent(), '1');
    assert.equal(await page.locator('.toast-action').count(), 1);
    assert.equal(await page.locator('.toast-message').textContent(), '助手有新的任务汇报');
    assert.equal(await page.evaluate(() => window.store.getState().activeSessionId), 'assistant');
    // Selected + running + unfocused shows the badge at rest and yields to the menu trigger on hover.
    assert.equal(await badge.evaluate(e => getComputedStyle(e).opacity), '1');
    await page.locator('[data-nav="assistant"]').hover();
    assert.equal(await badge.evaluate(e => getComputedStyle(e).opacity), '0');
    assert.equal(await page.locator('.assistant-menu-trigger').evaluate(e => getComputedStyle(e).opacity), '1');
    await page.evaluate(() => { window.failLoad = true; });
    await page.getByRole('button', { name: '查看', exact: true }).click();
    await page.waitForFunction(() => window.store.getState().toasts.some(t=>t.variant==='error'));
    assert.deepEqual(await page.evaluate(() => window.reads), []);
    assert.equal(await badge.textContent(), '1');
    // Retrying an explicit action keeps reports delivered during the load unread.
    await page.evaluate(() => { window.failLoad = false; window.holdLoad = true; });
    await page.getByRole('button', { name: '查看', exact: true }).click();
    await page.waitForFunction(() => Boolean(window.finishLoad));
    await page.evaluate(() => { window.deliver('report-2'); window.finishLoad(); });
    await page.waitForFunction(() => window.store.getState().notifications.find(n=>n.id==='report-1')?.readAt);
    assert.equal(await badge.textContent(), '1');
    assert.ok((await page.evaluate(() => window.reads)).includes('report-1'));
    assert.ok(!(await page.evaluate(() => window.reads)).includes('report-2'));
    await page.locator('.notification-trigger').click();
    await page.locator('[data-notification-id="report-2"]').waitFor();
    assert.equal(await page.locator('[data-notification-id="ordinary"]').count(), 0);
    assert.equal(await page.locator('[data-notification-id="report-1"]').count(), 1);
    await page.keyboard.press('Escape');
    await page.screenshot({ path: dir + '/report-unread.png' });
    await page.evaluate(() => { window.holdLoad = false; });
    await page.locator('[data-nav="assistant"]').click();
    await page.waitForFunction(() => window.store.getState().notifications.find(n=>n.id==='report-2')?.readAt);
    await badge.waitFor({ state: 'detached' });
    // Ordinary replies arriving while the assistant chat is not visible also count.
    await page.evaluate(()=>{
      window.store.setState({page:'settings'});
      document.documentElement.style.setProperty('--appearance-user-bg','#dceade');
      document.documentElement.style.setProperty('--appearance-user-fg','#202124');
      window.deliver('reply-1',false,true);window.deliver('reply-1',false,true);
    });
    await badge.waitFor();assert.equal(await badge.textContent(),'1');
    assert.deepEqual(await badge.evaluate(el=>({bg:getComputedStyle(el).backgroundColor,fg:getComputedStyle(el).color})),{bg:'rgb(220, 234, 222)',fg:'rgb(32, 33, 36)'});
    await page.evaluate(()=>document.documentElement.style.setProperty('--appearance-user-bg','#f0dada'));
    assert.equal(await badge.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(240, 218, 218)');
    await page.evaluate(()=>{window.failLoad=true;});
    await page.locator('[data-nav="assistant"]').click();
    await page.waitForFunction(()=>window.store.getState().toasts.some(t=>t.variant==='error'));
    assert.equal(await badge.textContent(),'1');
    assert.ok(!(await page.evaluate(()=>window.reads)).includes('reply-1'));
    await page.evaluate(()=>{window.failLoad=false;});
    await page.locator('[data-nav="assistant"]').click();
    await page.waitForFunction(()=>window.store.getState().notifications.find(n=>n.id==='reply-1')?.readAt);
    await badge.waitFor({state:'detached'});
    await page.evaluate(()=>{
      const state=window.store.getState();window.store.setState({page:'settings',sessions:[...state.sessions,{...window.detail.session,id:'legacy'}]});
      window.deliver('legacy-reply',false,true,'legacy');
    });
    await badge.waitFor();assert.equal(await badge.textContent(),'1');
    await page.locator('[data-nav="assistant"]').click();
    await page.waitForFunction(()=>window.store.getState().activeSessionId==='legacy'&&window.store.getState().notifications.find(n=>n.id==='legacy-reply')?.readAt);
    await badge.waitFor({state:'detached'});
    assert.deepEqual(errors, []);
    console.log('PASS real components/store: localized actionable toast, ID dedupe, selected/running/unfocused badge, failed open, arrival race, center filtering, assistant entry ack. ' + dir);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
