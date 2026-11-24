import { expect, it } from "vitest";
import { fakeOperations, harness, OWNER_TOKEN, VIEWER_TOKEN } from "./test-harness.js";

it('routes immediate provider retry through the session catalog and requires controller access',async()=>{
 const calls:string[]=[];
 const h=await harness({operations:{sessions:{...fakeOperations(new Map()).sessions,
  async retryNow(sessionId){calls.push(sessionId);return {requested:true};}
 }}});
 const owner=await h.connect(OWNER_TOKEN),viewer=await h.connect(VIEWER_TOKEN);
 try {
  expect(await owner.client.request('session/retry-now',{sessionId:'s1'})).toEqual({requested:true});
  expect(calls).toEqual(['s1']);
  await expect(viewer.client.request('session/retry-now',{sessionId:'s1'})).rejects.toThrow();
  expect(calls).toEqual(['s1']);
  await expect(owner.client.request('session/retry-now',{})).rejects.toThrow();
 } finally { await owner.client.close();await viewer.client.close(); }
});

it('reports unavailable immediate retry support',async()=>{
 const h=await harness();const {client}=await h.connect(OWNER_TOKEN);
 try {
  await expect(client.request('session/retry-now',{sessionId:'s1'})).rejects.toThrow(/not offered/);
 } finally { await client.close(); }
});
