import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client.js";

function harness() {
 const script=mobileClientHtml({appVersion:'test',subprotocol:'racp',mode:'lan'}).match(/<script>([\s\S]*)<\/script>/)![1];
 const start=script.indexOf('async function requestProviderRetry(){'),end=script.indexOf('async function requestCompaction(){',start);
 const calls: unknown[]=[]; const notices: string[]=[];
 let resolve!: (value: unknown)=>void, reject!: (error: Error)=>void;
 const promise=new Promise((yes,no)=>{resolve=yes;reject=no});
 const api=new Function('call','showToast',`
  let currentSession='s1',sessionSelection=1,providerRetryRequest=null,renders=0;
  let turnState={active:true,providerReconnect:{attempt:1}};
  const renderTranscript=()=>renders++;
  ${script.slice(start,end)}
  return {retry:requestProviderRetry,pending:()=>providerRetryRequest,renders:()=>renders,
   select:id=>{currentSession=id;sessionSelection++},idle:()=>{turnState.active=false}};
 `)((...args:unknown[])=>{calls.push(args);return promise},(text:string)=>notices.push(text));
 return {api,calls,notices,resolve,reject};
}

describe('mobile immediate provider retry',()=>{
 it('routes a single pending request and releases the disabled state on success',async()=>{
  const h=harness();const request=h.api.retry();await h.api.retry();
  expect(h.calls).toEqual([['session/retry-now',{sessionId:'s1'}]]);
  expect(h.api.pending()).not.toBeNull();
  h.resolve({requested:true});await request;
  expect(h.api.pending()).toBeNull();expect(h.notices).toEqual(['已请求立即重试']);
  expect(h.api.renders()).toBe(2);
 });
 it('reports request failure and releases the pending state',async()=>{
  const h=harness();const request=h.api.retry();h.reject(new Error('connection lost'));await request;
  expect(h.api.pending()).toBeNull();expect(h.notices).toEqual(['connection lost']);
 });
 it('does not mutate the newly selected session when an old request finishes',async()=>{
  const h=harness();const request=h.api.retry();h.api.select('s2');h.resolve({requested:true});await request;
  expect(h.notices).toEqual([]);expect(h.api.renders()).toBe(1);
 });
 it('does not retry an idle turn and reports when no retry is waiting',async()=>{
  const h=harness();h.api.idle();await h.api.retry();expect(h.calls).toEqual([]);
  const active=harness();const request=active.api.retry();active.resolve({requested:false});await request;
  expect(active.notices).toEqual(['当前没有等待重试的请求']);
 });
});
