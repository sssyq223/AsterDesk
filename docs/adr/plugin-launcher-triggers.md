# ADR: One-shot input for plugin panels from the global launcher

- Status: Accepted
- Date: 2026-12-26
- Related: [ADR 0072](0072-global-plugin-launcher.md),
  [Local applications](launcher-local-applications.md)

## Context

A user can identify a task by an issue number more easily than by a plugin
name. Asking plugins to match live input would expose unrelated searches.

## Decision

Match [declarative triggers](../spec/07-plugins/03-plugin-api.md#launcher-triggers)
in the launcher. Only an explicit launch sends text. Main verifies the
launcher frame and rechecks the panel permission and trigger against the
current manifest. Keep one unread value per panel in memory. A new page
can consume it synchronously during startup; a reused page gets a signal
without the value and uses the same one-shot reader.

## Consequences

No new permission or query history is needed. An event alone could arrive
before the page subscribes, while a URL could replay input on reload.
The latest launch replaces unread input; a normal open, navigation or close
discards it. Plugins without triggers keep ordinary name search.
