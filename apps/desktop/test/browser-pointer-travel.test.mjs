import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const exports = {};
const source = readFileSync(new URL('../electron/main/browser-pointer-travel.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
}).outputText)(exports);
const {travelBrowserPointer} = exports;

function clock(late = 0) {
  let time = 0;
  return {
    now: () => time,
    advance: ms => { time += ms; },
    wait: async ms => { assert.ok(ms > 0); time += ms + late; },
  };
}

test('short, medium and long approaches ease toward the target on a bounded timeline', async () => {
  for (const [distance, min, max] of [[40,30,50], [120,60,90], [300,90,105], [900,90,105]]) {
    const points = [], timer = clock();
    await travelBrowserPointer({x:20,y:30}, {x:20+distance,y:30}, () => {}, async p => {
      points.push(p);
    }, timer.wait, timer.now);
    assert.ok(timer.now() >= min && timer.now() <= max);
    assert.deepEqual(points.at(-1), {x:20+distance,y:30});
    assert.ok(points.length >= 2);
    assert.ok(points.every((p,i) => p.y === 30 && p.x > (points[i-1]?.x ?? 20)));
    if (distance >= 300) {
      assert.ok(points.length >= 5);
      assert.ok(points[0].x - 20 < points[2].x - points[1].x);
      assert.ok(points.at(-1).x - points.at(-2).x < points[2].x - points[1].x);
    }
  }
});

test('late wakes and dispatch time consume the budget without replaying missed frames', async () => {
  const timer = clock(13), points = [];
  await travelBrowserPointer({x:400,y:230}, {x:0,y:30}, () => {}, async p => {
    points.push(p);
    timer.advance(6);
  }, timer.wait, timer.now);
  assert.ok(timer.now() <= 120);
  assert.ok(points.length >= 3 && points.length < 6);
  assert.ok(points.slice(0,-1).every(p => p.x > 0 && p.y > 30));
  assert.deepEqual(points.at(-1), {x:0,y:30});
});

test('a stall past the deadline goes straight to the exact target once', async () => {
  const timer = clock(200), points = [];
  await travelBrowserPointer({x:0,y:0}, {x:301,y:7}, () => {}, async p => {
    points.push(p);
  }, timer.wait, timer.now);
  assert.deepEqual(points, [{x:301,y:7}]);
});

test('unknown, identical and nearby positions avoid a long artificial journey', async () => {
  for (const from of [undefined, {x:10,y:10}, {x:9,y:9}, {x:2,y:10}]) {
    const points=[]; let waits=0;
    await travelBrowserPointer(from, {x:10,y:10}, () => {}, async p=>{points.push(p);}, async()=>{waits++;});
    assert.deepEqual(points,[{x:10,y:10}]);
    assert.equal(waits,0);
  }
});

test('stop, navigation or revocation during a frame prevents remaining input and press', async () => {
  for (const reason of ['stop','navigation','revoked']) {
    const timer=clock();
    let stopped=false, pressed=false; const points=[];
    await assert.rejects((async()=>{
      await travelBrowserPointer({x:0,y:0}, {x:500,y:300}, ()=>{if(stopped)throw Error(reason);},
        async p=>{points.push(p);}, async ms=>{await timer.wait(ms);if(points.length===2)stopped=true;},timer.now);
      pressed=true;
    })(), new RegExp(reason));
    assert.equal(points.length,2);
    assert.equal(pressed,false);
  }
});

test('input failures propagate without replay or pressing', async () => {
  let moves=0;
  await assert.rejects(travelBrowserPointer({x:0,y:0},{x:500,y:300},()=>{},async()=>{
    moves++; throw Error('input mode changed');
  },async()=>{}),/input mode changed/);
  assert.equal(moves,1);
});
