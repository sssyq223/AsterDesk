import {describe,expect,it} from "vitest";
import {projectMobileActivityParts,type ActivityMessage} from "../browser/activity-parts.js";

const thought=(id:string,status="complete",text=""):ActivityMessage=>({id,role:"assistant",thinking:id,text,status});
const tool=(id:string):ActivityMessage=>({id,role:"tool"});
const body=(id:string):ActivityMessage=>({id,role:"assistant",text:id});

describe("mobile thinking activity projection",()=>{
 it("groups tools across thought rows in chronological order",()=>{
  const parts=projectMobileActivityParts([tool("read"),thought("one"),tool("write"),thought("two"),tool("bash")],false);
  expect(parts).toHaveLength(1);expect(parts[0].kind).toBe("activity");
  if(parts[0].kind!=="activity")throw Error("Expected activity");
  expect(parts[0].items.map(item=>[item.kind,item.message.id])).toEqual([["tool","read"],["thinking","one"],["tool","write"],["thinking","two"],["tool","bash"]]);
  expect(parts[0].liveThought).toBeUndefined();
 });
 it("keeps bodies as group boundaries and moves same-message thoughts before the body",()=>{
  const parts=projectMobileActivityParts([tool("read"),thought("mixed","streaming","ANSWER"),tool("write")],true);
  expect(parts.map(part=>part.kind)).toEqual(["activity","message","activity"]);
  expect(parts.filter(part=>part.kind==="activity").map(part=>part.liveThought)).toEqual([undefined,undefined]);
 });
 it("previews only the newest live thought in the latest active run",()=>{
  const latest=thought("new","streaming");
  const parts=projectMobileActivityParts([thought("old","streaming"),tool("read"),latest],true);
  expect(parts).toHaveLength(1);
  if(parts[0].kind!=="activity")throw Error("Expected activity");
  expect(parts[0].liveThought).toBe(latest);
 });
 it.each([false,true])("does not replay completed thoughts (active=%s)",active=>{
  const parts=projectMobileActivityParts([tool("read"),thought("saved")],active);
  if(parts[0].kind!=="activity")throw Error("Expected activity");
  expect(parts[0].liveThought).toBeUndefined();
 });
 it("stops previews at a newer tool, a body, or turn completion",()=>{
  for(const messages of [[thought("old","streaming"),tool("read")],[thought("old","streaming"),body("answer")]]){
   expect(projectMobileActivityParts(messages,true).filter(part=>part.kind==="activity").every(part=>!part.liveThought)).toBe(true);
  }
  const parts=projectMobileActivityParts([thought("old","streaming")],false);
  expect(parts[0].kind==="activity"&&parts[0].liveThought).toBeUndefined();
 });
 it("empty frames do not split an activity or remove a live preview",()=>{
  const live=thought("live","streaming");
  const parts=projectMobileActivityParts([tool("read"),live,{id:"empty",role:"assistant",status:"streaming",text:""}],true);
  expect(parts).toHaveLength(1);expect(parts[0].kind==="activity"&&parts[0].liveThought).toBe(live);
 });
 it("preserves attachments as visible bodies and never mutates archived data",()=>{
  const messages=[Object.freeze(tool("read")),Object.freeze(thought("saved")),Object.freeze({id:"attachment",role:"assistant",attachments:[{}]})];
  const parts=projectMobileActivityParts(messages,true);
  expect(parts.map(part=>part.kind)).toEqual(["activity","message"]);
  expect(messages[1].thinking).toBe("saved");
 });
});
