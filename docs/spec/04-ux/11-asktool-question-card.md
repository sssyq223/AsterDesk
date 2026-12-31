# 11. asktool Question Card

The asktool card is an inline composer approval surface, not a permission
dialog. It is mounted in the same dock area as the Plan and Goal approval card,
immediately above the composer input, so a paused question stays available at
the active decision point instead of moving into transcript history.

The card is white paper shared with the permission card: `--ds-bg-elevated-opaque`
fill, a 1 px `--ds-border-subtle` hairline, the medium-plus radius, and the light
`--ds-card-shadow` lift. In the composer dock it keeps that paper surface
instead of painting the composer plate and spans the full composer width, so the
card and the input below it read as one column. While a question, permission
card, or Plan/Goal approval is pending, the composer collapses to a compact
single row so the card and the input share the dock instead of the input
reserving a multi-line plate. The message width, typography, and button tokens
still come from the conversation so a paused question remains part of it.

The header identifies the prompt and shows progress. A muted question-mark glyph
and the eyebrow read `Question` (or `Question · Compare options` for a rich
comparison card) and append the `· question n of m` progress and the queued
count when they apply, the question itself is the primary heading
(`--text-md-plus`, semibold), and Decline all is a 24 px ghost icon button at
the top right. The duplicate question-number line is gone. Small clickable
indicators below the header are 4 px segmented bars that encode answered,
unanswered, skipped, and current state without competing with the question
text.

Options are quiet borderless rows (`transparent` fill, `--radius-sm`,
6 px x 8 px padding, 36 px minimum height) that hover to `--ds-bg-hover`. Each
row leads with a 22 px numbered tile (`--ds-tile-deep` fill so it stays
distinct from the card paper, semibold `--ds-text-secondary` numerals) sitting
11 px from the label, because the shared choice indicator is hidden in these
rows. The selected option takes an 8% accent wash and fills its number tile
with `--ds-accent` and `--ds-accent-foreground` numerals. Green is reserved
for success; it never marks a selection.
Options carry no second-line helper copy. Choice controls use radio semantics
for single-select and checkbox semantics for multi-select. Every question keeps
a visible custom reply field in the footer: a 34 px `--ds-tile` row with a
pencil glyph and a placeholder that takes `--ds-border-strong` on focus. The
inline card no longer renders a separate custom option button; the rich
comparison dialog keeps it next to its input. The footer keeps Skip (and Back on
later comparison questions) as outlined ghost pills and gives the accent fill to
the single Next/Submit pill.

A rich comparison card keeps the same header and question, then shows the
option stack: two offset white paper sheets behind a paper front card. The
front card lists the option count and chosen count, previews the first three
options as outlined chips (plus a dashed `+N` chip), and opens the comparison
dialog through an outlined `Browse choices` button. The dialog keeps one
candidate mounted at a time so only the visible option may request its image,
and its option tabs act as the comparison columns that switch the active
candidate.

The card has no countdown or expiration copy. On narrow screens options remain
full-width and actions stretch to share the row; question text and custom input
may wrap naturally without clipping.

## Typography hierarchy

| Element              | Token              | Size    | Weight     | Notes                        |
|----------------------|--------------------|---------|------------|------------------------------|
| Eyebrow / progress   | `--text-xs-plus`  | 11.5 px | medium     | Muted, question-mark glyph   |
| Question text        | `--text-md-plus`  | 13.5 px | semibold   | Primary focal point          |
| Option text          | `--text-md`       | 13 px   | medium     | Borderless row               |
| Option number        | `--text-xs-plus`  | 11.5 px | semibold   | 22 px tile, tabular numerals |
| Custom input text    | `--text-md`       | 13 px   | —          | Matches option text          |
| Decline button       | —                  | 24 px   | —          | Ghost close icon, top right  |
| Action buttons       | `--text-md`       | 13 px   | medium     | 34 px pill height            |

## Control density

The card shell uses 15 px x 16 px padding with a 12 px bottom edge. The internal
rhythm stays compact: 4 px below the eyebrow row before the question heading,
14 px between the question and the segmented indicators, 10 px between
indicators and options, 2 px row gaps between options, and an 8 px
hairline-separated footer that carries the reply field and the action pills.

When a question has enough options to exceed the available dock height, the
option list becomes the scroll container instead of allowing the composer dock
to grow beyond the viewport. The list uses a dynamic viewport cap of
`min(212px, 36dvh)` (with a `min(320px, 36vh)` fallback), keeps a stable
scrollbar gutter, contains scroll chaining, and preserves keyboard scroll
padding. The question header, question text, custom-reply field, and
Skip / Next / Submit actions remain visible while the user scrolls through the
options. This behavior also applies on narrow screens; the card does not rely
on page-level scrolling.

### Terminal question record

Once the asktool result is terminal, the same transcript row renders a
read-only user-side quote bubble per question in place of the receipt. Each
bubble shows the original question over the recorded selection, right-aligned
with ordinary user bubbles and sharing their content-width sizing and
`min(82%, 600px)` width cap. It uses the same 10 px by 15 px padding, radius,
body font size, regular weight, line height, background and answer ink
(`--appearance-user-bg` / `--appearance-user-fg`). The question uses the same
font size and line height with a softer 70% user-ink tint, with no rule, label,
or pill. Both question and answer preserve explicit line breaks and wrap long
text and unbroken tokens within the bubble; the question is never reduced to
a single-line ellipsis. Custom user colours and reading scale apply to both
ordinary user messages and these records. A multi-question request renders
one bubble per question.
In regular chat, expand the duration disclosure to see the question records
in tool order. Collapsing it hides settled quotes too.

Selecting a bubble opens a top-layer read-only dialog containing the full
question, every option, and the recorded selection, including custom answers
and the chosen option's description, facts, and source link. Skipped and
interrupted questions show their status label instead of an answer. Truncated
or legacy rows without a complete persisted record keep the existing decision
receipt, so one tool row never renders both.
