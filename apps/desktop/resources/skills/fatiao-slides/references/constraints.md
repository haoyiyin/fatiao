# Constraints — HARD vs FREE

There are eight hard **export** rules (H1–H8) and four hard **quality** gates (Q1–Q4). Everything else is
taste advice (see **FREE** below).
`scripts/lint-deck.py` (through `deck.py lint`) enforces **only** H1–H8 **and** Q1–Q4 (fail-closed); the two
families print under different ids so a quality regression never changes the H totals. Taste violations never
fail the lint. H5 is the canvas rule: pages loose in `<body>` are measured against the whole document, so the
exported PPTX prints text on top of itself.

## Ported tonight vs the oracle

Night one moves the delivery gates to host tools (`deck.check` runs the left column; `deck.render`
adds the render-derived findings). The right column stays in the Python tree under `scripts/` as the
dev/CI oracle — it is **not** part of the product path. Anything in the middle column is therefore a
rule the product tools do not yet enforce: do not claim otherwise to the user.

| Rule | Tonight | Oracle only |
|---|---|---|
| H1 gradient-text | — | ✓ |
| H2 `box-shadow` / `backdrop-filter` / `mix-blend-mode` / `<canvas>` / external image URLs | — | ✓ |
| H3 export-safe type | — | ✓ |
| H4 token colours | — | ✓ |
| H5 `.deck` canvas | ✓ | (also) |
| self-contained refs (no `<link rel=stylesheet>` / `<script src>` / local file) | ✓ | (also) |
| images inlined (≤4 MB / ≤24 MB) | ✓ | (also) |
| no `data-anim` / `anim-*` / CSS animation | ✓ | (also) |
| H6 font whitelist | — | ✓ |
| H7 native inline-SVG charts | — | ✓ |
| H8 slot-contract capacity | — | ✓ |
| Q1 contrast | ✓ | (also) |
| Q2 type scale | ✓ | (also) |
| Q3 diversity / density | ✓ | (also) |
| Q4 content lint | filler word / unsourced growth figure / topic-label title | the rest of the list |
| Q5–Q8 Chinese/Latin typography | ✓ | (also) |
| render findings (clipping / overflow / blank band / hollow card) | ✓ (`deck.render`) | (also) |
| Q9–Q15 aesthetic thresholds | — | ✓ |

Two of them are anti-evasion rules, because a rule that only reads inline `style="…"` is a rule the model
can bypass by moving declarations into the document's own `<style>` block: H3 (type) and H4 (colours) are
also evaluated on the CSS rules a slide element actually matches. Selector inference covers **element-only**
(`h1{…}` — a plain `h1` matches every `<h1>` element unambiguously), **single-class** (`.big{…}`),
**compound** (`.a.b{…}`), **id** (`#big{…}`), **attribute** (`[data-big]{…}`, `[data-x="y"]{…}`),
**plain pseudo-class/element** (`.big:hover{…}`, `.big::before{…}`) and **functional pseudo-classes with
simple arguments** (`:is(.big)`, `:where(.big)`, `:not(.nope).big`, `:nth-child(2)`) selectors, and reads
attributes case-insensitively with either quote style, as HTML requires. Declarations are merged with real
CSS precedence — `!important` first, then **specificity** (an inline style is `(1,0,0,0)`; a selector is
`(ids, classes+attrs+pseudo-classes, tags)`), then source order — and `var(--…)` values resolve against the
document's own custom properties: `#big{font-size:96px}` is not overridden by a later `.big{font-size:24px}`,
`.a.b` beats a later `.c`, `.big{font-size:96px!important}` beats a later `.small{font-size:24px}`,
`font-size:var(--fs)` is not a hiding place, and neither is the variable inside a `font:` shorthand
(`font:700 var(--fz, 48px)/1.0 …` reads as a 48px/1.0 shorthand). The `<section class="slide">` scan itself
is spelling-agnostic
too — double/single quotes, spaced `=` and the unquoted `class=slide` are all found, and **HTML entities are
decoded** in every attribute the matcher reads, class or otherwise (`class="&#115;lide"`,
`id="b&#105;g"` and `data-x="&#121;es"` are `slide`, `big` and `yes` to Chromium), so no spelling
skips the slide-scoped
rules. A slide written
`<section class='slide'>` used to skip **every** slide-scoped rule (H3a–H3d, H4, H5, H7) silently; that was
the largest hole of the R10 second re-audit. The tag scan is also quote-aware, so a `>` inside a quoted
attribute value (`<section data-note="a>b" class="slide">`) no longer truncates the tag, and `style=…` is
read in the unquoted spelling too (`<h1 style=font-size:96px>` is valid HTML and Chromium applies it).
**CSS escapes are decoded** the way a browser parses them — `font-s\69 ze` is `font-size`, `.b\69 g` is
`.big`, `.br\61 nd` is `.brand`, `\66 ont-family` is `font-family` and `font-family:\49 nter` is the
shipped `Inter`, so an escaped spelling never slips past the rules and a shipped family spelled escaped
is not reported as a violation. A custom property declared on the element itself is resolved for that
element (`style="--h:40px;height:var(--h)"` is 40px for that bar and 90px for the next one —
element-local).

