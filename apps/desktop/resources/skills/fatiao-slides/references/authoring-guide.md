# Authoring guide

How to turn a user request ("make me a deck about X") into a finished
fatiao-slides deck. Follow these steps in order. Every step is a host tool call — there is
no shell step in the product path, and no Python interpreter or system browser is needed.

## 1. Understand the deck

Before touching files, clarify:

1. **Audience** — engineers? designers? executives? consumers?
2. **Length** — 5 min lightning? 20 min share? 45 min talk?
3. **Language** — Chinese, English, bilingual? (Noto Sans SC is preloaded.)
4. **Format** — on-screen live, PDF export, or a projected talk?
5. **Tone** — clinical / playful / editorial / cyber?

The audience + tone are what you hand the tool; with no user pick it maps them to a theme.
The length maps to the page count. The deliverable is always the same: one fixed-canvas `.html`
that exports to PDF (one page per screenshot) and PPTX (editable text).

## 2. Check the engine, then pick the look, then scaffold

`deck.status` first — a degraded engine stops the task (SKILL.md §Hard rule):

```text
deck.status()
```

Then run the picker (SKILL.md §Style) so the user owns the skin and the narrative emphasis,
while `deck.scaffold` composes the page sequence live from **all 37 families**:

```text
deck.themes()                              # no argument -> the 9 visual-style categories
# ask the user which category they want
deck.themes({ category: "dark-tech" })     # -> that category's themes
deck.preview({ themes: ["dracula", "tokyo-night"] })   # one 1920×1080 cover PNG per candidate
# call artifact.import({ path: <each png>, preferFile: true }) so the user SEES the covers
# ask which theme they want
deck.scaffold({ path: "slides.html", brief: "…", audience: "tech-share", pageCount: 8,
                theme: "dracula", emphasis: "data" })
→ { path: "slides.html", theme: "dracula", themeReason: "…", themeSource: "explicit",
    pages: [ { role: "cover", family: "cover-split", headline: "…" }, … ] }
```

The **escape hatch** is a user who says "你决定 / 随便 / you pick": skip the picker and call
`deck.scaffold({ path, brief, audience })` with **no `theme` and no `emphasis`**. **The engine
then selects from all 52 themes** and from all 37 families, content-first, and returns the theme
plus the reason — read `themeReason` and put the theme name in the Design Read comment. When the
user names a look or a theme, honour it (pin `theme` in the picker, or pass it straight to
`deck.scaffold`); never hand-edit the inline `<style>` block. `references/themes.md` is the
catalog; the tool catalog prints all
52 theme ids and 37 families, so the docs and the code cannot drift.

The starter is a single self-contained file: the tool inlines the base CSS + the theme +
the webfont imports into one `<style>`. Do **not** hand-write `<link rel="stylesheet">`:
the deliverable must stay a single self-contained file (SKILL.md §Editor contract).

## 3. Read the plan

`deck.scaffold` already returns the outline as `role → family`, chosen from all 37 families
by page semantics (and the `emphasis` bias when one was picked), with no repeats, no adjacent
repeats, fixed cover/closing duties and ≥6 distinct families. Keep those families; replace the copy. A solid 20-minute talk is usually:

```
cover → [2-4 body pages] → section-break → [2-4 body pages] → cta-closing
```

If you add or move pages by hand, re-pick families so no family repeats or sits next to
itself — `deck.check`'s Q3 gate enforces that, and `deck.render` reports the blank bands a
half-empty page leaves. **Never** make three consecutive pages of `.grid.g3` cards — that is
the default slop.

## 4. Author each slide

For each page in the plan:

1. Open the matching single-page layout for reference, e.g. `templates/single-page/hero-number.html`.
2. Keep the section structure the starter wrote and copy a family's inner markup from its template.
3. Replace the demo data with real data (`hero-number` and `asym-2-1` expose `data-slot`
   text elements with a capacity contract — fill the text, keep the boxes).
4. Set `data-title="..."` on the section (the app's filmstrip reads it).

Use `write`/`edit` for the file; everything stays in the session cwd. Never write into the
skill folder — `write` is denied there and `artifact.import` cannot read it.

### Branding with a logo

Declare it **once** on the body, not per slide. The logo must be an inline `data:` URL, like
any other image (the gate reads `data-logo` too — quoted or not) — a relative path ships a
broken deck:

```html
<body data-logo="data:image/svg+xml;base64,…" data-logo-position="bottom-right" data-logo-size="40px">
```

Position is `top-left` / `top-right` / `bottom-left` / `bottom-right` (default `top-right`);
`data-logo-size` sets the height. Drop the logo on one slide with
`<section class="slide" data-no-logo>`.

## 5. Motion: none

Animations are not part of this skill: PDF is one screenshot per page and PPTX is a static
picture per figure, so anything that moves is lost on export. Never put the real number,
title or list only in an animation start state — the resting frame must already be the
finished design. `deck.check` fails `data-anim` / `anim-*` / animation CSS.

## 6. Chinese + English

- Fonts are already imported in `fonts.css` (Noto Sans SC + Noto Serif SC).
- Use `lang="zh-CN"` on `<html>`.
- For bilingual titles stack the lines:
  `<h1 class="h1">主标题<br><span class="dim">English subtitle</span></h1>`.
- Keep English subtitles in a lighter weight (300) and a dim colour.

## 7. Check, render, finalize

```text
deck.check({ path: "slides.html" })      # static + computed gates, incl. "every image is inlined"
deck.render({ path: "slides.html" })     # screenshot + measure every page -> .review/
deck.finalize({ path: "slides.html" })   # ok:true = safe to import
```

`deck.check` is the single gate call — do not run a separate lint step to confirm it. Fix
every blocker/major finding and re-run until it is clean, then render. **`artifact.import`
only after `deck.finalize` returns `ok: true`.** The renderer is the Chromium the app
already ships; there is no 600 MB install on this path and nothing is downloaded.

## 8. Export

Exports happen in the app's editor: **PDF first, PPTX second**. The PDF is one screenshot
per page (fidelity-first); the PPTX keeps the text editable and is rendered by the viewer's
own fonts, so CJK line breaks can shift — check the exported file if the deck is
text-dense. This skill does not render HTML to images itself, and it never writes `.pptx`
from scratch. Export regression is not covered by tonight's `deck.finalize`; say so rather
than implying the export was checked.

## 9. What NOT to do

- Don't hand-author from a blank file — scaffold first.
- Don't import before `deck.finalize` returns `ok: true`.
- Don't use raw hex colours in slide markup; use tokens (`var(--fg)`, …).
- Don't load animation frameworks or CDN chart libraries. Charts ship as inline SVG from
  `references/graphics.md` (the export contract), not as live JS.
- Don't ship three equal cards, four equal KPIs, or emoji icons as the page.
- Don't put the real content only in an animation start state.
- Don't add more than one new template file unless a genuinely new layout is needed.
- **Slides carry audience-facing content only.** Never leave briefing text on a page:
  narration cues meant for whoever presents belong in your own notes.

## Troubleshooting

- **`degraded: true` from `deck.status`** — the engine is unavailable. Report the reason
  once and stop; do not retry or fall back to a shell/Python/system browser.
- **Fonts fall back** — `fonts.css` is a CDN `@import`; offline, exports fall back to system
  fonts and PPTX metrics follow the fallback. The live stage is always correct.
- **`deck.check` passes but the page looks wrong** — the static gate covers the objective
  rules. Overflow/overlap/empty pages are caught by `deck.render`; look at
  `pages/page-N.png` and re-render after the fix.
