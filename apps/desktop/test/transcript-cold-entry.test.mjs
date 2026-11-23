import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { catalogs } from '@asterdesk/i18n';
import { createServer } from 'vite';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { TranscriptEntryPreparation } = await import('../src/lib/transcript-page-layout.ts');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const hook = read('../src/features/chat/transcript/hooks/useColdTranscriptEntry.ts');

// Execute the production latch with retained hook state; no duplicated predicate.
function pane(initial = {}) {
  let state, initialized = false, effects = [], props = {
    hasRows:false, sessionLoading:true, settleInitial:true, readingWindow:false, searching:false, ...initial,
  };
  const react = {
    useState(init) { if (!initialized) { state=init(); initialized=true; } return [state, value => { state=value; }]; },
    useCallback: fn => fn,
    useLayoutEffect: fn => effects.push(fn),
  };
  const exports = {};
  const code = ts.transpileModule(hook, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  new Function('require','exports',code)(name => { assert.equal(name,'react'); return react; },exports);
  return (changes = {}) => {
    props={...props,...changes};
    const result=exports.useColdTranscriptEntry(props);
    for (const effect of effects.splice(0)) effect();
    return result;
  };
}
const sample = extra => ({loading:false,loadingOlder:false,eligible:true,canLoad:true,firstId:'a',scrollHeight:800,clientHeight:800,bodyHeight:800,width:900,inset:140,...extra});

test('first page immediately releases the loading status, even during an older read', () => {
  for (const sessionLoading of [false,true]) {
    const render=pane(), preparation=new TranscriptEntryPreparation();
    assert.equal(render().coldEntryLoading,true);
    assert.equal(preparation.step(sample({loading:true})), 'wait');
    assert.equal(render({hasRows:true,sessionLoading}).coldEntryLoading,false,'rows are readable in their first commit');
    assert.equal(preparation.step(sample({loadingOlder:true})), 'reveal','a stalled older read cannot conceal rows');
    assert.equal(render({hasRows:false,sessionLoading:true}).coldEntryLoading,false,'revalidation cannot re-arm');
  }
  const empty=pane();
  assert.equal(empty({sessionLoading:false}).coldEntryLoading,false,'empty or failed primary read releases status');
});

test('warm, new, reading and search mounts never conceal; navigation and reader takeover release cold', () => {
  for (const initial of [{hasRows:true},{settleInitial:false},{sessionLoading:false},{readingWindow:true},{searching:true}]) {
    const render=pane(initial);
    assert.equal(render().coldEntryLoading,false);
    assert.equal(render({hasRows:false,sessionLoading:true,settleInitial:true,readingWindow:false,searching:false}).coldEntryLoading,false);
  }
  for (const navigation of [{readingWindow:true},{searching:true}]) {
    const render=pane(); assert.equal(render().coldEntryLoading,true);
    assert.equal(render(navigation).coldEntryLoading,false);
    assert.equal(render({readingWindow:false,searching:false}).coldEntryLoading,false);
  }
  const render=pane();
  const action=new TranscriptEntryPreparation().step(sample({loading:true,eligible:false}),0);
  assert.equal(action,'reveal'); render().finishColdEntry();
  assert.equal(render().coldEntryLoading,false,'reader ownership wins even during primary read');
});

test('real transcript renders an in-flow initial status without hiding or disabling loaded rows', async () => {
  const server=await createServer({root:fileURLToPath(new URL('..',import.meta.url)),configFile:false,
    server:{middlewareMode:true,hmr:false,ws:false},esbuild:{jsx:'automatic'},appType:'custom',
    optimizeDeps:{noDiscovery:true,include:[]}});
  try {
    const {ChatTranscript}=await server.ssrLoadModule('/src/features/chat/transcript/ChatTranscript.tsx');
    const i18n=createInstance(); await i18n.init({lng:'en',resources:{en:{translation:catalogs.en}}});
    const render = extra => renderToStaticMarkup(h(I18nextProvider,{i18n},h(ChatTranscript,{
      sessionId:'synthetic-cold-entry',messages:[],isRunning:false,sessionLoading:true,settleInitial:true,...extra,
    })));
    const cold=render({});
    assert.doesNotMatch(cold,/data-transcript-cold-entry/);
    assert.match(cold,/class="thread-scroll"/);
    assert.match(cold,/class="thread-content"><div class="transcript-cold-entry-loading"/);
    assert.doesNotMatch(cold,/class="thread-content"[^>]*(?:aria-hidden|inert)/);
    assert.ok(cold.includes(`<div class="transcript-cold-entry-loading" role="status">${i18n.t('chat.loadingSession')}</div>`));
    for (const extra of [
      {messages:[{id:'u',role:'user',content:'REAL_HISTORY',createdAt:'2026-01-01T00:00:00Z'}]},
      {settleInitial:false}, {sessionLoading:false}, {readingWindow:true},
      {searchTarget:{messageId:'u',query:'history',requestId:'synthetic'}},
    ]) {
      const html=render(extra);
      assert.doesNotMatch(html,/data-transcript-cold-entry|class="transcript-cold-entry-loading"/);
      if (extra.messages) assert.match(html,/REAL_HISTORY/);
    }
    const css=read('../src/styles/chat-shell.css');
    assert.doesNotMatch(css,/data-transcript-cold-entry/);
    const rule=css.match(/\.transcript-cold-entry-loading\s*\{([^}]+)\}/)?.[1];
    assert.ok(rule);
    assert.doesNotMatch(rule,/position:|inset:|visibility:|opacity:|transition:|animation:/);
    assert.doesNotMatch(css,/transcript-settle-veil|transcript-skeleton-line/);
    const scroll=read('../src/features/chat/transcript/hooks/useTranscriptScroll.ts');
    assert.match(scroll,/if \(action === "reveal"\) \{\s*setVeilPhase\("leaving"\);\s*finishColdEntry\(\);/);
  } finally { await server.close(); }
});
