# ADR: Session artifacts belong to the local session, not to the plugin

- Status: Accepted

## Context

A path cannot identify which version a command delivered. A background job
can finish after the user switches conversations. Scanning a workspace or
inferring files from shell output could collect unrelated inputs.

## Decision

Host-core binds execution to the originating session, turn and tool call.
It records verified native postimages, explicit declarations and files from
an execution-specific output directory. Immutable objects are deduplicated
within a session, separate from scratch. Transcript visibility determines
which versions remain available. Trash hides the objects until restoration;
permanent deletion removes them.

Electron checks the current selection and activation scope, brokers native
dialogs and separates metadata from byte access. Neither right is inferred
from older grants. Plugins cannot supply an export destination.

## Consequences

Reveal locates the original; preview and export use a snapshot that can
outlive it. Large files have metadata only. There is no aggregate quota or
age-based eviction. See the [API](../spec/07-plugins/03-plugin-api.md#session-artifacts)
and [storage rules](../spec/03-runtime/04-data-storage.md#session-artifact-storage).
