# Constraints — HARD vs FREE

There are seven hard rules. Everything else is taste advice (see **FREE** below).
`scripts/lint-deck.py` (through `deck.py lint`) enforces **only** H1–H7 (fail-closed). Taste violations never
fail the lint. H5 is the canvas rule: pages loose in `<body>` are measured against the whole document, so the
exported PPTX prints text on top of itself.

Two of them are anti-evasion rules, because a rule that only reads inline `style="…"` is a rule the model
can bypass by moving declarations into the document's own `<style>` block: H3 (type) and H4 (colours) are
also evaluated on the CSS rules a slide element actually matches. Selector inference covers **single-class**
(`.big{…}`), **compound** (`.a.b{…}`), **id** (`#big{…}`), **attribute** (`[data-big]{…}`, `[data-x="y"]{…}`)
and **plain pseudo-class/element** (`.big:hover{…}`, `.big::before{…}`) selectors, and reads attributes
case-insensitively with either quote style, as HTML requires. Declarations are merged with real CSS
precedence (`!important` first, then source order, then inline style) and `var(--…)` values resolve
against the document's own custom properties — `.big{font-size:96px!important}` is not overridden by a
later `.small{font-size:24px}` on the same element, and `font-size:var(--fs)` is not a hiding place.
Declared ceiling: element-only rules (`h1{…}`), descendant/child chains (`.hero .caption`) and functional
pseudo-classes (`:not(…)`) are not attributed to any element — a static pass cannot know which element wins,
and guessing produced false positives on the shipped templates. The inlined design system that
`assemble_deck.py` writes carries the `html-ppt ::` banner and is skipped wholesale — fonts.css / base.css /
themes are the design system's own rules, and flagging them made every template-generated slides fail.

---

## HARD (export-forced; violated = broken PDF or PPTX)

### H1 — No `gradient-text` / `background-clip:text`

Reject: `class="gradient-text"`, `background-clip: text`, `background-clip:text`, `-webkit-background-clip: text` (case-insensitive).

**This includes the class route.** A class whose rule declares `background-clip:text` — the bundled
`animations.css` defines two, `gradient-text` and `anim-gradient-flow` — is the same failure with a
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
- `<img src="http://…">` or `<img src="https://…">` (remote fetch at export time — missing or blocked). Local `src="foo.png"` and `data:` / `src="assets/…"` are fine (they get inlined by `inline_images.py`).

WHY: The print CSS path and the Office XML path cannot carry these primitives. `box-shadow` becomes a **solid grey rect**; `backdrop-filter` and `mix-blend-mode` are ignored or composited wrong; `<canvas>` is a bitmap that neither pipeline serializes; external URLs are fetched (or not) at export time — offline builds break. Use `border:1px solid var(--border)` for elevation, `background:var(--surface)` / `var(--bg-soft)` for tint, and **local images inlined to base64**.

Failed symptom if violated: grey boxes, no blur, missing images, empty canvas in exported files. Single-file slides must stay self-contained.

### H3 — Export-safe type

This is a box-geometry constraint: Fatiao measures Chromium boxes and writes those boxes into PPTX. The Office renderer then draws its **own** line box (~1.2×). A box that hugs the glyphs on screen will **wrap or overrun** in PPTX after font substitution (CJK → YaHei/SimSun).

Rules (checked on **inline `style="…"`** inside a `section.slide` **and on any CSS rule the element
matches** — single-class (`.big`), compound (`.a.b`), id (`#big`), attribute (`[data-big]`) and plain
pseudo-class (`.big:hover`) selectors; merged with `!important`/source-order/inline precedence and with
`var(--…)` resolved; the shell outside the slides is not checked):

