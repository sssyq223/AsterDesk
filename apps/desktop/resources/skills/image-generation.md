---
name: "AsterDesk image generation"
description: "Generate or edit a finished raster image, illustration, mockup, icon, or transparent image asset when the user asks for an image file."
---

# AsterDesk image generation

Use this skill when the user wants a finished bitmap image or wants an existing image transformed. Use the `GenerateImage` tool for the actual generation; do not answer with only a prompt, SVG, HTML, or a textual description unless the user explicitly requests that format.

Decide whether the request is a new image or an edit. Treat attached images as references unless the user clearly asks to modify one. Keep exact text, layout, subject identity, and other stated constraints unchanged when editing.

Shape the tool prompt with the subject, scene, style, composition, lighting, required text, and avoid list. Preserve the user's wording and add only details that make the requested asset easier to produce. When the user asks for a transparent asset, explicitly request a transparent background.

Call `GenerateImage` once for each distinct asset or variant. The tool returns an inline image result and saves a durable copy in the session scratch directory. After the result arrives, report the generated image and any saved path from the tool result. If the tool reports that the selected model cannot generate images, retry with a configured image model id in the tool's optional `model` field.
