# Session snapshot memory validation

## Scope and candidate

- Tested candidate: `fix/session-memory-snapshots`, changes based on `ef1e4bac2`.
- Base main: `6b964bb3a45b83b310b9a530310ec5fe061dbc36` (ancestor of candidate).
- Windows x64; development Node 25.4.0 and installed Electron Node 24.20.0.
- No production process stopped, real transcript changed, or provider called.

Existing logs confirm repeated session-scoped V8 heap exhaustion after process
isolation. They do not contain allocation profiles sufficient to attribute every
exit to one source. Request lineage, captured requests and compaction boundaries
were confirmed to deep-clone image/text payloads repeatedly. Resumable delegates,
retained commands and extension state also legitimately prevent idle hibernation.

## Controlled comparison

The baseline uses `compaction-cache.ts` from `ef1e4bac2` and native structured
cloning for lineage/background snapshots. The candidate uses production capture,
summary planning and the new container-isolating snapshot helper. Both run in
disposable child processes with eight distinct JSON-decoded image strings
(22,369,632 bytes), 24 cycles and identical content assertions. Final snapshots
remain reachable during post-GC measurement. No provider is invoked.

Installed Electron Node 24.20.0 results:

| Measurement | Baseline | Candidate |
| --- | ---: | ---: |
| Sampled heap peak | 551,353,800 B | 40,745,388 B |
| Retained heap + external growth | 157,199,769 B | 635,953 B |
| Loop elapsed | 5,012 ms | 30 ms |
| Child heap limit | 768 MiB | 256 MiB |

These are synthetic snapshot measurements, not whole-app RSS or a live-provider
endurance result. Heap limits differ so the baseline can complete; the larger
baseline limit is not used by the candidate. Earlier baseline execution under
384 MiB exhausted its heap. Production request bytes, image data, reasoning and
tool schemas remain unchanged; mutable containers are independently cloned.

## Checks

- Runtime suite: 1,036 passed, one opt-in Windows host-command integration test
  skipped because `ASTERDESK_TEST_HOST_BINARY` was not supplied.
- Host-runtime suite: 112 passed, including real-stdio session crash isolation,
  idle lifecycle and no automatic prompt replay.
- Shared/runtime/agent-host/RACP/host-runtime TypeScript dependency builds passed.
- Runtime typecheck and sidecar bundle passed.
- Full runtime validation used four workers and a 20-second test timeout. The
  default five-second timeout expired during the existing sidecar lifecycle
  test's cold import, contaminating its following case. Both pass with the
  extended timeout, also verified independently. No production timeout changed.

## Remaining limits

No global memory admission budget, blob-backed image migration, or eviction of
resumable state is introduced. Full history and externally retained resources
can still grow. Per-minute, metadata-only memory samples now expose heap/RSS,
external allocation and retention counters without serializing transcript data.
Use them to correlate any recurrence before changing retention semantics. This
validation did not package or install the candidate; Git records its delivery.
