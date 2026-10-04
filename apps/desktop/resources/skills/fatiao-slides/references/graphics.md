# Graphics — inline SVG, and how it survives export

The 37 families are mostly typography. A slides of five text pages reads as plain no matter how good the
type is; **a figure is what makes a page look designed.** This file is the vocabulary and the rules.

Anchors to copy: `templates/single-page/chart-bars.html` · `chart-trend.html` · `matrix-2x2.html` ·
`stack-layers.html` · `mindmap.html` · `gantt.html`. Open the file whose shape matches your idea and adapt its numbers.

When a figure legitimately paints more than three accent elements (a chart's own marks), mark its
wrapper with `data-chart` (or `data-graphic`) so the Q12 gate counts it as **one** accent unit instead
of one per element — the gate is an explicit opt-in and no longer exempts a bare `<figure>`.
(Q12 is oracle-only tonight; `deck.check` does not run it.)

## The export contract (why inline SVG, and what it costs)

| | PDF | PPTX |
|---|---|---|
| `section.slide` text | raster screenshot (slides PDF is pages of images) | **editable text** |
| inline `<svg>` | pixel-identical, it is part of the screenshot | **embedded as one picture** |
| `<canvas>` | would be fine | **banned** — a bitmap the Office XML cannot carry; the oracle's `lint-deck.py` H2 rejects it (H2 is oracle-only tonight) |

So: draw with **inline SVG**. It is the only vector form that reaches both exports.

Rules that follow from that:

1. **`role="img"` + `aria-label`.** The label becomes the picture's alt text in the PPTX. Write the
   sentence the figure is making, not "diagram": `aria-label="柱状图：旧流程 42 天，改造后 18 天，目标 12 天"`.
2. **Colours are tokens** — `fill="var(--accent)"`, `stroke="var(--border)"`. Inline SVG is inside the
   document's CSS cascade, so tokens resolve; raw hex in slide markup is an H4 failure.
3. **Size it with `width`/`height` attributes** and a matching `viewBox`. The measured box is that size,
   so a figure without explicit dimensions lands wrong. The content area is `1728×936` (1920×1080 minus
   the 96/72 padding) — subtract whatever else shares the page.
4. **Text inside the figure becomes pixels.** That is fine for axis labels and in-figure annotations.
   If a label must stay editable in PowerPoint, put it in HTML text beside the figure.
5. **No external references.** No `<image href="http…">`, no `<use href="https://…">`, no webfont URL
   inside the SVG. Everything must be in the file.
6. **Simple wins.** The figure is rasterized, so drop shadows, filters, gradients and animation inside
   it are safe — but they are also invisible in the outline view, so do not lean on them to carry meaning.

## Patterns

### Bars — comparing a handful of quantities
`chart-bars.html`. Baseline line, one rect per value, value above, name below. Highlight the one that
matters with `var(--accent)`; leave the rest `var(--surface-2)`.
Scale rule: pick the tallest bar's pixel height first, then derive every other height from the same
ratio (`value / max × tallest`). Never eyeball the heights — a chart that is not proportional is worse
than no chart.

### Trend — change over time
`chart-trend.html`. One `<polyline>` for the line, one `<path>` closing to the baseline for the area
(`fill` at `opacity=".14"`), a dot on the last point. Six to eight points; more becomes noise.

### Matrix — a trade-off with two axes
`matrix-2x2.html`. Two `<line>` axes, four quadrant captions in `var(--text-3)`, one dot + label per
item. Add a ring (`fill="none"` + `stroke`) around the option you are choosing now.

### Stack — layers with dependencies
`stack-layers.html`. One rounded rect per layer, name to the left, contents inside, optional tick marks
between layers to show the call direction. Accent the layer the page is about.

### Timeline, pipeline, roadmap
Already built from HTML blocks in `timeline-h`, `flow-pipeline`, `roadmap` — those need no SVG. Reach for
SVG only when the relationship is genuinely spatial (a curve, an axis, a matrix, a stack).

## Checklist

- [ ] `role="img"` and an `aria-label` that states the finding.
- [ ] `width`/`height`/`viewBox` agree, and the figure fits the content area.
- [ ] Every value in the figure is a real number; the scale is proportional and stated in the caption.
- [ ] Colours are tokens; no raw hex, no external URL, no `<canvas>`.
- [ ] The page still has one idea after the figure takes its space — a figure plus five bullets is two pages.
