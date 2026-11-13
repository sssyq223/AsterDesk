import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadStylesSync } from './helpers/styles.mjs';
import { workPanelWidthForSidebarToggle, workPanelWidthForSidebarReopen, MAIN_PANE_MIN_WIDTH, MAIN_PANE_REOPEN_TARGET_WIDTH, WORK_PANEL_COMPACT_MIN_WIDTH, WORK_PANEL_DEFAULT_WIDTH } from '../src/lib/work-panel-resize.ts';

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

// The two paths must agree: whatever width the collapse direction handed to the
// panel, the reopen direction has to hand exactly that much back, so chat is
// identical before collapse and after reopen with no transient widening.
test('collapse and reopen round-trip leaves chat at the same width', () => {
  for (const containerWidth of [1040, 1280, 1600, 2000, 2560]) {
    for (const sidebarWidth of [220, 275, 330]) {
      for (const mainWidth of [510, 700, 900, 1400]) {
        // Only ask for states a window can actually hold: chat never exceeds the
        // shell, and the panel must have room left over after chat.
        if (mainWidth > containerWidth - WORK_PANEL_COMPACT_MIN_WIDTH) continue;
        const panelWhenCollapsed = workPanelWidthForSidebarToggle({ containerWidth, sidebarWidth, mainWidth, collapsed: true });
        assert.equal(containerWidth - panelWhenCollapsed, mainWidth, 'collapse keeps chat');
        const panelOnReopen = workPanelWidthForSidebarReopen({ containerWidth, sidebarWidth, currentPanelWidth: panelWhenCollapsed });
        const chatAfter = containerWidth - sidebarWidth - panelOnReopen;
        if (panelWhenCollapsed - sidebarWidth >= WORK_PANEL_DEFAULT_WIDTH) {
          // The give-back still lands at or above the dock's default width, so
          // chat must come back at exactly the width it had before the collapse.
          // Anything else is the widen-then-contract the transcript showed.
          assert.equal(chatAfter, mainWidth, `container=${containerWidth} sidebar=${sidebarWidth} chat=${mainWidth}`);
          // Funding the whole sidebar would crush the dock below its default
          // width, so the dock keeps that floor and chat yields instead. Chat
          // must still stay representable, never below its own minimum.
          assert.ok(chatAfter >= MAIN_PANE_MIN_WIDTH, `container=${containerWidth} sidebar=${sidebarWidth} chat=${mainWidth} -> ${chatAfter}`);
          // The dock holds its floor unless the shell cannot fit chat's own
          // minimum alongside it; only then may it drop below 360.
          const dockFloor = Math.min(
            Math.min(panelWhenCollapsed, WORK_PANEL_DEFAULT_WIDTH),
            containerWidth - sidebarWidth - MAIN_PANE_MIN_WIDTH,
          );
          assert.ok(panelOnReopen >= dockFloor, `dock keeps its floor: container=${containerWidth} sidebar=${sidebarWidth} panel=${panelOnReopen} floor=${dockFloor}`);
          assert.ok(panelOnReopen >= Math.min(panelWhenCollapsed, WORK_PANEL_DEFAULT_WIDTH), `dock keeps its floor: container=${containerWidth} sidebar=${sidebarWidth} panel=${panelOnReopen}`);
        }
      }
    }
  }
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

// The reopen direction must spend the right column only, exactly like the
// collapse direction. Routing it through the transfer helper reserved MainChat
// first and computed the panel from whatever was left, which starved the
// returning sidebar and needed a second click to open.
test('reopening spends the right column in one step and never touches chat', () => {
  const runtime = readFileSync(new URL('../src/features/app/useAppShellRuntime.tsx', import.meta.url), 'utf8');
  const body = runtime.slice(runtime.indexOf('const reopenSidebar'));
  const reopen = body.slice(0, body.indexOf('}, []);'));
  assert.doesNotMatch(reopen, /transferSidebarSpace/, 'reopen must not pre-reserve MainChat');
  assert.match(reopen, /workPanelWidthForSidebarReopen/, 'reopen gives the right column up first');
  assert.match(reopen, /setWorkPanelWidth\(nextPanelWidth\)/, 'the panel actually shrinks before the sidebar returns');
  // The entrance animation must run against a pinned transcript, otherwise flex
  // hands the returning sidebar's pixels to MainChat for a frame and the
  // transcript jumps wide and snaps back. The pin is conditional now: it only
  // applies while chat really keeps its width, because a dock held at its floor
  // forces chat to yield and a frozen transcript would fight the layout.
  assert.match(reopen, /setSidebarTransferMainWidth\(keepsChat \? mainWidth : null\)/, 'reopen pins the transcript only when chat keeps its width');

// A window that cannot hold sidebar + chat + dock at once must drop the dock
// rather than shave it. A 96px dock is not a column: it shows nothing and cannot
// be dragged back, which reads as a broken layout instead of a narrow one.
test('reopening closes the dock when all three columns do not fit', () => {
  const runtime = readFileSync(new URL('../src/features/app/useAppShellRuntime.tsx', import.meta.url), 'utf8');
  const body = runtime.slice(runtime.indexOf('const reopenSidebar'));
  const reopen = body.slice(0, body.indexOf('}, []);'));
  assert.match(reopen, /sidebarReopenFitsDock\(\{ containerWidth: width, sidebarWidth: preferredWidth \}\)/, 'reopen asks whether all three columns fit');
  assert.match(reopen, /collapseWorkPanel\(\)/, 'a dock that does not fit is closed, not squeezed');
  assert.match(reopen, /setSidebarTransferMainWidth\(null\)[\s\S]{0,120}collapseWorkPanel\(\)/, 'the pin is released before the dock closes');
  assert.ok(
    reopen.indexOf('collapseWorkPanel()') < reopen.indexOf('setWorkPanelWidth(nextPanelWidth)'),
    'the dock closes before a reopen width is committed',
  );
  // Closing the dock must not cost a second click: the sidebar still opens on
  // this one. An early return here left the sidebar collapsed, so the toggle
  // only closed the dock and the user had to press it again.
  assert.ok(
    reopen.indexOf('collapseWorkPanel()') < reopen.indexOf('setSidebarCollapsed(false)'),
    'the sidebar still opens on the same click that closes the dock',
  );
  assert.doesNotMatch(reopen, /collapseWorkPanel\(\);[\s\S]{0,40}return;/, 'closing the dock must not return early');
});
  assert.match(reopen, /getBoundingClientRect\(\)\.width/, 'the pin uses the measured width, not a recomputed one');
  assert.ok(
    reopen.indexOf('setWorkPanelWidth') < reopen.indexOf('setSidebarCollapsed(false)'),
    'the panel yields before the sidebar is presented',
  );

  // Geometry: the reopen target must fit the returning sidebar without shrinking
  // chat, for every width a real window has.
  for (const containerWidth of [1040, 1280, 1600, 2000, 2560]) {
    for (const sidebarWidth of [220, 275, 330]) {
      for (const currentPanelWidth of [244, 360, 520, 800]) {
        const target = workPanelWidthForSidebarReopen({ containerWidth, sidebarWidth, currentPanelWidth });
        const chatAfter = containerWidth - sidebarWidth - target;
        assert.ok(
          chatAfter >= MAIN_PANE_MIN_WIDTH || target <= WORK_PANEL_COMPACT_MIN_WIDTH,
          `container=${containerWidth} sidebar=${sidebarWidth} panel=${currentPanelWidth} -> chat=${chatAfter}`,
        );
        assert.ok(target >= WORK_PANEL_COMPACT_MIN_WIDTH, 'panel stays representable');
      }
    }
  }
});
