import {expect,it} from "vitest";
import {defaultTeamDiscussionGuidance} from "./team-discussion-policy.js";
const leader={teamId:"team",memberId:"leader",name:"Leader",role:"Lead",instructions:"",depth:0,members:[{id:"leader",name:"Leader",role:"Lead",depth:0}]};
it("new human team questions request complementary members and bounded final summaries",()=>{
 const text=defaultTeamDiscussionGuidance(leader,false);
 expect(text).toContain("create two complementary scoped roles");expect(text).toContain("Reuse suitable existing members");expect(text).toContain("120 Unicode characters");expect(text).toContain("explicit request for a direct Leader-only answer");
});
it("completion and tracked execution do not start another invitation cycle",()=>{
 const completion=defaultTeamDiscussionGuidance(leader,true);
 expect(completion).toContain("do not invite members");
 expect(completion).toContain("analysis-only requests");
 expect(completion).toContain("complete structured plan");
 expect(completion).toContain("starts the work automatically");
 expect(defaultTeamDiscussionGuidance({...leader,depth:1},false)).toBe("");
 expect(defaultTeamDiscussionGuidance({...leader,addressedSummary:true},true)).toBe("");
 expect(defaultTeamDiscussionGuidance({...leader,taskExecution:{runId:"r",executionId:"e",taskId:"A",planVersion:1}},false)).toBe("");
});
