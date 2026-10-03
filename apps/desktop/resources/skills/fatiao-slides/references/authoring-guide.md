# Authoring guide

How to turn a user request ("make me a deck about X") into a finished
fatiao-slides deck. Follow these steps in order. All commands go through the
launcher (`deck.ps1` on Windows, `deck.sh` on macOS/Linux) — the target machine
has no `python` on PATH, the launcher resolves the app's own interpreter.

Every command below calls the skill through `$SKILL`, this skill's own folder — set it once per shell:

```bash
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-slides"   # PowerShell: $env:SKILL = "$env:APPDATA\Fatiao\agent\skills\fatiao-slides"
# macOS: SKILL="$HOME/Library/Application Support/Fatiao/agent/skills/fatiao-slides"
```

## 1. Understand the deck

Before touching files, clarify:

1. **Audience** — engineers? designers? executives? consumers?
2. **Length** — 5 min lightning? 20 min share? 45 min talk?
3. **Language** — Chinese, English, bilingual? (Noto Sans SC is preloaded.)
4. **Format** — on-screen live, PDF export, or a projected talk?
5. **Tone** — clinical / playful / editorial / cyber?

The audience + tone map to a theme; the length maps to slide count. The
deliverable is always the same: one fixed-canvas `.html` that exports to PDF
(one page per screenshot) and PPTX (editable text).

## 2. Decide the theme (the tool does, the user does not)

There is no preview-and-pick step: do not generate cover previews and do not ask
the user to choose a style. Decide from the Design Read and scaffold:

```bash
"$SKILL/deck.sh" scaffold --audience tech-share --out slides.html   # the audience line picks the theme
"$SKILL/deck.sh" scaffold --theme aurora --out slides.html          # or a theme the user named
```

`--audience <kind>` walks that audience's line in SKILL.md's theme map, so two
decks made in one session do not come out identical. When the user has already
named a look, honour it with `--theme`. `references/themes.md` has the full
catalog — `deck.py themes` lists the ids, `deck.py stats` prints the measured counts.

The theme is applied by the scaffolder (`--theme NAME` / `--audience KIND`),
which inlines `base.css` + the theme + `fonts.css` into one `<style>`. Do **not**
hand-write `<link rel="stylesheet">`: the deliverable must stay a single
self-contained file (SKILL.md §Editor contract).

## 3. Outline the deck

A solid 20-minute talk is usually:

```
cover → [2-4 body pages] → section-break → [2-4 body pages] → cta-closing
```

Pick 1 family per page from `references/layouts.md`. Don't repeat the same
family twice in a row, and an 8-page deck needs ≥4 families. **Never** make
three consecutive pages of `.grid.g3` cards — that is the default slop.

Default families that look finished (rotate, do not stack):

| job | family |
|---|---|
| opener | `cover-split` (split / left-aligned, not centred pills) |
| one claim | `hero-number` |
| two ideas | `dual-compare` / `compare-weighted` |
| process | `steps-vertical` / `flow-pipeline` |
| timeline | `timeline-h` |
| quote | `quote-large` |
| table | `table-sparse` |
| images | `mosaic` / `bleed-image` |
| closer | `cta-closing` / `section-break` |

`three-column` and `kpi-grid` are **asymmetric** now (2fr/1fr, 1 hero + 3
small). Do not flatten them back into equal cards.

## 4. Scaffold the deck

```bash
"$SKILL/deck.sh" scaffold --audience tech-share --out slides.html   # rotates that audience's themes
"$SKILL/deck.sh" scaffold --theme aurora --out slides.html          # or name one explicitly
"$SKILL/deck.sh" scaffold --layout hero-number --out one.html       # single-family starter
```

The starter already ships five pages in five different families
(`cover-split`, `hero-number`, `asym-2-1`, `steps-vertical`, `cta-closing`).
Replace the copy, keep the families.

## 5. Author each slide

For each outline item:

