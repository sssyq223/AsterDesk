# ADR: Host-rendered collaboration families in the sidebar

- Status: Recorded implementation decision, original approval status unstated

## Context

Existing independent chats already have creation links. Recent exchanges are
not a reliable index of those links, and loading a task summary for every row
would read unnecessary content. The sidebar also owns drag targets, selection,
menus and global pins, which need stable DOM anchors.

## Decision

Let plugins opt into the native presentation with a declaration, not a view
or a data callback. Rust projects local creator IDs from the existing ledger
in bounded batches. The renderer caches hits and misses for eligible IDs and
constructs families within each sorted history. All roots render without
pagination; family disclosure remains independent. A selection reveals its
ancestors before scrolling.

## Consequences

Old chats need no migration. Plugin code receives no extra data or authority.
A missing link leaves an ordinary row. Unlike a virtualized list, expanded
histories retain all root rows, so drag targets and focus remain usable. Initial
relation work still scales with eligible IDs; large expanded families can still
render many rows. Collapsing a project removes its rows without discarding the
underlying navigation list.
