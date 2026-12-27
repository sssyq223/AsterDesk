# Versioned session expert bindings

Status: Accepted

A mutable plugin package must not silently change a conversation's identity.
Keep existing AsterDesk modes, plans and history. Bind a plugin ID, expert ID
and explicit version only while creating a local session. Resolve against the
live registry and validated package; never treat a stored identity as current
permission. If an old version disappears, report the upgrade candidate without
mutating history. Version labels identify declarations, not immutable code.

The host stores bounded JSON and logical file payloads alongside the binding
in SQLite rather than giving plugins session directories. This costs database
space but permits atomic fork copies, rollback and cascade cleanup without a
second filesystem lifecycle. Fork inherits current state, not point-in-time
state reconstructed from messages. Execution and any future state bridge must
recheck activation, grants and version before deriving the trusted scope.
Neither the plugin host nor renderer receives a generic state capability.