Declared ceilings: **descendant/child chains** (`.hero h1`, `.bars > .bar`) are not attributed for H3/H4 —
the shipped single-page templates deliberately style their covers, captions and steps through such chains,
and the H3/H4 contract has always left that question to the author; `:has()` and functional pseudo-classes
whose arguments carry combinators are not evaluated; `font-size` in `em`/`%`/`vw` is not converted because
it needs the parent font-size or the viewport (px, pt and rem are converted). `@media` queries are
matched against the fixed 1920×1080 canvas: a query the canvas can **never** satisfy (`max-width` below
1920, `min-width` above 1920, likewise `height` vs 1080, `em`/`rem` at the 16px initial size) is skipped,
while every query that can hold — `print` included, since the PDF export prints — and every
`@supports`/`@container` rule is evaluated, because the lint cannot evaluate those conditions and must
fail closed. H7 asks a different question —
"which declarations land on this bar?" — and therefore **does** resolve chains and structural pseudo-classes,
so `.bar:nth-child(2){height:…}`, `.bars > .bar{height:…}`, `.deck .bar{…}` and `body .chart > .bar{…}` are
counted: the enclosing document ancestors (html / body / the `.deck` canvas) are attached above the parsed
section, so a chain written from the canvas outward still resolves to the bar it styles. The inlined design
system that
`assemble_deck.py` writes carries the `html-ppt ::` banner and is skipped wholesale — fonts.css / base.css /
themes are the design system's own rules, and flagging them made every template-generated slides fail.

### The canvas `data-variant` is part of the ancestor chain (P4-bis)

Because the gates parse **one `<section>`** and hang the real document ancestors above it, those ancestors
must carry the canvas's real attributes — otherwise every rule written under an attribute selector is
invisible. The chain is `body > div.deck`, and `div.deck` carries its **real `data-variant`** when the deck
declares one (`<div class="deck" data-variant="editorial">`). So `[data-variant="editorial"] .lede{…}` — the
new spelling P3's variant layer makes reachable — resolves against a matching deck instead of passing
silently. Two load-bearing details:

- **A deck with no `data-variant` gets a bare ancestor.** No phantom attribute is invented, so no variant
  rule can match out of thin air; the hit-set for a variant-free deck is **identical** before and after this
  change (the P4-bis baseline contract).
- **One variant at a time, never a union.** The ancestors carry the value the file declares, so a rule keyed
  to `brutalist` never matches an `editorial` deck. A deck that wants a second variant must be evaluated
  again with that variant attached; the gate never evaluates "every variant's" rules at once, because a
  union would inflate false positives.

The value is read from the `<div class="deck">` that actually encloses the first `<section class="slide">`,
via the same open-element replay H7 uses — a `data-variant` on an unrelated element, in a comment or in the
stylesheet is not the canvas's own. This is what closes the P3-reported hole: before it,
`[data-variant="editorial"] .lede{color:#f4f4f4}` reported **0** Q1 hits while `.lede{color:#f4f4f4}`
reported several — the same violation, hidden only by the selector spelling.

---

## HARD (export-forced; violated = broken PDF or PPTX)

### H1 — No `gradient-text` / `background-clip:text`

Reject: `class="gradient-text"`, `background-clip: text`, `background-clip:text`, `-webkit-background-clip: text` (case-insensitive).

**This includes the class route.** A class whose rule declares `background-clip:text` — the design
system's `gradient-text` / `anim-gradient-flow` classes are the classic offenders (the skill ships no
animation CSS, but a theme or a copied snippet can still carry the rule) — is the same failure with a
different spelling, so `lint-deck.py` reads the class names out of the document's own CSS and flags any
slide element wearing one. It caught a real generated slides (cover + closing titles) that had passed the
literal-only check. Use a flat `color:var(--accent)`, or a `var(--grad)` block/rule as the graphic.

WHY: Chromium's print pipeline paints the gradient as a **filled rectangle** instead of clipped glyphs, so the title lands in the raster PDF as a **black box covering the text**. PPTX restoration only recovers it on some paths — it is not reliable. Use a flat token `color:var(--accent)` or `var(--text-1)` instead.

Failed export symptom if violated: title is a black/gradient rectangle in the PDF; PPTX may show a solid shape over the text.

### H2 — No `box-shadow` / `backdrop-filter` / `mix-blend-mode` / `<canvas>` / external image URLs

