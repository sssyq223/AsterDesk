import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {Host,resolveHostBinary} from "./e2e/host.mjs";

const dir=mkdtempSync(join(tmpdir(),"asterdesk-team-plan-"));
const project=join(dir,"project");mkdirSync(project);
const host=new Host(resolveHostBinary(),dir);
async function claim(delivery) {
 return (await host.call("session.beginTurn",{sessionId:delivery.targetSessionId,sessionMessageId:delivery.id})).turnId;
}
async function finish(sessionId,turnId,content) {
 await host.call("session.appendMessage",{sessionId,turnId,message:{
   id:randomUUID(),role:"assistant",content,createdAt:new Date().toISOString(),status:"complete"}});
 await host.call("session.endTurn",{turnId,status:"completed",createNotification:false});
 await host.call("session.collaboration.settle",{turnId});
}
try {
 await host.start(11);
 const {team}=await host.call("team.create",{title:"Plan handoff",projectPath:project});
 const leader=team.members[0].id;
 const pluginId="pi.session-orchestrator";
 await host.call("session.configure",{id:team.id,mode:"agent",permissionMode:"auto"});
 const invitationTurn=(await host.call("session.beginTurn",{sessionId:team.id})).turnId;
 const members=[];
 for(const name of ["Research","Review"]) {
   const created=await host.call("team.member.create",{pluginId,sourceSessionId:team.id,
     sourceTurnId:invitationTurn,name,role:name,instructions:"Wait for the shared plan.",idempotencyKey:name});
   members.push(created.member);
   await finish(created.member.sessionId,await claim(created.dispatch),"Ready for plan");
 }
 await host.call("session.endTurn",{turnId:invitationTurn,status:"completed",createNotification:false});
 await host.call("session.collaboration.settle",{turnId:invitationTurn});
 const {turnId}=await host.call("session.beginTurn",{sessionId:team.id});
 const input={pluginId,sourceSessionId:team.id,sourceTurnId:turnId,
  expectedVersion:0,idempotencyKey:"plan-1",plan:{goal:"Review evidence",acceptance:"One verified conclusion",leaderId:leader,tasks:[
   {id:"research",assigneeId:members[0].id,brief:"Write evidence",dependsOn:[]},
   {id:"review",assigneeId:members[1].id,brief:"Read upstream evidence",dependsOn:["research"]},
  ]}};
 const first=await host.call("team.plan.publish",input);
 const retry=await host.call("team.plan.publish",input);
 assert.equal(first.dispatches.length,2);
 assert.deepEqual(retry.dispatches.map(m=>m.id),first.dispatches.map(m=>m.id));
 const pending=await host.call("session.collaboration.pending",{});
 assert.equal(pending.messages.filter(m=>first.dispatches.some(d=>d.id===m.id)).length,2);
 const plan=(await host.call("team.plan.read",{sourceSessionId:members[0].sessionId})).current;
 assert.equal(plan.version,1);
 assert.ok(plan.markdown.includes("Depends on research"));
 const file=plan.artifacts.research+"/evidence.txt";
 const research=first.dispatches.find(m=>m.targetSessionId===members[0].sessionId);
 const review=first.dispatches.find(m=>m.targetSessionId===members[1].sessionId);
 assert.ok(research.content.includes(plan.markdown));
 assert.ok(review.content.includes(plan.markdown));
 // The downstream member acknowledges the plan and waits for the handoff.
 await finish(members[1].sessionId,await claim(review),"Waiting for research");
 const researchTurn=await claim(research);
 const written=await host.call("tools.execute",{sessionId:members[0].sessionId,turnId:researchTurn,
   toolCallId:randomUUID(),mode:"agent",toolName:"Write",args:{path:file,content:"Verified evidence"}});
 assert.equal(written.ok,true,JSON.stringify(written));
 const {dispatch:handoff}=await host.call("team.member.send",{pluginId,sourceSessionId:members[0].sessionId,
   sourceTurnId:researchTurn,targetMemberId:members[1].id,text:"Research complete. Read "+file,idempotencyKey:"handoff"});
 await finish(members[0].sessionId,researchTurn,"Research complete");
 assert.ok(handoff.content.includes(file));
 const reviewTurn=await claim(handoff);
 const read=await host.call("tools.execute",{sessionId:members[1].sessionId,turnId:reviewTurn,
   toolCallId:randomUUID(),mode:"agent",toolName:"Read",args:{path:file}});
 assert.equal(read.ok,true,JSON.stringify(read));
 assert.ok(JSON.stringify(read).includes("Verified evidence"),"the downstream member reads the upstream content");
 await finish(members[1].sessionId,reviewTurn,"Evidence checked");
 const updated=await host.call("team.plan.publish",{...input,expectedVersion:1,idempotencyKey:"plan-2",
   plan:{...input.plan,goal:"Review complete",tasks:input.plan.tasks.map(t=>({...t,state:"completed"}))}});
 assert.equal(updated.revision.version,2);
 const old=await host.call("team.plan.read",{sourceSessionId:team.id,version:1});
 assert.equal(old.current.plan.goal,"Review evidence");
 await host.call("session.endTurn",{turnId,status:"completed",createNotification:false});
 console.log("PASS E2E-TEAM-plan — atomic publication, replay, member handoff, shared artifacts, replacement and history");
} finally {
 await host.stop();
 rmSync(dir,{recursive:true,force:true});
}
