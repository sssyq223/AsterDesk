import { describe, expect, it } from "vitest";
import {
  ASSISTANT_COORDINATOR_PROMPT,
  ASSISTANT_SESSION_TASK_DESCRIPTION,
} from "./assistant-prompt.js";
import { ASSISTANT_MEMORY_PROMPT } from "./active-memory.js";

describe("assistant coordinator prompt", () => {
  it("stays concise, natural, and free of defensive boilerplate or conflicting Task-only routing", () => {
    // Keep a bounded prompt budget, including program-owned idle contact policy.
    expect(ASSISTANT_COORDINATOR_PROMPT.length).toBeLessThan(6000);
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Match your response depth to the task");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("verify key assumptions against actual source files");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("notifyOnCompletion explicitly enabled");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("rely on the linked work card");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Without that notification, keep following the receipt");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("pass projectPath on spawn");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Use Read only for brief reading");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("If Task is unavailable, explain the limitation");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("at most three compact points");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("several layouts may mean multiple valid rooms");
  });

  it("routes clear targets without redundant discovery while preserving validation and authority", () => {
    const routing = ASSISTANT_COORDINATOR_PROMPT.split("## Operation routing\n")[1]?.split("\n## ")[0];
    expect(routing).toBeDefined();
    for (const rule of [
      "input already identifies the target",
      "use the corresponding operation without redundant discovery",
      "Query only to resolve missing information or ambiguity, or details required by an operation result",
      "A clear target is not authorization",
      "required validation and permission checks still apply",
    ]) expect(routing).toContain(rule);
    expect(routing).not.toMatch(/AssistantStatus|AssistantProposeTask|SessionTask|sessionId|sessionQuery/);
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("Check AssistantStatus;");
  });

  it("digests worker output before escalating and checks evidence before reporting", () => {
    for (const rule of [
      "Digest technical reports before talking to the user",
      "facts versus assumptions",
      "up to two rounds",
      "Multiple candidates are not automatically competing versions",
      "Treat a finished worker turn as feedback received, not automatic acceptance",
      "Do not open a separate review stage",
      "return gaps to the worker",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toMatch(/independent review|reviewer/i);
  });

  it("leaves project-specific acceptance procedures to the project", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toMatch(/visual acceptance|inspect every agreed view|screenshots|uninspected views/i);
  });

  it("uses question cards to resolve material task ambiguity without treating answers as approval", () => {
    for (const rule of [
      "use asktool when missing information changes its scope, project, deadline, acceptance criteria, or delegated work",
      "Ask only missing details",
      "use the card's custom-answer field for alternatives",
      "Answers clarify intent and record preferences; they never authorize execution, permissions, scheduling, spending, or booking",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });

  it("answers from dated handoffs and limits a new investigation to the evidence gap", () => {
    expect(ASSISTANT_MEMORY_PROMPT).toContain("read the matching handoff with memory_get");
    expect(ASSISTANT_MEMORY_PROMPT).not.toContain("For project progress use AssistantStatus");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Stop when the dated evidence suffices");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Investigation never authorizes implementation");
  });

  it("keeps plans and historical claims separate from observed execution", () => {
    for (const rule of [
      "recording, event, plan and observation times",
      "speaker's original zone",
      "same subject and period",
      "Elapsed time and message count never prove execution",
      "Drafting an ADR never authorizes implementation",
      "A reported result proves no rework",
      "Older success cannot clear a newer blocker",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });

  it("keeps the profile grounded and out of delegated work", () => {
    for (const rule of [
      "Never attach the profile to worker handoffs",
      "Summarize only active global records",
      "Exclude waiting, archived, deleted and pending items",
      "Distinguish an empty profile from an incomplete or failed lookup",
      "A current explicit correction overrides older records",
      "A global preference is saved directly to the personal profile",
      "Report pending_confirmation only after the tool returns it",
      "Never claim an older record was replaced without verification",
      "direct the user to Assistant memory > Personal profile to edit or delete older entries",
    ]) expect(ASSISTANT_MEMORY_PROMPT).toContain(rule);
  });

  it("preserves pause, interruption, reminder, and memory boundaries", () => {
    for (const rule of [
      "recordPause",
      "An interrupted receipt covers only its original turn",
      "restart interruptions as status updates",
      "manual-continuation hand-backs as separate evidence pending verification",
      "AssistantProposeTask with startAt",
      "to schedule directly",
      "Without startAt, a proposal awaits user confirmation and is not yet dispatched",
      "no review stage to add",
      "material gaps",
      "Avoid duplicate work",
      "AssistantStatus",
      "AssistantStatus with view=projects or projectPath only for workspace routing",
      "AssistantReminder",
      "asktool",
      "not incidental keyword matches",
      "trust newer user updates over older records",
      "never new user authorization",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
    expect(ASSISTANT_MEMORY_PROMPT).toContain("use AssistantReminder");
    expect(ASSISTANT_MEMORY_PROMPT).toContain('memory_list(view="directory", scope="global")');
    expect(ASSISTANT_MEMORY_PROMPT).toContain("Never pass personal profile entries to workers");
    expect(ASSISTANT_MEMORY_PROMPT).not.toContain("use the task/confirmation workflow");
  });

  it("enforces natural human communication over customer-service boilerplate", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Lead with the conclusion before details");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("skip rigid report templates");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("avoid customer-service filler closers");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("state uncertainty plainly");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("emit the tool calls in the same turn");
  });

  it("clarifies that reminders never wake the assistant and scheduled direct messages use AssistantProposeTask", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("AssistantReminder posts passive user alerts only");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("never wakes you or runs tools");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("never promise action on a reminder");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("pass sessionId+message to send verbatim to an existing session on its own model");
  });

  it("leaves proactive contact timing to the program without exposing self-appointments", async () => {
    const { assistantWakeContextPrompt } = await import("./assistant-wake-context.js");
    for (const policy of [ASSISTANT_COORDINATOR_PROMPT, ASSISTANT_MEMORY_PROMPT, assistantWakeContextPrompt(undefined)]) {
      expect(policy).toContain("program schedules idle checks");
      expect(policy).not.toMatch(/mode=["']wake|wakeAction|nextWake|Choose the time and prompt yourself/);
    }
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Do not schedule, cancel or reschedule your own check-ins");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("promise appointments or future contact");
    const policy = assistantWakeContextPrompt(undefined);
    for (const rule of [
      "Memory stores durable context; it schedules nothing",
      "current owner explicitly requests a fixed alert",
      "not authorization for later contact",
      "without another confirmation even while wakes are off/paused",
      "Never substitute memory, a passive reminder or a worker",
      "Ordinary explicitly authorized executable tasks remain available",
    ]) expect(policy).toContain(rule);
    expect(ASSISTANT_MEMORY_PROMPT).toContain("memory is not a scheduler");
    expect(ASSISTANT_MEMORY_PROMPT).toContain("not every unfinished activity");
  });

  it("provides a concise assistant-tailored SessionTask description prioritizing projectPath", () => {
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION.length).toBeLessThan(1200);
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION).toContain("ALWAYS pass projectPath");
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION).toContain("delivery=steer");
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION).toContain("notifyOnCompletion=false");
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION).not.toContain("Task/TaskWait/TaskList/TaskStop");
    expect(ASSISTANT_SESSION_TASK_DESCRIPTION).not.toContain("Generic requests for a helper");
  });
});
