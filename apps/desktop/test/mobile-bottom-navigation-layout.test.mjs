import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { mobileClientHtml } from '../../../packages/remote-web/dist/mobile-client.js';

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
test('mobile list and settings scroll above bottom navigation and keep their last item reachable', { skip: !existsSync(browser), timeout: 30000 }, () => {
  const html = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' });
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const chrome = script.slice(script.indexOf('const TAB_MSG_ICON='), script.indexOf('function syncThemeSwitch('));
  assert.ok(chrome.includes('function injectMobileChrome()'));
  const directory = mkdtempSync(join(tmpdir(), 'asterdesk-bottom-navigation-'));
  const fixture = html.replace(/<script>[\s\S]*<\/script>/, `<script>
    const $=selector=>document.querySelector(selector),mountSheetControls=()=>{};
    ${chrome}
    injectMobileChrome();
    const app=$('#app'),drawer=$('#sessionDrawer'),list=$('#drawerMain'),settings=$('#mobileSettings'),sessions=$('#sessions');
    app.hidden=false;drawer.hidden=false;
    sessions.innerHTML=Array.from({length:40},(_,i)=>'<div style="height:64px">Session '+i+'</div>').join('');
    settings.innerHTML=Array.from({length:40},(_,i)=>'<div style="height:64px">Setting '+i+'</div>').join('');
    const check=(value,message)=>{if(!value)throw Error(message)};
    window.onload=()=>{try{
      for(const theme of ['light','dark'])for(const safe of [0,34])for(const view of ['list','settings']){
        document.documentElement.dataset.theme=theme;
        document.documentElement.style.setProperty('--mobile-tab-safe',(92+safe)+'px');
        document.body.dataset.view=view;app.dataset.view=view;list.hidden=view!=='list';settings.hidden=view!=='settings';
        const port=view==='list'?sessions:settings,bar=$('#tabbar');bar.style.bottom=(10+safe)+'px';
        const bounds=port.getBoundingClientRect(),nav=bar.getBoundingClientRect();
        check(bounds.bottom<=nav.top,'scrollport ends above navigation');
        check(port.scrollHeight>port.clientHeight,'content scrolls');
        for(const fraction of [0,.5,1]){
          port.scrollTop=(port.scrollHeight-port.clientHeight)*fraction;
          for(const y of [nav.top+2,nav.bottom-2,innerHeight-2]){
            const hit=document.elementFromPoint(20,y);check(!port.contains(hit),'no list text paints below navigation');
          }
        }
        const last=port.lastElementChild.getBoundingClientRect();
        check(last.top>=bounds.top&&last.bottom<=bounds.bottom,'last item fully reachable');
      }
      const result=document.createElement('pre');result.id='result';result.textContent='passed';document.body.append(result);
    }catch(error){const result=document.createElement('pre');result.id='result';result.textContent=error.message;document.body.append(result)}};
  </script>`);
  try {
    const file=join(directory,'preview.html');writeFileSync(file,fixture);
    const dom=execFileSync(browser,['--headless=new','--disable-gpu','--no-first-run','--user-data-dir='+join(directory,'profile'),'--window-size=600,900','--virtual-time-budget=1500','--dump-dom',pathToFileURL(file).href],{encoding:'utf8',timeout:25000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
    assert.match(dom,/<pre id="result">passed<\/pre>/);
  } finally { rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
});
