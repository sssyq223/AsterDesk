# Trusted owner input provenance for personal assistant follow-ups

Status: Accepted
Date: 2026-12-31

## Context

A `user` role describes a conversational role, not the author of the input.
Plugins, automation, history replay and generated command expansions can also
produce user messages. A future natural follow-up extractor must not treat
those messages as statements personally made by the owner. A broadcast after
persistence is useful for waking a worker, but is not a durable source receipt.

## Decision

The host owns a separate, immutable provenance record committed atomically with
a newly inserted user message. A private append boundary accepts origin only
from trusted host callers. The generic message append and plugin boundaries do
not create provenance, regardless of serialized message fields.

The desktop main-window IPC path uses a process-local object-identity marker.
The remote runtime requires a server-authenticated owner principal with an
active connection identity. These are independent admission paths; an internal
owner principal alone does not establish a human remote input. History replay,
automation, collaboration and slash-command expansion are not admitted.

A retry may reuse an existing user row, but must never backfill provenance for
an old row or upgrade an untrusted row. The record is bound to the host session,
turn and durable message identity/content. Removing or changing the message
must not leave a valid source receipt that can attach to replacement content.

The private incremental read boundary returns bounded source identities, not
an authorization to extract content or send a follow-up. Old databases upgrade
without attributing any historical message to the owner.

## Consequences

Natural follow-up authorization, enable-time watermarks, idle scheduling,
candidate extraction and delivery remain separate work. This change starts no
model request, sends no notification and writes no long-term memory.

Conservative omission is preferable to assigning a false human source. Existing
message persistence, execution and plugin contracts retain their behavior;
trusted persistence failures block a turn rather than silently falling back.

Queued prompts currently reconstruct their execution request without carrying a
trusted human-input attestation. They therefore remain generic, even if initially
submitted by an authenticated owner. A future queue integration must retain a
server-owned receipt; serialized origin fields or an internal owner principal
must not be used to recover provenance.
