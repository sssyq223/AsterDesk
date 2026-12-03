# Group Chat Roundtable

A minimal AsterDesk plugin for one structured round of parallel Agent responses.
The current Agent acts as moderator and synthesizes the collected reports.
Participants do not message each other, and the plugin does not keep a shared
room or separate conversation history.

## Install

1. Open **Plugins** and choose **Load development plugin** from the header menu.
2. Select the `examples/plugins/group-chat` directory.
3. Grant the requested `desktop.control` permission. This is required to create
   participant sessions and read their results through AsterDesk's reviewed
   collaboration gateway.

## Use

Ask the Agent to convene a roundtable, for example:

> Get an architect, a security reviewer, and a product designer to assess this proposal.

The `group_chat_roundtable` tool starts 2–5 independent participants in parallel,
waits up to 45 seconds for their results, and returns each report to the current
Agent for synthesis. The default perspectives are `architect`, `skeptic`, and
`practitioner`. A participant that has not finished by the wait limit is
identified as pending; the plugin does not invent or fabricate its answer.

All participants inherit the source session's model. Named model selection,
free-form participant chat, persistent rooms, and automatic completion
notifications are outside this MVP.

## Permissions

- `agent.tool.register` registers the Agent tool.
- `desktop.control` uses the host-reviewed session collaboration operations.
