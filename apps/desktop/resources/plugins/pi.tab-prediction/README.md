# Tab Prediction

Enable the bundled plugin, grant the requested permissions, then turn on **Use
session context for predictions**. This is a new opt-in: the former excerpt
setting does not authorize replay of the effective session context.

After a successful desktop chat turn the runtime can make one extra request to the
same model (at most three per minute). It reuses the effective request, including
system instructions, tools, summaries, retained images and tool results. This
may cost more than an excerpt; provider cache hits are not guaranteed. Legacy
model and thinking overrides are ignored. Optional instructions are appended
to the prediction task, never substituted for the main system prompt.

The same request asks the model to score how likely you are to type that specific
follow-up. The runtime accepts only a numeric confidence from 0.8 to 1 inclusive.
Missing or invalid scores skip the suggestion without a retry. This is a model
estimate, not a measured acceptance rate.

The plugin receives only suggestion text. The sample cannot run tools or change
the conversation. Missing or stale snapshots, an uncertain answer or a failed
request produce no draft. Each session keeps its last suggestion locally across
switches and restarts, without a timer. Pasting an image keeps it visible. Tab
fills the draft without sending and preserves staged images. Typing or Escape
dismisses it. A new turn, session deletion or disabling predictions clears it.
Leaving a chat before its reply or prediction finishes does not cancel the
sample. Its result stays with that chat and never fills another chat's editor.
Restoring the saved line does not make another model request.

Adapted from PI-Desktop's `pi.official-enhancements` prediction flow under the repository's LGPL-3.0 license.
