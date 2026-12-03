# Task Progress

This application-shipped capability exposes `UpdateProgress`, task-start and
recovery guidance, and native progress cards in root Agent sessions. It is
initially enabled to preserve existing behavior. Use Plugins to turn it off or
limit it to selected projects; model selection never changes the switch.

Turning it off removes the tool and guidance from running sessions and hides
current cards and terminal progress history. A model request already in flight
cannot be recalled, but a saved tool reference cannot write after revocation.
Receipts and compaction metadata are retained. Turning it back on restores
unfinished work and the existing history without creating another task.

Plan, Goal, delegates and the personal assistant retain their existing tool
limits. Only the bundled registry record grants this capability. This plugin
requests no permissions, registers no replacement tool, and changes no SDK API.
