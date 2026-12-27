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

test('travel paces intermediate moves before reaching the exact click destination', async () => {
  const points = [], order = [];
  await travelBrowserPointer({x:20,y:30}, {x:420,y:230}, () => {}, async point => {
    points.push(point); order.push('move');
  }, async () => {order.push('frame');});
  order.push('press');
  assert.equal(points.length, 12);
  assert.deepEqual(points.at(-1), {x:420,y:230});
  assert.ok(points.slice(0,-1).every(p => p.x>20 && p.x<420 && p.y>30 && p.y<230));
  assert.deepEqual(order, [...Array.from({length:12}, () => ['frame','move']).flat(), 'press']);
});

test('unknown, identical and nearby positions avoid a long artificial journey', async () => {
  for (const from of [undefined, {x:10,y:10}, {x:9,y:9}]) {
    const points=[]; let waits=0;
    await travelBrowserPointer(from, {x:10,y:10}, () => {}, async p=>{points.push(p);}, async()=>{waits++;});
    assert.deepEqual(points,[{x:10,y:10}]);
    assert.equal(waits,0);
  }
});

test('stop, navigation or revocation during a frame prevents remaining input and press', async () => {
  for (const reason of ['stop','navigation','revoked']) {
    let stopped=false, pressed=false; const points=[];
    await assert.rejects((async()=>{
      await travelBrowserPointer({x:0,y:0}, {x:500,y:300}, ()=>{if(stopped)throw Error(reason);},
        async p=>{points.push(p);}, async()=>{if(points.length===2)stopped=true;});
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