- **(a)** If `font-size: Npx` with **N ≥ 48** (whether written as the longhand or inside a `font:` shorthand such as `font:700 48px/1.0 …`), then `line-height` on the same element must be **≥ 1.15**. Rejects a `line-height:1.0`, `line-height:0.82`, etc. (Giant 140–200px figures with `line-height:0.82` overrun the line box and **cover the headline underneath**.)
- **(b)** If `letter-spacing` is present on the same element, its value must be **no tighter than `-0.04em`** (i.e. `-0.03em` is allowed; `-0.05em` / `-8px` on a 200px figure hugs "120" tightly enough that **PPTX breaks the line** after font substitution).
- **(c)** `min-width` is forbidden on any element inside a slide (e.g. `min-width:140px` on a flex child stretches the measured box and **pushes the sibling half a screen away** — unit labels "英寸"/"¥" landing far from the number). Reserve space with `padding` on the element itself, not with `min-width` on a flex child.
- **(d)** Inline `position:` on the `<section class="slide">` element itself is forbidden. `.slide` is already `position:absolute; inset:0` in `assets/base.css`; overriding it to `relative` rebuilds the containing block from content height and **every absolutely-positioned child collapses into a pile**.
- **Extra guidance (already covered by H3 context, not a separate lint rule):**
  - Text that must stay on one line → `white-space:nowrap` **plus** `padding-right:0.12em` so the substituted font still fits the measured box.
  - Never stack `position:absolute` text on top of other text — print and PPTX will overlap.
  - For giant figures, use `line-height:1.15` **plus** `padding-bottom:0.06em` so the descender doesn't clip.

Why these numbers: they are the thresholds where past slides measurably overflowed in LibreOffice after font substitution. Staying above them keeps the measured Chromium box conservative enough for the PPTX box.

### H4 — Colours via tokens (no raw hex in slide markup)

Reject: any literal `#[0-9a-f]{3,8}` (case-insensitive, 3–8 hex digits) **inside** `<section class="slide">…</section>` (style attribute, inline `<style>`, or text), **or** declared by a simple CSS rule the element matches (`.brand{color:#7aa2f7}`, `.a.b{…}`). Checked only inside the slides — theme files, `assets/base.css`, and the slides chrome outside the slide may use hex freely, and a class rule no slide element wears is left alone.

Allowed inside slides: `var(--bg)` / `var(--bg-soft)` / `var(--surface)` / `var(--surface-2)` / `var(--border)` / `var(--border-strong)` / `var(--text-1)` / `var(--text-2)` / `var(--text-3)` / `var(--accent)` / `var(--accent-2)` / `var(--accent-3)` / `var(--grad)` / `var(--grad-soft)` / `var(--good)` / `var(--warn)` / `var(--bad)` / `var(--radius*)` / `var(--shadow*)`, `rgba(...)`, `transparent`, `currentColor`, `inherit`.

WHY: Themes swap by overriding `:root` only. A raw `#RRGGBB` in slide markup **cannot be themed** and breaks the "one theme swap, whole slides re-coloured" contract. Tokens also keep the palette intentional — you won't accidentally add a fourth blue.

### H5 — The pages live in a `.deck` canvas (fixed 1920×1080)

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

### H6 — Only shipped fonts (font whitelist)

