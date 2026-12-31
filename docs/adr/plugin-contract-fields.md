# ADR: Optional plugin results and provider model declarations

- Status: Accepted
- Date: 2026-12-31

## Context

SDK-only fields lose model overrides during synchronization. Persisting resolved
labels alongside user settings leaves stale text after plugin deactivation.

## Decision

Keep existing APIs and grants. Resolve catalog text from the live authorized
manifest at list time. Rust retains optional model fields in existing model JSON;
the runtime maps flags only to the relevant adapter. Count binary bytes while
reading the stream and type the existing preview timestamp and context result.

## Consequences

Old rows require no backfill. An omitted override remains distinct from false.
Refreshing the list re-evaluates locale and grants without copying credentials,
adding permissions or introducing another authentication flow.
