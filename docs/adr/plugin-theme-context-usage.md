# ADR: Composer occupancy for theme CSS

- Status: Accepted

## Context

Themes need to react to the context gauge without a timer or access to a
session's messages. A runtime subscription would add a permission boundary,
per-session delivery and cancellation just to paint a decoration.

## Decision

Expose the existing inspector's used fraction as a CSS custom property on
the composer dock instead. React owns its lifetime. Unknown occupancy removes
the value, so older hosts and empty sessions can share a CSS fallback. Use the
fraction before rounding and before the display preference inverts the gauge.

## Consequences

The value is presentation only. There is no new IPC, plugin callback, token
count, session identifier or stored setting. Theme CSS remains sanitized;
the reserved host prefix excludes the variable from plugin settings. Effects
outside the dock cannot rely on inheriting it.
