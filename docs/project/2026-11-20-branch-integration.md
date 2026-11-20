# Git repository UI branch integration

## Scope

Target: `feat/git-repo-ui`, starting at `3e40418ea`.

Integrated branch tips:

| Branch | Tip | Included dependency |
| --- | --- | --- |
| `fix/session-memory-snapshots` | `274a8d7ed` | `fix/system-proxy-provider` |
| `feat/cua-tune` | `38bae77a1` | CUA geometry, lifecycle and pointer changes |
| `fix/browser-new-tab` | `2ed4f5e92` | Browser session isolation and bounded automation |
| `fix/windows-notifications` | `3765e661e` | Native delivery and responsive inbox |
| `refactor/mobile-shared-transcript` | `195f8cebf` | `feat/mobile-remote-tabs` |

These contain 25 distinct commits beyond the starting target. Agent-memory was
already an ancestor. Historical/backup branches and untracked local documents
were not incorporated. No production process was stopped, profile migrated,
desktop shortcut changed, or release package produced.

## Conflict and integration decisions

- Preserve all runtime, browser and mobile acceptance additions in the E2E plan.
- Retain Main-owned notification delivery and the CUA timeout-release fix.
  Acknowledged native objects stay alive for activation; unconfirmed objects
  leave the retained set on timeout. Move the lifetime test to the new service.
- Express appearance-color application against the DOM operations it actually
  uses. Both real elements and the existing bounded test double satisfy this
  contract; presentation behavior is unchanged.
- Load the shared ESM color module correctly in the browser test's CommonJS
  source adapter. Wire the real BrowserActivity into the work-panel fixture.

The integrated merge is `823be6b4b`; the final integration-fix commit containing
this report adds the DOM contract and two test-adapter corrections above.

## Validation

| Check | Result |
| --- | --- |
| Frozen offline dependency installation | Passed |
| Desktop dependency builds | Passed |
| Desktop typecheck and renderer/main/preload build | Passed |
| Remote-web typecheck, including browser sources | Passed |
| Shared package | 950 passed |
| Targeted runtime, proxy, compaction and subagent tests | 216 passed |
| Remote-web | 66 passed |
| Host session worker isolation | 14 passed |
| Targeted CUA capture, cursor and lifecycle tests | 114 passed |
| Changed desktop test files | 274 passed, 30 failed, 1 platform skip |
| Isolated Electron browser automation | 11 scenarios passed |
| Isolated system proxy end-to-end | Passed |
| Isolated inbox refresh interaction | 5 scenarios passed |

Desktop validation runs from `apps/desktop`, as some browser fixtures resolve
production paths relative to that package. The 30 remaining failures are all
also reproduced on the pre-integration notification branch `3765e661e`.
That baseline comparison had 31 failures; the browser tab migration failure
is resolved by the integrated browser branch. There are no newly failing test
names after correcting the two integration adapters.

Remaining baseline failures concern source/style expectations in active-turn
feedback, transcript readability, context chips, scroll/follow behavior, run
rows, and window-control placement. The desktop suite is therefore not fully
green; these are not counted as passing or silently disabled. Live-provider
endurance, packaged Windows notification appearance/audio, and broad native
computer-use UI acceptance were not rerun for this merge.