Reject:
- inline `box-shadow:` (any value)
- inline `backdrop-filter:` (any value)
- inline `mix-blend-mode:` (any value)
- literal `<canvas` tag (any attributes)
- `<img src=http://…>` or `<img src=https://…>` (remote fetch at export time — missing or blocked). The
  `src` spelling does not matter: double quoted, single quoted and unquoted are all read. Local
  `src="foo.png"` and `data:` / `src="assets/…"` are fine (they get inlined by `inline_images.py`).

WHY: The print CSS path and the Office XML path cannot carry these primitives. `box-shadow` becomes a **solid grey rect**; `backdrop-filter` and `mix-blend-mode` are ignored or composited wrong; `<canvas>` is a bitmap that neither pipeline serializes; external URLs are fetched (or not) at export time — offline builds break. Use `border:1px solid var(--border)` for elevation, `background:var(--surface)` / `var(--bg-soft)` for tint, and **local images inlined to base64**.

Failed symptom if violated: grey boxes, no blur, missing images, empty canvas in exported files. Single-file slides must stay self-contained.

### H3 — Export-safe type

This is a box-geometry constraint: Fatiao measures Chromium boxes and writes those boxes into PPTX. The Office renderer then draws its **own** line box (~1.2×). A box that hugs the glyphs on screen will **wrap or overrun** in PPTX after font substitution (CJK → YaHei/SimSun).

Rules (checked on **inline `style=…`** inside a `section.slide` (double-quoted, single-quoted or
unquoted) **and on any CSS rule the element
matches** — element-only (`h1`), single-class (`.big`), compound (`.a.b`), id (`#big`), attribute
(`[data-big]`), plain pseudo-class (`.big:hover`) and functional pseudo-classes with simple arguments
(`:is(.big)`, `:not(.nope).big`, `:nth-child(2)`) selectors; merged with `!important` → specificity → source
order → inline precedence and with `var(--…)` resolved, fallback literal included (`font-size:var(--fs, 96px)`
is 96px even when `--fs` is never declared); `font-size` is converted from `px`/`pt`/`rem`
(1rem = 16px) so `4rem` / `48pt` cannot hide a 64px violation; the shell outside the slides is not checked;
descendant/child chains (`.hero h1`) stay out of scope — see the ceiling note above):

