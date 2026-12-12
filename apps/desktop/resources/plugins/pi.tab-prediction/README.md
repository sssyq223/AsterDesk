# Tab Prediction

Enable **Tab Prediction** in Plugins, open its settings, and turn on **Enable predictions**. Both switches are off by default. After a completed reply in the visible conversation, press Tab to put a suggestion into the empty composer as an editable draft. It is never sent automatically.

Predictions can incur provider charges. Each request sends the system prompt and excerpts of user and assistant text from the six most recent messages, up to 400 characters each. The plugin omits tool messages and makes at most three requests per rolling minute. It stores no transcript or suggestions.

Use `providerId/modelId` to select a ready model. If blank or unavailable, the plugin tries the active conversation's model, then the host default, then the first ready model. This may select another provider. Auto leaves thinking to the host; a specific level uses the closest level the model supports. An empty system prompt restores the built-in instructions.

Adapted from PI-Desktop's `pi.official-enhancements` prediction flow under the repository's LGPL-3.0 license.
