import { describe, expect, it } from "vitest";
import {
  ASSISTANT_COORDINATOR_PROMPT,
  ASSISTANT_SESSION_TASK_DESCRIPTION,
} from "./assistant-prompt.js";
import { ASSISTANT_MEMORY_PROMPT } from "./active-memory.js";

describe("assistant coordinator prompt", () => {
  it("stays concise, natural, and free of defensive boilerplate or conflicting Task-only routing", () => {
    // Keep a bounded prompt budget, including selective wake initiative.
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

  it("routes contextual wake and cancel through one opt-in scheduler", () => {
    for (const rule of ['mode="wake"', 'wakeAction="cancel"', 'wakeAction="pause"',
      "current model", "separate paid-model opt-in", "latest context", "succeed silently",
      "Unrelated messages do not cancel appointments", "chat cannot undo manual pause"])
      expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });
  it("requires an independent initiative assessment and same-turn scheduling when useful", () => {
    for (const rule of [
      "Every owner turn, assess",
      "concrete unfinished activity",
      "valuable later decision time",
      "no suitable pending wake",
      "An explicit scheduling request is not required",
      "BEFORE the final reply",
      "without requesting another confirmation",
      "Choose the time and prompt yourself",
      "latest context and stay silent if resolved",
      "Never promise a later check-in without a successful scheduling receipt",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });

  it("distinguishes ongoing support from routine plans without a mechanical schedule", () => {
    for (const rule of [
      "only after native paid opt-in and while not paused",
      "started sorting the desktop halfway, resting, tends to give up",
      "might tidy someday", "dinner noodles", "finished",
      "A plain plan is discretionary",
      "no mechanical schedule",
      "Do not replace a pending wake merely because the topic changed",
      "Do not ask about scheduling after every message",
      "does not authorize workers, file access or other actions",
      "manual pause/off",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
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