- **(a)** If `font-size: Npx` with **N ≥ 48** (whether written as the longhand or inside a `font:` shorthand such as `font:700 48px/1.0 …` or `font:700 var(--fz, 48px)/1.0 …`, where the variable's fallback — one nested `var()` included, `var(--fz, var(--x, 48px))` — or declared value is used), then `line-height` on the same element must be **≥ 1.15**. Rejects a `line-height:1.0`, `line-height:0.82`, etc. (Giant 140–200px figures with `line-height:0.82` overrun the line box and **cover the headline underneath**.)
- **(b)** If `letter-spacing` is present on the same element, its value must be **no tighter than `-0.04em`** (i.e. `-0.03em` is allowed; `-0.05em` / `-8px` on a 200px figure hugs "120" tightly enough that **PPTX breaks the line** after font substitution).
- **(c)** `min-width` is forbidden on any element inside a slide (e.g. `min-width:140px` on a flex child stretches the measured box and **pushes the sibling half a screen away** — unit labels "英寸"/"¥" landing far from the number). Reserve space with `padding` on the element itself, not with `min-width` on a flex child. The only value that passes is a literal zero (`0`, `0px`, `0.0px`, `0%`).
- **(d)** Inline `position:` on the `<section class="slide">` element itself is forbidden. `.slide` is already `position:absolute; inset:0` in `assets/base.css`; overriding it to `relative` rebuilds the containing block from content height and **every absolutely-positioned child collapses into a pile**.
- **Extra guidance (already covered by H3 context, not a separate lint rule):**
  - Text that must stay on one line → `white-space:nowrap` **plus** `padding-right:0.12em` so the substituted font still fits the measured box.
  - Never stack `position:absolute` text on top of other text — print and PPTX will overlap.
  - For giant figures, use `line-height:1.15` **plus** `padding-bottom:0.06em` so the descender doesn't clip.

Why these numbers: they are the thresholds where past slides measurably overflowed in LibreOffice after font substitution. Staying above them keeps the measured Chromium box conservative enough for the PPTX box.

### H4 — Colours via tokens (no raw hex in slide markup)

Reject: any literal `#[0-9a-f]{3,8}` (case-insensitive, 3–8 hex digits) **inside** `<section class="slide">…</section>` (style attribute, inline `<style>`, or text), **or** declared by a CSS rule the element matches without a descendant/child chain (`.brand{color:#7aa2f7}`, `.a.b{…}`, `#big{…}`, `[data-brand]{…}`, `.brand:hover{…}` — chain rules are the documented ceiling above). A character reference is not a hex literal: `&#8212;` (em dash) and `&#10003;` are ordinary slide text. Checked only inside the slides — theme files, `assets/base.css`, and the slides chrome outside the slide may use hex freely, and a rule no slide element matches is left alone.

Allowed inside slides: `var(--bg)` / `var(--bg-soft)` / `var(--surface)` / `var(--surface-2)` / `var(--border)` / `var(--border-strong)` / `var(--text-1)` / `var(--text-2)` / `var(--text-3)` / `var(--accent)` / `var(--accent-2)` / `var(--accent-3)` / `var(--grad)` / `var(--grad-soft)` / `var(--good)` / `var(--warn)` / `var(--bad)` / `var(--radius*)` / `var(--shadow*)`, `rgba(...)`, `transparent`, `currentColor`, `inherit`.

WHY: Themes swap by overriding `:root` only. A raw `#RRGGBB` in slide markup **cannot be themed** and breaks the "one theme swap, whole slides re-coloured" contract. Tokens also keep the palette intentional — you won't accidentally add a fourth blue.

### H5 — The pages live in a `.deck` canvas (fixed 1920×1080) · **ported to `deck.check`**

Reject: a document whose `<section class="slide">` pages sit directly in `<body>` with no `<div class="deck">`
container.

WHY (measured, not stylistic): the engine states every block as a **percentage of the slide box**. With no
`.deck` canvas that basis falls back to `document.body` — and a scroll-flow deck (`min-height:100vh` pages)
makes the body N pages tall, so a 7-page deck emitted its blocks at **1/7 height**: an 81pt headline arrived
in a 10pt-tall box and the PPTX printed the text on top of itself (127 overlapping pairs, 5 spans off-page,
while the PDF looked perfect because it paginates page by page). The same deck also loses the pixel-exact
raster PDF path, and viewport-relative type (`vw`, `vh`, `clamp()`) changes size between the editor, the
print and the PPTX because each renderer lays out at a different width.

So: one `.deck` wrapper, px type, fixed 1920×1080. `assemble_deck.py` and every template already do this.

### H6 — Only shipped fonts (font whitelist) · **oracle only**

Reject: any `font-family` (or `@import` `family=`, a stylesheet `<link href="…">`, or the family inside a
`font:` shorthand — whatever its size token, `font:700 var(--fz, 48px)/1.0 Lobster` is read) naming a family
that is **not** in the table below. Only real declarations are read — a
`<style>` block, a `style=…` attribute (quoted or unquoted), or an SVG `font-family="…"` presentation
attribute (quoted or unquoted — `font-family=Lobster` is valid HTML and is read). Text is never
read as a declaration: a slide whose **visible text** quotes `font-family: Roboto` (a CSS code sample) is not a
violation, nor is an attribute value that merely *contains* the text — an `<a href="…?family=Roboto">` link
URL, a `<meta content="…family=Roboto…">` description, a `data-note="font-family: Lobster"` note or a
`background:url('…?family=Roboto')` value is not a
font declaration. `family=` counts only in a real font import: an `@import url(…)`, or a `<link>` whose
`rel` contains `stylesheet`; a favicon or preload URL that merely contains `family=Roboto` is not an
import. HTML entities are decoded first, so
`style="font-family:&quot;Lobster&quot;"` is read as `Lobster` and reported under its real name (issue #7 R10
re-audit).
Fail-closed: a font the skill does not ship cannot be loaded at export time — the renderer falls back to a
system face, PPTX re-measures every line box with it, and the title wraps. Every hit prints a
**metric-compatible** suggestion from the same table.

Shipped (imported by `assets/fonts.css`): **Inter**, **Noto Sans SC**, **Noto Serif SC**, **JetBrains Mono**,
**Playfair Display**, **Space Grotesk**, **IBM Plex Mono**, **Archivo Black**. Also accepted: the display faces the
shipped theme stacks name — **Latin Modern Roman**, **Oswald**, **Cormorant Garamond**, **DM Sans**, **Courier Prime**,
**Instrument Serif**, **Source Serif 4**, **Jost**, **Bricolage Grotesque**, **Barlow**, **Bebas Neue**, **Caveat**,
**Bradley Hand**, **Segoe Script**, **Comic Sans MS** —
and the platform/system fallbacks the design
system itself uses: `-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, `Helvetica`, `Helvetica Neue`, `Arial`,
`Georgia`, `Times New Roman`, `Tahoma`, `Verdana`, `Trebuchet MS`, `Courier New`, `Menlo`, `SFMono-Regular`,
`SF Mono`, `PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei`, `SimSun`, plus the generic family names
(`serif`, `sans-serif`, `monospace`, `cursive`, `fantasy`, `system-ui`, `ui-*`, `math`, `emoji`, `fangsong`).
`var(--…)` is resolved against the document's own custom properties when possible; an unresolvable variable is
skipped (cannot be proven wrong).

Common non-shipped families and their replacements (metric-compatible, same voice):

| not shipped | use instead |
|---|---|
| Roboto · Open Sans · Montserrat · Poppins · Lato · Nunito · Work Sans · Rubik · DM Sans · Manrope · Karla · Mulish · Ubuntu · Source Sans Pro/3 · Noto Sans (Latin) | **Inter** |
| Merriweather · Lora · Libre Baskerville · Cormorant Garamond | **Playfair Display** |
| EB Garamond · Source Serif Pro | **Noto Serif SC** |
| Bebas Neue · Anton · Barlow [Condensed] · Archivo [Narrow] · Fjalla One · Impact · Lobster | **Archivo Black** |
| Fira Code · Fira Mono · Source Code Pro · Roboto Mono · Ubuntu Mono · Cascadia Code · Consolas | **JetBrains Mono** |
| Source Han Sans SC · Noto Sans CJK SC · HarmonyOS Sans · MiSans · Alibaba PuHuiTi | **Noto Sans SC** |

WHY: PPTist allows 16 fonts, Design-Arena substitutes within families to keep titles from re-flowing, and
Pitch admits its font may degrade to Calibri. The whitelist is the same idea, measured: every family in it is
either bundled, imported, or a system face whose metrics the design system already assumes.

Failed export symptom if violated: the used glyphs silently switch to a fallback, line boxes change width,
and long CJK titles wrap or overrun the measured box.

### H7 — Charts are native: inline SVG with real values · **oracle only**

Reject: a hand-drawn chart — **≥3 adjacent sibling `<div>`/`<span>` under one parent whose styles differ
only in the size axis (`height`/`min-height`/`width`/`min-width`, each counted whether it is inline or declared
by any rule the bar matches — `.b1{…}`, `.bar:nth-child(2){…}`, `.bars > .bar{…}`, `.deck .bar{…}`; at least
two distinct values)** with no `data-chart` marker on the figure or an ancestor. A content-free single-child
wrapper is transparent, the whole wrapper chain is folded (no depth cap), so `.w > .bar` bars are still
siblings, and a wrapper that carries the size itself
(`<div class="w" style="height:40px">` around an empty bar) counts as the bar. A block that carries text, or
**two or more child elements**, is a **card**, not a bar (a single content-free wrapper chain is folded
first — that is how `.w > .bar` and the empty-span bar are read): a 3-card row with one taller featured card
(`min-height` 280 / 200 / 200) is not a chart, whether the cards hold text or only markup (an `<svg>` icon
plus a label `<span>`, an `<img>` plus an overlay `<div>`). A sibling that is not a candidate (an axis label `<span>`, a
caption `<p>`/`<h3>`, a
`<div class="legend">`) is ignored instead of hiding the bars; the bars themselves must be **adjacent**
siblings, so a meter list that interleaves every bar with its label row (the shipped `chart-pie.html`) reads as
a meter and is left alone. **Only the offsets separate groups**: `top`/`left`/`right`/`bottom` (a composition
of differently-placed decoration blocks is not a bar chart); the `inset` shorthand expands to those four
longhands, so an `inset`-spelled composition separates groups exactly like its longhand spelling; every other declaration — padding, `order`,
`display`, `overflow`, `flex-*`, `align-self`, `aspect-ratio`, `position`, colour, margin, opacity,
border/radius, shadow, transform, transition/animation and custom properties (`--i`) — is layout-neutral and
never splits a group (an enumerated denylist was always one property behind, so each of those was a working
evasion). Such a
figure is a
picture of a chart: the export carries no numbers, the bars cannot be re-scaled or verified, and the PPTX gets
a pile of rectangles. Ceiling: a bar chart whose bars each carry text or two or more child elements reads as a
card row and is left alone, and a card whose only child is one empty `<div>`/`<span>` reads as a bar — the
trade-off the wrapped-bar and card shapes forced.

Charts must be **inline SVG** built from the data, per `references/graphics.md` (`chart-bars.html` /
`chart-trend.html` are the anchors): one `<rect>`/`<polyline>` per value, the real number in a `<text>` or the
HTML beside it, `role="img"` + `aria-label` carrying the sentence. A layout that intentionally looks like
bars but is not data (decoration, a meter, a logo) can be marked with `data-chart` on the figure or any
ancestor. A slide that already ships the values in a real `<table>` is not flagged — the numbers are in the
export, and the divs are illustration (the shipped `chart-line.html` is exactly that shape). The exemption
needs a table that actually holds cell text and that Chromium actually renders: comments, `<script>`/`<style>`
bodies and inert `<template>` content are stripped before the table is looked for, so an empty
`<table></table>`, a
commented-out one naming values (`<!-- <table><tr><td>42</td></tr></table> -->`), a template-hidden one or
a `<table>` string inside a `<script>`/`<style>` block does not count, and neither does a table the browser
never paints (`<table hidden>`, `<table style="display:none">`, `visibility:hidden` — on the table or an
ancestor) or one whose cells only hold `&nbsp;` / zero-width characters, because none of them ships
rendered values.

WHY: ppt-master's hard rule is "never let the model redraw a chart"; native objects keep the numbers
verifiable. This rule only exists from issue #7 R10 on — the legacy chart templates predate it.

Failed export symptom if violated: the chart survives as a picture with no data, or as loose rectangles that
re-flow after font substitution.

### H8 — Copy fits the slot contract · **oracle only**

Reject: a page that uses a `templates/slots/<family>.json` contract and breaks it — a required slot
left as the placeholder, copy over `max_chars` / `max_lines`, a value whose `kind` does not match the
slot, or total copy outside the family fill band. The rules are `slotfit.validate()`'s (issue #7 R06);
`lint-deck.py` maps its **blocker/major** findings to H8. Minor findings (a slightly under-filled page,
an unknown slot key) stay advisory in the engine and do not fail the lint.

This covers exactly the pages the slot engine feeds: a page carrying `data-slot` elements whose family
has a contract (`hero-number`, `asym-2-1` today). A hand-written page with no `data-slot` elements is
not measured against a contract it never used.

WHY: issue #7 F12 — the old default was "copy the template and retype the copy": nothing checked that
the new text still fit, so a 200-character headline could overflow its box while `lint-deck.py` printed
PASS. Fix order is always: **shrink the type → shorten the copy → pick a different family**; the
template's boxes are never the thing to resize (that is how the families drifted).

Failed export symptom if violated: text overruns its measured box, wraps over the next block, and the
PPTX prints overlapping lines exactly where the browser had fitted them.

---

## QUALITY (Q1–Q4; fail-closed like H8)

These answer "is the page readable, and does it read as generated?". They resolve declarations through
the same anti-evasion reader as H3/H4 (CSS escapes, HTML entities, `!important`, specificity,
element-local `var()` chains) and report a `measured` object in `--json`. A role the spec does not
test — captions, chrome and chart labels (`.dim`, `.dim2`, `.mono`, `.eyebrow`, `.kicker`, `.pill`,
`.img-cap`, deck header/footer, table/figure/svg content) — is exempt from both Q1 and Q2.

### Q1 — Contrast · **ported to `deck.check`**

Reject: body copy and headings whose resolved text colour vs their resolved background is below
**4.5:1** (below **3.0:1** for text at **≥32px**). Backgrounds resolve through the real ancestor
chain (`.card` / `.card-soft` / `.pill`), gradients are sampled at their worst stop, alpha is
composited over the layer below. When a colour or background cannot be resolved (`color-mix()`,
`currentColor`, an unresolvable `var()`), the element is skipped — a value the gate cannot prove is
never used to fail a page. Fix: pick a token pair with enough luminance difference, or step the type
up to ≥32px where 3:1 applies.

### Q2 — Type scale · **ported to `deck.check`**

Reject: body copy below **16px** and any text (caption included) below **12px**, measured on the
fixed 1920×1080 canvas. The theme's `--fs-body` raises the body floor when it is larger; the caption
floor stays 12px because the shipped scaffold uses 12px captions. Fix: use the theme's type scale
(`var(--fs-body)` / `var(--fs-caption)`).

### Q3 — Diversity / density · **ported to `deck.check`**

Reject, on a deck of three or more pages: the same layout family on two pages (including adjacent
twins — family is the `data-family` attribute when present, else the page's class signature); an
equal-card `.grid` on more than one page or on page 2; more than **2** kicker/eyebrow pages; and two
adjacent pages with an identical block/text-run count. Fix: rotate families, move or drop the grid,
cut kickers, vary the rhythm. Declared ceiling: a file under the skill's own `templates/` corpus
skips Q3 — those are the design system's reference decks and `check_consistency.py` owns their
accounting through the `[H1-VIOLATION]` marker; Q1/Q2/Q4 still run on them.

### Q4 — Content lint (narrow: misses rather than misfires) · **partial (three classes ported)**

Reject: an empty filler word from the shipped list (赋能 / 抓手 / 闭环 / 全方位 / 颗粒度 / 拉通 /
势能 / 组合拳 / 底层逻辑 / 顶层设计 / 降本增效 / 提质增效 / 形成合力 / 多点开花); a decimal
percentage attached to a growth claim with **no source on the page** (a KPI cell, a chart label or a
target value is real data and is not flagged); ≥3 consecutive bullets that share the same length and
opening character; and a title that is a topic label (`关于 X`, `X 介绍/概述/简介`). Fix: replace the
claim with a concrete, sourced one. Q4 is the mechanical half of the rule "a title must be an
assertion, not a noun label" — see the negative list below.

---

## AESTHETIC THRESHOLDS (Q9–Q15; fail-closed like H8)

Seven numeric gates for the "beginner / AI-generated" tells that a human eye catches but a colour or
type rule cannot. Every hit carries its **measured value** in `--json`, so a false positive is
visible without re-deriving the number by hand. They run on a **generated (assembled) deck only**: a
bare single-page file links `assets/base.css`, so its cascade and colour tokens are not resolvable
and it is left to `check_consistency.py` — the same allow-list Q8 uses. Numbers come from the fixed
1920×1080 canvas in `docs/analysis/slides-v2-lanes.md` §4 (8pt grid, safe margins, 60-30-10,
≥3 type levels); the rule names come from the SlideSpeak `quality-lint` family.

### Q9 — Uniform bullets (`uniform-bullets`)

Reject: **≥3 consecutive pages** whose *whole* content is a `<ul>`/`<ol>` and whose `<li>` count is
identical. A titled page that happens to use a list is not a tell, so only a page with no heading, no
media and no text outside the list counts. `measured`: the page run, the shared item count, the
minimum run (3). Fix: give one of the pages a claim, a diagram or a metric.

### Q10 — Density monotony (`density-monotony`)

Reject: **≥3 consecutive pages** whose static richness (the same `richness` number `lint --json`
prints per page) never steps by **≥10%** between neighbours. `measured`: the page run, the per-page
richness, the measured max step and the 10% threshold. Fix: introduce a density step (a hero number,
a full-bleed figure, a short statement page).

### Q11 — Eyebrow overuse (`eyebrow-overuse`)

Reject: a single page with **>2** `.kicker/.eyebrow` elements, or a deck with **more labels than
pages**. Q3 already caps the number of kicker *pages* (≤2); Q11 counts *elements*, so the two gates
do not double-count. `measured`: the element count and the per-page budget (2), or the deck total and
its page count. Fix: keep one small label as a signal, not several as decoration.

### Q12 — Accent overuse (the 60-30-10 rule)

Reject: **>3 accent units on one page** wearing the resolved `--accent` colour (in `background`,
`color`, a border, `fill`/`stroke` or a gradient stop). Captions and decorative nodes are exempt.
The **only** chart exemption is an explicit `data-chart` / `data-graphic` opt-in on the figure or an
ancestor: that whole subtree is **one** accent unit no matter how many nodes (or inline-`<svg>`
internals) it paints, so a real chart page does not fail and a dark-accent theme's chart dots do not
inflate the count. A plain `<figure>` is **not** an implicit exemption (wrapping an accent wall in a
figure must not buy a pass). `measured`: the resolved accent hex, the count and the budget (3). Fix:
keep the accent for the one thing that matters; the rest uses `--text-2` / `--border`.

### Q13 — Type levels

Reject: a page with **fewer than 3 distinct resolved font sizes**. A two-level page
(title + body) is the classic generated tell. `measured`: the sorted distinct sizes, the count and
the required level count (3). Fix: build a scale with display / subhead / body (/ caption) from the
theme tokens.

### Q14 — Grid conformance (8pt grid)

Reject: an **author** `margin`/`padding`/`gap` (any side or the shorthand, `rem` converted at 16px)
whose px value is not in **{4, 8, 12, 16, 24, 32, 40, 48, 64, 80, 96, 128, 160}**. Only the deck's
own spacing is judged — inline styles plus the author's `<style>` blocks; the inlined design system
(`assets/base.css`) is not. 0 is always allowed, 1–2px is for borders (not read here), and a value
that is not a single provable length (`auto`, `calc()`, `%`, an unresolved `var()`) is skipped rather
than guessed. `measured`: the offending property/value/px list, the count and the full grid. Fix: snap
the value to a grid step.

### Q15 — Safe margin

Reject: an **absolutely positioned text block** whose edge lands inside the 1920×1080 safe margins —
**≥96px** left/right, **≥72px** top, **≥40px** clear at the bottom. The `.slide` box already pads
72px/96px, so the block's own offset is measured on top of that padding; a `::before`/`::after`
rule is never read as the element's own box. `measured`: the axis, the measured position, the
requirement and the overflow. Fix: move the block back inside the margins.

### Negative list — the four "AI slop" patterns (Plus AI)

Written as avoid-list prose (the cheap way to suppress the look), with the mechanical gate that
catches each one where a gate exists:

1. **Italic serif tail on a title** — the "AI watermark" look (Plus AI). Never end a display title
   with an italic serif flourish; a title is a claim, and its emphasis comes from weight/size, not
   a decorative serif tail.
2. **A coloured accent bar on every card + an ALL-CAPS eyebrow** — the label-on-everything tic.
   Q11 caps the eyebrows (`eyebrow-overuse`), Q12 caps the accent elements (the 60-30-10 rule); a
   coloured bar above every card is a Q12/Q3 violation long before it is a style choice.
3. **Every number boxed into a "dashboard" frame** — box-in-box dashboards (the Kimi/虎嗅
   complaint). If a value is real, put it in a metric block (`.kpi-row`, a `fact-trio`), not a
   nested card; Q12 keeps a page from turning into a wall of accent boxes, and Q13 wants the metric
   sized as its own type level.
4. **Cream/beige background + the default accent gradient** — the universal "world PPT" look. The
   palette must come from the theme tokens (`var(--bg)`, `var(--accent)`), and the accent must be
   used, not smeared: raw cream + a blue-purple gradient is a Q12 (accent overuse) and H1
   (`gradient-text`) problem at once.

Plus the content rule that outranks all four: **a title must be an assertion, not a noun label**
("Q3 revenue grew 12%, led by enterprise" — not "Q3 Revenue"). That is what **Q4** mechanically
checks (the `topic-label` title), and what Perceptis calls the single biggest content fix.

---

## FREE (the lint never fails on these — the design contract still applies)

FREE means **`lint-deck.py` will not fail you on an H or Q rule**. It does not mean "no opinion":
`SKILL.md` §Composition is the design contract, and the `[note]` lines lint prints come straight from
it. The composition rules that used to be FREE notes are now the hard **Q3** gate (repeated family,
equal-card grid, kicker budget, identical density) — see the Q section above.

- **Emoji as icons:** now allowed (raster PDF is a screenshot, so emoji render next to text correctly; PPTX keeps real text and modern Office renders emoji). But **geometry or numerals usually read as stronger design** — an emoji icon rarely beats a 8px dot + label.
- **Equal-card grids:** now a **Q3 hard gate** — `.grid` + equal `.card`s at most once per deck,
  never on page 2. Prefer an asymmetric split (1.6 : 1) or one hero + 2–3 small, so one card clearly
  owns the message.
- **Kicker counts:** now a **Q3 hard gate** — ≤2 kicker/eyebrow per deck, cover = 0, because a
  kicker on every page **erases its own signal**.
- **Family rotation:** now a **Q3 hard gate** — one family per page, no repeats, not even adjacent
  (§Composition #1). Covers once; bleed images at most once. That is what keeps slides from feeling
  like "copied cards".
- **Density:** adjacent pages must not have the same block/text count (Q3); per-page ceilings that
  read well — `lede ≤ 62ch`, lists ≤4 items, tables 3–6×4, steps ≤5, timeline dots ≤6, roadmap ≤4
  lanes × 2–3 items. Longer content → split the page.
- **Cover / motion / alignment:** left-aligned or split covers read more editorially than centered kickers with pill rows; motion stays low (default `MOTION=2`) because the PDF is a static snapshot (LibreOffice doesn't run CSS/JS).

---

## Quick checklist (before `artifact.import`)

- [ ] No `gradient-text` anywhere in the slides.
- [ ] No `box-shadow` / `backdrop-filter` / `mix-blend-mode` / `<canvas>` / `http(s)` image `src` in slide markup.
- [ ] Giant type (`≥48px`) has `line-height ≥1.15`; tracking no tighter than `-0.04em`; no `min-width` inside slides; no `position:` on the `<section>` itself.
- [ ] No raw `#[0-9a-f]` hex inside any `<section>` — only `var(--…)` tokens, `rgba`, or `transparent`.
- [ ] No font outside H6's table — shipped families (`Inter` / `Noto Sans SC` / `Noto Serif SC` / `JetBrains Mono` / `Playfair Display` / `Space Grotesk` / `IBM Plex Mono` / `Archivo Black`) or a platform fallback.
- [ ] Charts are inline `<svg>` from `references/graphics.md` with real values; no bare-div bar/line charts (or mark a deliberate non-chart with `data-chart` on the figure).
- [ ] A slot-contract page (`data-slot`) fits its family ceilings — run `slotfit.py validate` or let H8 catch it; shrink the type, then the copy, then a different family.
- [ ] Q1: body/headings clear 4.5:1 (3:1 at ≥32px); Q2: body ≥16px, captions ≥12px; Q3: families rotate, ≤1 equal-card grid (not on page 2), ≤2 kickers, neighbours differ in density; Q4: no filler / unsourced growth figure / topic-label title.
- [ ] Q9: no 3-page run of the same bullet list; Q10: neighbouring pages step >10% in density; Q11: ≤2 kicker/eyebrow **elements** per page and no more labels than pages; Q12: ≤3 accent units per page (60-30-10; a `data-chart`/`data-graphic` subtree counts as one); Q13: ≥3 distinct font sizes per page; Q14: every author margin/padding/gap on the 8pt grid; Q15: absolutely positioned text stays inside the 96/72/40px safe margins.
- [ ] One idea per page; **every page a different family** (no repeats at all); ≤1 equal-card grid and not on page 2; kicker on ≤2 pages; sources on figures; concrete verbs, no "Unleash / Elevate".
- [ ] The negative list: no italic-serif title tail, no accent bar + ALL-CAPS eyebrow on every card, no box-in-box "dashboard" for every number, no cream-background + default accent gradient; titles are assertions, not noun labels.

See also: `references/blocks.md` (the block model) and `references/layouts.md` (the layout family catalogue).