Reject: any `font-family` (or `@import` `family=`, a stylesheet `<link href="…">`, or the family inside a
`font:` shorthand) naming a family that is **not** in the table below. Only real declarations are read — a
`<style>` block, a `style="…"` attribute, or an SVG `font-family="…"` presentation attribute. Text is never
read as a declaration: a slide whose **visible text** quotes `font-family: Roboto` (a CSS code sample) is not a
violation, nor is an attribute value that merely *contains* the text — an `<a href="…?family=Roboto">` link
URL, a `<meta content="…family=Roboto…">` description or a `data-note="font-family: Lobster"` note is not a
font declaration (issue #7 R10 re-audit).
Fail-closed: a font the skill does not ship cannot be loaded at export time — the renderer falls back to a
system face, PPTX re-measures every line box with it, and the title wraps. Every hit prints a
**metric-compatible** suggestion from the same table.

Shipped (imported by `assets/fonts.css`): **Inter**, **Noto Sans SC**, **Noto Serif SC**, **JetBrains Mono**,
**Playfair Display**, **Space Grotesk**, **IBM Plex Mono**, **Archivo Black**. Also accepted: the display faces the
shipped theme stacks name — **Latin Modern Roman**, **Oswald** — and the platform/system fallbacks the design
system itself uses: `-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, `Helvetica`, `Helvetica Neue`, `Arial`,
`Georgia`, `Times New Roman`, `Tahoma`, `Verdana`, `Trebuchet MS`, `Courier New`, `Menlo`, `SFMono-Regular`,
`SF Mono`, `PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei`, `SimSun`, plus the generic keywords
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

### H7 — Charts are native: inline SVG with real values

Reject: a hand-drawn chart — **≥3 sibling `<div>`/`<span>` under one parent whose styles differ only in the
size axis (`height`/`min-height`/`width`/`min-width`, each counted whether it is inline or declared by a class
the bar wears; at least two distinct values)** with no `data-chart` marker on the figure or an ancestor. Colour
and margin differences do not hide the group. Such a figure is a
picture of a chart: the export carries no numbers, the bars cannot be re-scaled or verified, and the PPTX gets
a pile of rectangles.

Charts must be **inline SVG** built from the data, per `references/graphics.md` (`chart-bars.html` /
`chart-trend.html` are the anchors): one `<rect>`/`<polyline>` per value, the real number in a `<text>` or the
HTML beside it, `role="img"` + `aria-label` carrying the sentence. A layout that intentionally looks like
bars but is not data (decoration, a meter, a logo) can be marked with `data-chart` on the figure or any
ancestor. A slide that already ships the values in a real `<table>` is not flagged — the numbers are in the
export, and the divs are illustration (the shipped `chart-line.html` is exactly that shape).

WHY: ppt-master's hard rule is "never let the model redraw a chart"; native objects keep the numbers
verifiable. This rule only exists from issue #7 R10 on — the legacy chart templates predate it.

Failed export symptom if violated: the chart survives as a picture with no data, or as loose rectangles that
re-flow after font substitution.


---

## FREE (the lint never fails on these — the design contract still applies)

FREE means **`lint-deck.py` will not fail you**. It does not mean "no opinion": `SKILL.md`
§Composition is the design contract, and the `[note]` lines lint prints come straight from it.
Layout repetition is the taste mistake users actually notice, so §Composition states it as a rule.

- **Emoji as icons:** now allowed (raster PDF is a screenshot, so emoji render next to text correctly; PPTX keeps real text and modern Office renders emoji). But **geometry or numerals usually read as stronger design** — an emoji icon rarely beats a 8px dot + label.
- **Equal-card grids:** `.grid.g3` / `.grid.g4` of equal cards tend to **say nothing** (three parallel statements = no hierarchy). Budget: **at most once per slides, never on page 2** (§Composition #3). Prefer an asymmetric split (1.6 : 1) or one hero + 2–3 small, so one card clearly owns the message.
- **Kicker counts:** guidance is ≤1 kicker per 3 slides, cover = 0 — because a kicker on every slide **erases its own signal**. If your story truly needs more kickers, use them; the lint won't complain.
- **Family rotation:** one family per page, no repeats — not even adjacent (§Composition #1). Covers once; bleed images at most once. That is what keeps slides from feeling like "copied cards".
- **Density:** per-page ceilings that read well — `lede ≤ 62ch`, lists ≤4 items, tables 3–6×4, steps ≤5, timeline dots ≤6, roadmap ≤4 lanes × 2–3 items. Longer content → split the page.
- **Cover / motion / alignment:** left-aligned or split covers read more editorially than centered kickers with pill rows; motion stays low (default `MOTION=2`) because the PDF is a static snapshot (LibreOffice doesn't run CSS/JS).

---

## Quick checklist (before `artifact.import`)

- [ ] No `gradient-text` anywhere in the slides.
- [ ] No `box-shadow` / `backdrop-filter` / `mix-blend-mode` / `<canvas>` / `http(s)` image `src` in slide markup.
- [ ] Giant type (`≥48px`) has `line-height ≥1.15`; tracking no tighter than `-0.04em`; no `min-width` inside slides; no `position:` on the `<section>` itself.
- [ ] No raw `#[0-9a-f]` hex inside any `<section>` — only `var(--…)` tokens, `rgba`, or `transparent`.
- [ ] No font outside H6's table — shipped families (`Inter` / `Noto Sans SC` / `Noto Serif SC` / `JetBrains Mono` / `Playfair Display` / `Space Grotesk` / `IBM Plex Mono` / `Archivo Black`) or a platform fallback.
- [ ] Charts are inline `<svg>` from `references/graphics.md` with real values; no bare-div bar/line charts (or mark a deliberate non-chart with `data-chart` on the figure).
- [ ] One idea per page; **every page a different family** (no repeats at all); ≤1 equal-card grid and not on page 2; kicker on ≤2 pages; sources on figures; concrete verbs, no "Unleash / Elevate".

See also: `references/blocks.md` (the block model) and `references/layouts.md` (the layout family catalogue).