1. Open the matching single-page layout, e.g. `templates/single-page/hero-number.html`.
2. Copy the `<section class="slide">…</section>` block into `slides.html`.
3. Replace the demo data with real data. `hero-number` and `asym-2-1` expose
   `data-slot` text elements with a capacity contract — fill those, or validate the copy
   with `deck.py fit validate <family> copy.json` before you write it (`references/slots.md`).
4. Set `data-title="..."` on the section (the app's filmstrip reads it).

### Branding with a logo

Declare it **once** on the body, not per slide. The logo file must be inlined by
`deck.py inline` like any other image (the R16 gate reads `data-logo` too — quoted or
not — and the same pass rewrites it) — a relative path ships a broken deck:

```html
<body data-logo="logo.svg" data-logo-position="bottom-right" data-logo-size="40px">
```

Position is `top-left` / `top-right` / `bottom-left` / `bottom-right`
(default `top-right`); `data-logo-size` sets the height. Drop the logo on one
slide with `<section class="slide" data-no-logo>`.

## 6. Motion: none

Animations are not part of this skill: PDF is one screenshot per page and PPTX
is a static picture per figure, so anything that moves is lost on export. Never
put the real number, title or list only in an animation start state — the
resting frame must already be the finished design.

## 7. Chinese + English

- Fonts are already imported in `fonts.css` (Noto Sans SC + Noto Serif SC).
- Use `lang="zh-CN"` on `<html>`.
- For bilingual titles stack the lines:
  `<h1 class="h1">主标题<br><span class="dim">English subtitle</span></h1>`.
- Keep English subtitles in a lighter weight (300) and a dim colour.

## 8. Check, then import

```bash
"$SKILL/deck.sh" inline slides.html          # local images -> data URLs (4MB / 24MB)
"$SKILL/deck.sh" check slides.html           # lint H1-H8 + "every image is inlined"
"$SKILL/deck.sh" lint slides.html --fix-plan # only when check failed: what to fix, per slide
```

Then the render gate (`references/review.md`): `review render slides.html --out .review/`,
record one verdict per page after looking at `pages/page-N.png`, and `review finalize` —
**`artifact.import` only after `finalize` exits 0**. `review render` uses the Chromium
the app already ships; there is no 600MB install on this path.

## 9. Export

Exports happen in the app's editor: **PDF first, PPTX second**. The PDF is one
screenshot per page (fidelity-first); the PPTX keeps the text editable and is
rendered by the viewer's own fonts, so CJK line breaks can shift — check the
exported file if the deck is text-dense. This skill does not render HTML to
images itself, and it never writes `.pptx` from scratch. `pptx_render.py`
(LibreOffice) exists only for **reading** an existing `.pptx` you were given.

## 10. What NOT to do

- Don't hand-author from a blank file — scaffold first.
- Don't import before `deck.py review finalize` exits 0.
- Don't use raw hex colours in slide markup; use tokens (`var(--fg)`, …).
- Don't load animation frameworks or CDN chart libraries. Charts ship as inline
  SVG from `references/graphics.md` (the export contract), not as live JS.
- Don't ship three equal cards, four equal KPIs, or emoji icons as the page.
- Don't put the real content only in an animation start state.
- Don't add more than one new template file unless a genuinely new layout is
  needed. Prefer composition.
- **Slides carry audience-facing content only.** Never leave briefing text on a
  page: narration cues meant for whoever presents belong in your own notes.

## Troubleshooting

- **`no python interpreter found`** — the app's runtime has not been created yet.
  Run `deck.py doctor` (through the launcher) to see every candidate path; the
  knowledge pack creates its runtime on first use.
- **Fonts fall back** — `fonts.css` is a CDN `@import`; offline, exports fall back
  to system fonts and PPTX metrics follow the fallback. The live stage is always
  correct.
- **`deck.py lint` PASS but the page looks wrong** — lint covers the
  objective H1–H8 rules. Overflow/overlap/empty pages still need the render + review flow
  (`deck.py review render` → `record` → `finalize`, `references/review.md`).
