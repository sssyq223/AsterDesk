import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostProcess } from "@asterdesk/host-runtime";

test("ordinary assistant replies cross Host RPC as durable sidebar-only unread records", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const dataDir=await mkdtemp(join(process.env.PI_SCRATCH_DIR??tmpdir(),"assistant-unread-contract-"));
  const host=new HostProcess({binaryPath:process.env.ASTERDESK_PROFILE_TEST_HOST,dataDir,onStderr(){}});
  t.after(async()=>{await host.dispose();await rm(dataDir,{recursive:true,force:true});});
  await host.handshake();
  const sessionId=(await host.call("session.create")).session.id;
  await host.call("session.assistant.register",{sessionId});
  const {turnId}=await host.call("session.beginTurn",{sessionId});
  for(const [id,role,content] of [["question","user","A test question"],["reply","assistant","An offline answer"]]) {
    await host.call("session.appendMessage",{sessionId,turnId,message:{id,role,content,status:"complete",createdAt:new Date().toISOString()}});
  }
  await host.call("session.endTurn",{turnId,status:"completed"});
  const {notifications}=await host.call("notification.list",{unreadOnly:true});
  const row=notifications.find(item=>item.turnId===turnId);
  assert.ok(row);assert.equal(row.assistantReply,true);assert.equal(row.assistantReport,undefined);
  assert.doesNotMatch(JSON.stringify(row),/offline answer|test question/);
  await host.call("notification.markRead",{id:row.id});
  const after=await host.call("notification.list",{unreadOnly:true});
  assert.ok(after.notifications.every(item=>item.id!==row.id));
});

