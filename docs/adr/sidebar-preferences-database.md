# ADR: Sidebar preferences owned by the Host database

- Status: Recorded implementation decision; acceptance status was not stated in the original record.

## Context

Pins, retained project paths, project labels, ordering, archive visibility and
recent-project history were renderer localStorage records. A package/profile
change could preserve the conversation database while losing the user's sidebar.

## Decision

Persist these records in the existing Host-owned SQLite `kv` setting
`app / sidebar.preferences.v1`. The desktop uses dedicated
`sidebarPreferences.load` and `sidebarPreferences.save` RPCs through Main/preload.
The Host validates the document and serializes read/merge/write under AppState.
Session and project metadata patches replace individual entries, preserving
unrelated entries; explicit null removes an entry.

The first load seeds the setting from sanitized legacy renderer records only
when it does not exist. Once present, even an empty database value wins over
legacy state. Hydration precedes session decoration and project restoration.
LocalStorage remains a startup cache and a data-directory-scoped pending-write
outbox. Writes are serialized and retry after errors; acknowledgement clears the
outbox. Interrupted writes replay only for the same data directory.

## Consequences

Copying the application data directory preserves sidebar organization alongside
existing sessions. Conversation bodies and attachments retain their existing
storage; this change does not rewrite or duplicate them. Migrating only an EXE or
only Chromium localStorage is not a data backup. Existing installations require
one successful startup with their original renderer cache to seed legacy state.
Older applications do not update the new setting; switching back to an older
build and changing pins there is not a supported two-way synchronization path.
Different live windows are last-writer-wins for the same entry or list; unrelated
metadata entries are merged, but live cross-window UI synchronization is not added.
