import {expect,it} from "vitest";
import {teamTaskRoleContextBlock,isRecoverableTeamMilestoneError} from "./team-task-role-context.js";

it("guides a reused Leader through an admitted intermediate join rather than acknowledging one source",()=>{
 const prompt=teamTaskRoleContextBlock({teamId:"team",memberId:"leader",name:"Leader",role:"Lead",depth:0,instructions:"Follow the user",taskExecution:{runId:"run",executionId:"join-2",taskId:"J",planVersion:2},discussion:"A completed; waiting for B/C"});
 expect(prompt).toContain('"executionId":"join-2"');
 expect(prompt).toContain("readTeamPlan");expect(prompt).toContain("handoffTeamTask");
 expect(prompt).toContain("represents the admitted join");
 expect(prompt).not.toContain("A completed; waiting for B/C");
 expect(prompt).toContain("terminal Leader task");
});

it("only milestone INVALID_ARGUMENT errors allow correction within the current turn",()=>{
 expect(isRecoverableTeamMilestoneError("finishTeamTask",{isError:true,details:{error:"INVALID_ARGUMENT: artifact reference"}})).toBe(true);
 for(const code of ["PERMISSION_DENIED","ABORTED","CONFLICT","LIMIT_EXCEEDED"])expect(isRecoverableTeamMilestoneError("finishTeamTask",{isError:true,details:{error:code+": denied"}})).toBe(false);
 expect(isRecoverableTeamMilestoneError("sendTeamMessage",{isError:true,details:{error:"INVALID_ARGUMENT: invalid target"}})).toBe(false);
 expect(isRecoverableTeamMilestoneError("finishTeamTask",{content:[{text:"INVALID_ARGUMENT: copied text"}]})).toBe(false);
});
