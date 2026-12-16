# 11. asktool Question Card

The asktool card is an inline composer approval surface, not a permission
dialog. It is mounted in the same dock area as the Plan and Goal approval card,
immediately above the composer input, so a paused question stays available at
the active decision point instead of moving into transcript history.

The card is white paper shared with the permission card: `--ds-bg-elevated-opaque`
fill, a 1 px `--ds-border-subtle` hairline, the large radius, and the light
`--ds-card-shadow` lift. In the composer dock it keeps that paper surface
instead of painting the composer plate, and it is capped at 480 px so a
question always reads narrower than the input it sits above. The message width,
typography, and button tokens still come from the conversation so a paused
question remains part of it.

The header identifies the prompt and shows progress. A 36 px icon tile carries
the accent tint, the eyebrow reads `Question` (or `Question · Compare options`
for a rich comparison card) and appends the `· question n of m` progress and the
queued count when they apply, the question itself is the primary heading
(`--text-lg`, semibold), and Decline all stays a quiet text button at the top
right. The duplicate question-number line is gone. Small clickable indicators
below the header are 4 px segmented bars that encode answered, unanswered,
skipped, and current state without competing with the question text.

Options are white keys with a hairline (`--ds-border-subtle`, medium radius,
11 px x 13 px padding, 40 px minimum height) that hover to `--ds-border-strong`
plus `--ds-bg-hover`. The selected option takes an accent border with a 1 px
accent ring, a 5% accent wash, an accent-filled circle holding a white check
mark, and a small `Selected` badge at the trailing edge. Green is reserved for
success; it never marks a selection. Options carry no second-line helper copy.
Choice controls use radio semantics for single-select and checkbox semantics
for multi-select. Every question includes a visible custom input choice: a
40 px white field with a dashed `--ds-border-strong` edge that turns solid
accent with a 2 px accent ring on focus. The action row keeps Skip (and Back on
later comparison questions) as quiet text actions and gives the accent fill to
the single Next/Submit button, which carries a trailing arrow.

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

| Element              | Token              | Size    | Weight     | Notes                       |
|----------------------|--------------------|---------|------------|-----------------------------|
| Eyebrow / progress   | `--text-2xs`      | 10.5 px | medium     | Muted, wide tracking        |
| Question text        | `--text-lg`       | 15 px   | semibold   | Primary focal point         |
| Option text          | `--text-sm`       | 12.5 px | medium     | White key with hairline     |
| Option badge         | `--text-2xs`      | 10.5 px | medium     | Accent, trailing edge       |
| Custom input text    | `--text-sm`       | 12.5 px | —          | Matches option text         |
| Decline button       | `--text-xs`       | 11 px   | —          | Quiet secondary action      |
| Action buttons       | `--text-sm`       | 12.5 px | medium     | 36 px minimum height        |

## Control density

The card shell uses 18 px x 20 px padding with the icon tile, eyebrow, and
question grouped in the header. The internal rhythm stays airy rather than
packed: 14 px between the header and the segmented indicators, 12 px between
indicators and options, 8 px row gaps between options, and 16 px above the
action row.

When a question has enough options to exceed the available dock height, the
option list becomes the scroll container instead of allowing the composer dock
to grow beyond the viewport. The list uses a dynamic viewport cap of
`min(320px, 36dvh)` (with a `vh` fallback), keeps a stable scrollbar gutter,
contains scroll chaining, and preserves keyboard scroll padding. The question
header, question text, custom-answer input, and Skip / Next / Submit actions
remain visible while the user scrolls through the options. This behavior also
applies on narrow screens; the card does not rely on page-level scrolling.
