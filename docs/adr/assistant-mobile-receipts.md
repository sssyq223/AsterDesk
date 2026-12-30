# ADR: Mobile assistant receipt projection

- Status: Accepted for the paired owner interface

## Context

A worker session can receive more than one assignment. Its current state
cannot establish the outcome of an earlier assignment. A full collaboration
summary also carries unrelated conversation text. Reusing the existing
owner-only assistant snapshot route lets the phone request a small set of
specific receipts without subscribing to other transcripts.

## Decision

The optional chat projection uses the existing Host collaboration lookup.
Desktop checks the source assistant and plugin and omits callback messages.
The phone matches both the receipt and the target before enabling navigation.
It uses the existing proposal commands and keeps task acceptance separate
from worker completion. The original empty request stays compatible.

## Consequences

This costs a serial lookup per requested receipt. Batches are bounded and
foreground polling skips settled receipts until a refresh. Older hosts can
reject the optional request. The task page and ordinary chat remain usable.
