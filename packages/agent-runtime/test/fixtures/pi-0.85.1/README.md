# Pi 0.85.1 compatibility baseline

Captured offline at ba52bdd91886f6ead88e4a2bd275c8eb43122db9 with the locked
AsterDesk patches. All input is synthetic. Keep these files immutable across
upgrades. Capture future versions under separate directories.

| File | Capture boundary |
| --- | --- |
| signed.json | Serialized runtime rows after a signed response and a failed TaskList call |
| search.json | Anthropic hosted search and signed thinking encoded by the replay codec |
| child.json | Task receipt and child rows from a mocked SSE response |
| host.json | session.appendCompaction payload from manual assistant reconciliation with a rejected profile update |
| checkpoint.json | Session-context selector fixture after active-turn repair, including image and tool evidence |
| native.jsonl | Synthetic v3 tree after a real AgentSession append with an offline model. Only the temporary cwd became PROJECT_ROOT. |

From packages/agent-runtime after building shared, run:

    pnpm exec vitest run src/provider-replay-runtime.test.ts src/session-context.test.ts src/native-pi-session.test.ts src/attachment-history.test.ts src/image-history-request.test.ts src/context-compaction-lifecycle.test.ts src/assistant-provider-replay.test.ts src/compaction-tail.test.ts

The runtime rows represent the host boundary. They do not exercise SQLite or
the Rust transcript writer. The manual checkpoint preserves a bounded 16,000
character excerpt of a 62,000 character message. Verify the full transcript
separately. Pre-compaction usage is removed from the model context only.

## Upgrade and rollback rehearsal

1. Use disposable profiles and synthetic data. Stop Desktop, sidecars and Pi
   writers before copying. Resolve the actual ASTERDESK_DATA_DIR override or
   packaged ~/.asterdesk or development ~/.asterdesk-dev root. Include the
   entire root with pi.sqlite and any WAL/SHM files, sessions including
   revisions, attachments and settings. Include the configured native session
   root (default ~/.pi/agent/sessions), Desktop userData and any external
   attachment roots separately. Protect backups as private data. Keep them
   outside source control and preserve OS credential storage boundaries.
2. Record relative paths, sizes and SHA-256 digests offline. Verify an
   isolated restore against the manifest before starting either build.
   Keep the original snapshot offline. Never point a test at a live profile.
3. In the old build create a conversation, attach a file, run tools and
   compact. Open a copy with the candidate, continue, run tools, compact,
   restart and resume. Check message order, full original text, attachment
   bytes, revisions, tool pairing and active branch. Compare native byte
   prefixes after append and complete hashes after read-only operations.
4. With all writers stopped, copy both candidate-created and candidate-
   extended profiles. Open each copy with the old build. Block rollout on
   missing data, unexpected rewrites, unreadable rows or lease violations.
   Preserve post-upgrade writes separately before rollback. Restore to a
   fresh root and reconcile new turns before switching profiles.
