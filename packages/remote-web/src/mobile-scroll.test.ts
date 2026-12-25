import { describe, expect, it } from 'vitest';
import { mobileClientHtml } from './mobile-client.js';

const script = mobileClientHtml({ appVersion: 'test', subprotocol: 'racp.v1' }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
  const first = script.indexOf(start), last = script.indexOf(end, first + start.length);
  if (first < 0 || last < first) throw new Error(`Missing mobile runtime section: ${start}`);
  return script.slice(first, last);
}
function fixture(options: { promptTop?: number; tail?: number } = {}) {
  let top = 0, tail = options.tail ?? 1100, composerHeight = 160;
  const promptTop = options.promptTop ?? 100;
  const frames: Array<() => void> = [], listeners = new Map<string, () => void>(), properties = new Map<string, string>();
  const root = { get scrollTop() { return top; }, clientHeight: 844, get scrollHeight() { return tail + composerHeight + 16 + (parseFloat(chat.style.paddingBottom) || 0); } };
  class Element {
    closest() { return null; }
  }
  const row = { dataset: { messageId: 'prompt' }, getBoundingClientRect: () => ({ top: promptTop - top }) };
  const chat = { classList:{contains:()=>true}, style: { paddingBottom: '' }, lastElementChild: { getBoundingClientRect: () => ({ bottom: tail - top }) }, querySelectorAll: () => [row] };
  const composer = { hidden: false, getBoundingClientRect: () => ({ top: 844 - composerHeight, height: composerHeight }) };
  const nodes: Record<string, unknown> = { '#chat': chat, '#composer': composer, '.conversation-head': { getBoundingClientRect: () => ({ bottom: 100 }) } };
  const window = {
    innerHeight: 844,
    scrollTo: (_x: number, y: number) => { top = Math.max(0, y); },
    scrollBy: (_x: number, y: number) => { top = Math.max(0, top + y); },
    addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
  };
  nodes['.conversation-scroll'] = Object.assign(root, { scrollTo: window.scrollTo, scrollBy: window.scrollBy, addEventListener: window.addEventListener });
  const document = { documentElement: { clientHeight: 844, style: { getPropertyValue: (key: string) => properties.get(key) ?? '', setProperty: (key: string, value: string) => properties.set(key, value) } } };
  const api = new Function('$', 'document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'Element', `
    let currentSession='s',hasMoreHistory=false,loadingHistory=false,historyPaging={error:false,nextAutoAt:0,touchY:null};
    let pages=0,syncs=0;const reconcileSelectedSession=async()=>{syncs++};
    const loadOlderHistory=()=>{pages++};
    ${section('function syncComposerInset()', 'function statusLabel(')}
    ${section('let submittedReading=', 'function formatMessageTimestamp(')}
    return {counts:()=>[pages,syncs],more:value=>hasMoreHistory=value,sync:syncComposerInset,scroll:scrollIfPinned,latest:scrollToLatest,near:viewportNearBottom,begin:beginSubmittedReading,
      release:()=>releaseSubmittedReading({target:null}),switchSession:()=>{currentSession='new';resetSubmittedReading()},state:()=>({manual:manualTranscriptScroll,following:followTranscriptBottom,reading:submittedReading,reserve:submittedReserve})};
  `)((selector: string) => nodes[selector], document, window, () => ({ paddingBottom: '0px' }), (callback: () => void) => frames.push(callback), Element);
  return {
    touch(type:string,x:number,y:number){
      let blocked=false;
      const listener=listeners.get(type) as ((event:unknown)=>void)|undefined;
      listener?.({target:null,touches:type==='touchend'?[]:[{clientX:x,clientY:y}],cancelable:true,preventDefault(){blocked=true}});
      return blocked;
    },
    api, chat, properties, top: () => top, gap: () => 844 - composerHeight - (tail - top),
    move: (value: number) => { top = value; listeners.get('scroll')?.(); },
    grow: (amount: number) => { tail += amount; }, resize: (height: number) => { composerHeight = height; api.sync(); },
    flush: () => { for (let i = 0; frames.length; i++) { if (i > 100) throw new Error('Unsettled scroll frames'); frames.shift()!(); } },
  };
}

describe('mobile transcript tail following uses the actual shipped runtime', () => {
  it('handles one slow edge pull per gesture, even without scroll events', () => {
    const {api,touch}=fixture();api.more(true);
    touch('touchstart',10,20);touch('touchmove',90,30);touch('touchend',90,30);
    expect(api.counts()).toEqual([0,0]);
    for(let gesture=1;gesture<=2;gesture++){
      touch('touchstart',10,20);
      for(let y=21;y<70;y++)touch('touchmove',10,y);
      expect(touch('touchmove',10,70)).toBe(true);
      touch('touchend',10,70);expect(api.counts()).toEqual([gesture,0]);
    }
  });
  it('refreshes the current session only on a deliberate pull when no older page exists', () => {
    const {api,touch}=fixture();touch('touchstart',10,10);touch('touchmove',10,20);
    expect(api.counts()).toEqual([0,0]);
    touch('touchmove',10,80);touch('touchmove',10,100);touch('touchend',10,100);
    expect(api.counts()).toEqual([0,1]);
  });
  it('keeps following across a single update larger than the near-bottom threshold', () => {
    const f = fixture(); f.api.latest(); f.flush(); f.grow(1500); f.api.scroll(false); f.flush(); expect(f.gap()).toBe(16);
  });
  it('keeps following repeated text/tool growth', () => {
    const f = fixture(); f.api.latest(); f.flush();
    for (const amount of [24, 500, 34, 1000, 26]) { f.grow(amount); f.api.scroll(f.api.near()); f.flush(); expect(f.gap()).toBe(16); }
  });
  it('follows composer and queue growth without a transcript render', () => {
    const f = fixture(); f.api.latest(); f.flush(); f.resize(340); f.flush(); expect(f.gap()).toBe(16); expect(f.properties.get('--composer-height')).toBe('340px');
  });
  it('rechecks following when viewport/layout changes without a new composer height', () => {
    const f = fixture(); f.resize(160); f.flush(); f.grow(800); f.resize(160); f.flush(); expect(f.gap()).toBe(16);
  });
  it('does not leave the last message hidden when the queue shrinks', () => {
    const f = fixture(); f.resize(340); f.flush(); f.resize(160); f.flush(); expect(f.gap()).toBeGreaterThanOrEqual(16);
  });
  it('does not steal manual reading on streamed content', () => {
    const f = fixture(); f.api.latest(); f.flush(); f.api.release(); f.move(100); f.grow(1000); f.api.scroll(true); f.flush(); expect(f.top()).toBe(100); expect(f.api.state().following).toBe(false);
  });
  it('preserves manual reading across queue/composer resize', () => {
    const f = fixture(); f.api.latest(); f.flush(); f.api.release(); f.move(100); f.resize(340); f.flush(); expect(f.top()).toBe(100);
  });
  it('cancels already scheduled automatic scrolling after a user gesture', () => {
    const f = fixture(); f.api.latest(); f.api.release(); f.move(100); f.flush(); expect(f.top()).toBe(100);
  });
  it('invalidates scheduled scrolling before mounting another conversation', () => {
    const f = fixture(); f.api.latest(); f.api.switchSession(); f.move(80); f.flush();
    expect(f.top()).toBe(80);
  });
  it('resumes following when the user scrolls back to the tail', () => {
    const f = fixture(); f.api.latest(); f.flush(); f.api.release(); f.move(100); f.move(1100 - 684 + 16); f.flush();
    expect(f.api.state().manual).toBe(false); f.grow(1000); f.api.scroll(false); f.flush(); expect(f.gap()).toBe(16);
  });
  it('releases the submitted reading anchor before a reply can cross the queue boundary', () => {
    const f = fixture(); f.api.begin('prompt'); f.api.scroll(false); f.flush();
    expect(f.api.state().reading).toBeNull(); expect(f.chat.style.paddingBottom).toBe(''); expect(f.gap()).toBe(16);
  });
  it('places a new request at the reading top and lets streamed replies consume its reserve', () => {
    const f = fixture({ promptTop: 600, tail: 660 }); f.api.begin('prompt'); f.api.scroll(false); f.flush();
    expect(f.top()).toBe(484); expect(f.api.state().reserve).toBeGreaterThan(0);
    f.grow(250); f.api.scroll(false); f.flush(); expect(f.top()).toBe(484);
    f.grow(400); f.api.scroll(false); f.flush(); expect(f.api.state().reading).toBeNull(); expect(f.gap()).toBe(16);
  });
  it('places guidance in the 20 percent reading band instead of at the top', () => {
    const f = fixture({ promptTop: 600, tail: 660 }); f.api.begin('prompt', true); f.api.scroll(false); f.flush();
    expect(600 - f.top()).toBeCloseTo(116 + (684 - 116) * 0.2); expect(f.api.state().reading.steering).toBe(true);
    f.resize(300); f.flush(); expect(600 - f.top()).toBeCloseTo(116 + (544 - 116) * 0.2);
  });
  it('preserves manual reading while a submitted prompt still has blank space', () => {
    const f = fixture({ promptTop: 600, tail: 660 }); f.api.begin('prompt'); f.api.scroll(false); f.flush();
    f.api.release(); f.move(200); f.grow(100); f.api.scroll(true); f.flush(); expect(f.top()).toBe(200);
  });
});
