# Natural follow-ups (historical, retired)

Status: Retired by schema v49 on January 1, 2027. This page records the former
rule-based A2 feature; it is not an enablement or delivery acceptance guide.
Installed builds that predate retirement remain separate from this candidate.

The former feature recognized a closed vocabulary of low-risk owner plans and
sent a fixed question without a model. Its parser, idle processing and sender
are retired. The native compatibility surface stays disabled: snapshot reads
return no active items or next check, enabling is rejected, and explicit disable
still uses the existing compare-and-swap revision. Complete/cancel actions are
rejected as retired. A direct legacy Host tick returns no messages and does not
extract, schedule or deliver work.

## Non-destructive retirement

- Schema v49 backs up v48 storage before revoking legacy consent, cancelling
  waiting items and deleting processing cursors. Changed authorization/item
  revisions advance; repeated reads and restarts do not advance them again.
- Previously asked questions and transcript bytes remain. Trusted owner inputs,
  proposal/checkpoint receipts, source evidence, delivery records and durable
  budget history are retained; retirement does not erase conversation history.
- Legacy consent does **not** authorize paid model requests and is never
  converted into scheduled-wake consent. Ordinary tasks, passive reminders and
  reminder check-ins are separate features.

For the replacement feature and its separate cost confirmation, scope and
acceptance instructions, see
[Assistant scheduled wake testing](../../assistant-scheduled-wake-testing.md).
See also the [historical ADR](../../adr/assistant-natural-follow-ups.md) and
[retirement storage contract](../../spec/03-runtime/04-data-storage.md#non-destructive-natural-follow-up-retirement-schema-v49).

## Isolated retirement regression check

From the candidate worktree, prepare the shared and host-runtime JavaScript
build outputs and an explicit exact-candidate Host binary, then run:

```powershell
$env:ASTERDESK_HOST_BIN = '<absolute path to the candidate Host binary>'
node scripts/e2e-natural-follow-ups.mjs
```

The script requires Node.js and Python's standard-library SQLite support. It
starts only its own real Host process with disposable synthetic data under
`PI_SCRATCH_DIR` (or the OS temporary directory), and removes it on completion.
It does not launch or attach to Desktop, use user data, call a provider/channel,
or change the system clock.

Coverage includes default/snapshot off; rejection of both public enable paths;
revision-checked disable, including obsolete enabled consent; inert tick and
blocked input/cursor/checkpoint processing; no new transcript questions; direct
tick retirement of obsolete pending state; and v48-to-v49 backup/migration with
history retained across repeated restarts. SQLite fixture edits and inspection
occur only while its isolated Host is stopped. The migration fixture uses the
candidate schema stamped v48; it is not an old installed binary compatibility
run. Actual execution results must be reported separately from these instructions.
