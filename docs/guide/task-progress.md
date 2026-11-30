---
title: Task progress
description: Follow staged Agent work and resume an interrupted task.
---

# Task progress

For work with several stages, the Agent can keep a progress card above the
message input. The left side shows the current stage and completed-stage count;
the right side retains the changed-file summary. Hover or focus the progress
control to see every stage, or click to keep the list open. Press Escape or
click outside to close it.

A card belongs to a task, so it can stay across several messages. You can send
"continue" after stopping a response: the Agent receives the existing progress
and checks where execution stopped before proceeding. A stop, connection error
or reload does not mean the work succeeded or failed. Running/waiting status
comes from the app; stage completion comes from the Agent's explicit updates.
Permissions, questions and pending Plan approval show a waiting state for that
session. Waiting, stopped, interrupted and blocked labels remain visible on
narrow screens. Compaction and a later restart preserve the saved task identity.

When the Agent marks the task completed or cancelled, the input-area card
closes. Its recorded progress remains expandable in the conversation history.
A later independent task can have its own card. Simple questions may need no
progress card. Progress does not approve a plan or grant tool permissions.

Unreleased change: adds staged Agent progress, interruption recovery, and
compact task history. See the [runtime contract](/spec/03-runtime/21-task-progress)
for validation and persistence details.
