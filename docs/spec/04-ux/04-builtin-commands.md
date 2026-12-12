# 04. Builtin Commands

## 1. Goal

Define the six first-party command palette entries available without plugins.
Plan and Goal also have short mode commands in the composer `/` menu; Agent
remains a palette action without a slash alias.

Shortcut: **Cmd/Ctrl + Shift + P** (D014)

## 2. Command ID convention

```text
builtin.<domain>.<action>
```

## 3. Core builtin catalog

The builtin registry intentionally contains exactly these six commands. Plugin
commands extend the searchable command list dynamically; app navigation,
project management, settings, plugin management, and diagnostics are not
builtin command contracts.

| id | title | keywords | category | risk | behavior |
|---|---|---|---|---|---|
| `builtin.session.fast` | Toggle Fast mode | fast, priority, service tier | Session | explicit opt-in | toggle per-session priority tier only for an allowed Responses model |
| `builtin.session.new` | New Task | new, chat, task | Session | low | reuse the latest empty session in the current group or create a durable empty session, then focus the composer |
| `builtin.agent.compact` | Compact Conversation Context | compact, context, tokens | Session | low | create a model-context checkpoint for the idle active session |
| `builtin.mode.agent` | Switch to Agent | mode, agent | Session | low | set the idle session mode to Agent |
| `builtin.mode.plan` | Switch to Plan | mode, plan, planning | Session | low | set the idle session mode to Plan |
| `builtin.mode.goal` | Switch to Goal | mode, goal, objective, autonomous | Session | low | set the idle session mode to Goal |

## 4. Visibility and execution rules

- The six IDs are the complete first-party registry. Removed IDs are not
  palette results and are not renderer dispatch cases; plugin commands remain
  independently discoverable.
- `New Task` uses the current project or temporary group. It selects the
  group's most recent empty session when present; otherwise it reveals the
  empty home on the first frame and creates the durable empty session. The
  action is idempotent within a group.
- `Compact Conversation Context` is available while the active session is idle;
  an active turn or checkpoint remains busy according to the existing compaction
  contract.
- Mode commands use the same active-session configuration path as the Composer
  Agent/Plan/Goal chip. They update an idle session immediately. With no active
  session, they configure only the current draft, preserving model choices and
  global defaults. A running session queues configuration for its next turn;
  pending approval still blocks prompt admission.
- `SubmitPlan` and `SubmitGoal` are model tools, not palette commands. There is
  no Chat mode or request-changes alias.
- The former app/project/settings/plugin/log commands remain available through
  their dedicated surfaces where applicable, but are not part of the command
  palette or the composer builtin namespace.

## 5. Execution results

Commands return:

```ts
type CommandExecutionResult =
  | { ok: true; navigation?: string; message?: string }
  | { ok: false; error: AppError }
```

## 6. Acceptance

1. The builtin registry contains exactly six unique, prefixed IDs.
2. Palette search matches each title and keyword set.
3. Mode switch commands update the idle session mode immediately; Plan, Goal,
   and Agent refer to the same pi Agent.
4. Compact works while idle and returns `AGENT_BUSY` during an active
   turn/checkpoint.
5. Removed IDs and the legacy `newChat`, `openProject`, and `openSettings`
   dispatch aliases do not appear in the registry or renderer switch.

## 7. Composer slash aliases (D123, ADR 0024, ADR 0106)

Builtin commands surface in the composer `/` menu through short aliases defined
in the same registry that feeds palette search
(`electron/main/builtin-commands.ts`); execution reuses the renderer switch.

| alias | palette id |
|---|---|
| `/fast` | `builtin.session.fast` |
| `/new` | `builtin.session.new` |
| `/compact` | `builtin.agent.compact` |
| `/plan` | `builtin.mode.plan` |
| `/goal` | `builtin.mode.goal` |

Aliases share one namespace with template and plugin command names; builtin
aliases win collisions, then project templates, then user templates, then
plugin commands. Selecting an alias inserts `/alias `; sending `/new` or
`/compact` alone executes locally without creating an empty prompt. The
Plan/Goal aliases also support a prompt body: `/plan <prompt>` or `/goal <prompt>`
switches the idle session (or current home draft) and sends `<prompt>` through
the normal prompt path. A mode alias without a body remains a local switch.
The submitted draft clears before asynchronous configuration/send; failed
admission restores it, and successful admission never erases newer typing.
The prompt body is the visible user turn. The Goal bar appears during goal
negotiation, then shows pending approval or approved execution as applicable;
it does not imply approval or bypass the permission policy. `/agent-mode`,
`/plan-mode`, and `/goal-mode` are no longer builtin slash aliases. Former builtin aliases are no longer resolved and are
handled as ordinary unknown slash text unless supplied by another command
source.

## 8. Composer skill entries

Active built-in, plugin, and user-owned Skills also surface in the composer `/`
menu. They use the exact Skill id as the slash name, show the Skill's display
name and description, and form a separate **Skills** group after extension
commands. This group is always last; a Skill never shadows a command or
template with the same name.

Selecting a Skill inserts `/<skill-id> `. Sending `/<skill-id>` with optional
prompt text keeps that typed form as the visible transcript chip and asks the
model to call the existing `Skill` tool with the validated id before answering.
Only Skills active for the current project are listed or accepted, so project
scope and plugin activation remain enforced at send time. If the Skill is no
longer active, the text follows the normal unknown-slash prompt path.

## 9. Ideographic comma opens the slash menu (D405)

A Chinese IME produces `、` (U+3001) where the ASCII `/` is meant, so reaching
the menu otherwise means switching input methods mid-sentence. When the composer
is empty, a committed `、` as its first character is rewritten to `/` before
trigger detection runs, and the ordinary slash menu opens with the same
insertion, filtering, and send behavior described above.

Only the first character of an empty draft is rewritten. A `、` anywhere else in
the draft is ordinary punctuation and is never touched, and the alias has no
effect on the `@` file menu.

## 10. `/fast`

`/fast` runs locally without a model prompt. It toggles only the current session
or new-task draft after model-level opt-in; unsupported wires, missing permission
and remote sessions show a localized refusal. Activation warns about higher
price or plan consumption. Composer displays Fast while both gates hold. See
provider/model §21 and ADR `openai-fast-mode` for scope and persistence.
