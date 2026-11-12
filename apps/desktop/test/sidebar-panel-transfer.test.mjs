import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadStylesSync } from './helpers/styles.mjs';
import { workPanelWidthForSidebarToggle } from '../src/lib/work-panel-resize.ts';

test('sidebar toggles preserve chat and transfer the same width in both directions', () => {
  for (const containerWidth of [1040, 1600, 2000]) {
    for (const sidebarWidth of [220, 275, 330]) {
      const mainWidth = 510;
      const collapsed = workPanelWidthForSidebarToggle({ containerWidth, sidebarWidth, mainWidth, collapsed: true });
      const expanded = workPanelWidthForSidebarToggle({ containerWidth, sidebarWidth, mainWidth, collapsed: false });
      assert.equal(collapsed - expanded, sidebarWidth);
      assert.equal(containerWidth - collapsed, mainWidth);
      assert.equal(containerWidth - sidebarWidth - expanded, mainWidth);
    }
  }
  assert.equal(workPanelWidthForSidebarToggle({ containerWidth: 1040, sidebarWidth: 275, mainWidth: 450, collapsed: false }), 305);
  assert.equal(workPanelWidthForSidebarToggle({ containerWidth: 1040, sidebarWidth: 275, mainWidth: 900, collapsed: false }), 1);
});

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('real flex layout keeps chat width through every sidebar animation frame and release', {
  skip: !existsSync(browser), timeout: 30000,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidebar-panel-transfer-'));
  try {
    const html = `<!doctype html><html data-platform="win32"><head><meta charset="utf-8"><style>${loadStylesSync()}
      .app-shell{width:1600px;height:800px} .sidebar{min-width:0}
    </style></head><body><div class="app-shell" style="--ds-sidebar-width:275px;--sidebar-transfer-main-width:510px">
      <aside class="sidebar"></aside><section class="main-pane"></section>
      <aside class="work-panel" data-guest-backend="webview" style="--work-panel-width:815px"><div class="work-panel-viewport"><div class="work-panel-main"></div></div></aside>
    </div><pre id="result"></pre><script>
    try {
      const shell=document.querySelector('.app-shell'), sidebar=document.querySelector('.sidebar'), main=document.querySelector('.main-pane'), panel=document.querySelector('.work-panel'), guest=document.querySelector('.work-panel-main');
      const checks=[]; const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
      const width=el=>el.getBoundingClientRect().width;
      for(const a of panel.getAnimations()){a.pause();a.currentTime=10000;}
      check(Math.abs(width(main)-510)<1,'initial chat width');
      for(const phase of ['exiting','entering']){
        shell.classList.add('sidebar-space-transfer');
        sidebar.style.display=''; sidebar.className='sidebar is-'+phase;
        panel.style.setProperty('--work-panel-width',phase==='exiting'?'1090px':'815px');
        const a=sidebar.getAnimations()[0];check(!!a,'sidebar animation exists');a.pause();
        const duration=a.effect.getTiming().duration;
        for(const fraction of [0,.1,.25,.5,.75,.9,1]){
          a.currentTime=duration*fraction;
          check(Math.abs(width(main)-510)<1,phase+' chat stable '+fraction);
          check(Math.abs(width(panel)+width(sidebar)-1090)<1,phase+' panel receives space '+fraction);
          check(Math.abs(width(guest)-width(panel))<1,phase+' browser matches dock '+fraction);
        }
        sidebar.className='sidebar';sidebar.style.display=phase==='exiting'?'none':'';
        shell.classList.remove('sidebar-space-transfer');
        check(Math.abs(width(main)-510)<1,phase+' no release jump');
        check(panel.getAnimations().every(a=>a.currentTime>=a.effect.getTiming().duration),'panel entrance does not restart');
      }
      panel.remove();sidebar.style.display='none';
      check(Math.abs(width(main)-1600)<1,'chat expands normally without work panel');
      document.getElementById('result').textContent=JSON.stringify({checks});
    }catch(e){document.getElementById('result').textContent=JSON.stringify({error:e.message})}
    </script></body></html>`;
    const file = join(dir,'fixture.html'); writeFileSync(file, html);
    const dom = execFileSync(browser, ['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',`--user-data-dir=${join(dir,'profile')}`,'--window-size=1700,900','--virtual-time-budget=1000','--dump-dom',pathToFileURL(file).href], {encoding:'utf8',timeout:25000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
    const raw=dom.match(/<pre id="result">([^<]+)<\/pre>/)?.[1];assert.ok(raw,'geometry result present');
    const result=JSON.parse(raw.replaceAll('&quot;','"').replaceAll('&amp;','&').replaceAll('&gt;','>').replaceAll('&lt;','<'));
    assert.equal(result.error,undefined,JSON.stringify(result));
    assert.equal(result.checks.length,50);
  } finally {
    // Only this test's freshly created, absolute temporary directory.
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});
