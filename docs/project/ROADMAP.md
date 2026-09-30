# AsterDesk Roadmap

This is the active roadmap for the AsterDesk product line. Development started
from the `v0.15.1-custom.5` PI-derived baseline. The first AsterDesk release
candidate is `0.16.0`; feature work is reviewed before a release tag is cut.

## How to use this file

Each feature has one dossier under `docs/project/features/`. The dossier is
the working agreement for the feature: behavior, boundaries, implementation
steps, tests, and release notes. The status moves through:

`Proposed` -> `Ready` -> `In Progress` -> `Review` -> `Verified` -> `Merged` -> `Released`

The maintainer does not need to memorize the codebase. For each feature,
review the dossier's current status and acceptance checklist. The maintainer
will keep the checklist and links up to date as implementation proceeds.

## Planned order

| ID | Feature | Status | Depends on |
| --- | --- | --- | --- |
| F001 | Asynchronous context compaction | Review | Existing runtime compaction |
| F002 | Long-term user memory | Proposed | F001 state and persistence boundaries |
| F003 | SideAsk message branches | Review | Existing session fork and F001 context snapshots |
| F004 | Multi-agent roundtable | Proposed | F003 branch isolation and runtime orchestration |
| F005 | Context reduction and memory decay | Review | F001 durable checkpoints |
| F006 | Mobile/LAN and remote control | Proposed | Security review and stable session API |
| F007 | Repository, CUA, and release hardening | Ongoing | All feature work |

F001 and F005 share the same context-management foundation. F001 starts with
the safe concurrency change: prepare a checkpoint in the background while the
current turn keeps running, then install it only at a safe continuation
boundary. F005 follows with more aggressive request-time reduction and
bounded memory decay after the concurrency behavior is proven.

## Delivery rule

Do not change the product version or create a release tag at the start of a
feature. Use the existing baseline while the feature is being developed. A
new version is chosen only after the feature's acceptance checklist passes,
the release notes are written, and the user has reviewed the result.

## Current release candidate

- Product: AsterDesk
- Source baseline: `v0.15.1-custom.5`
- Candidate version: `0.16.0`
- Candidate branch: `release/0.16.0`
- Candidate checkout: `D:\AsterDesk`
- Current focus: validate [`F001 asynchronous context compaction`](features/F001-async-context-compaction.md), [`F003 SideAsk message branches`](features/F003-sideask-message-branches.md), and [`F005 context reduction and memory decay`](features/F005-context-reduction-memory-decay.md) together before tagging `v0.16.0`.
