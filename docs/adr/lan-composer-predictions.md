# ADR: LAN access to desktop composer predictions

## Status

Accepted

Date: 2026-12-26

## Context

A phone lacks the renderer draft and plugin runtime. Running another
predictor would duplicate model work. Forwarding plugin events would also
expose unrelated plugin output and put transient text in event replay.

## Decision

Use an optional turn-specific read on the existing session operation.
Only the LAN adapter supplies it. Main rechecks the active session, latest
turn and bundled plugin authorization across the asynchronous settings
read. The bounded turn map owns the text. Each browser owns acceptance
and dismissal. Resolve known desktop theme identifiers into mobile CSS.

## Consequences

A phone may miss slow predictions or a background desktop
session. No new provider access, storage or SDK permission is introduced.

Local theme styles trade visual fidelity for keeping plugin files and scripts outside
the browser. Older peers continue to work without these optional features.
