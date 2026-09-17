# Authoring guide

How to turn a user request ("make me a deck about X") into a finished
html-ppt slides. Follow these steps in order.

## 1. Understand the slides

Before touching files, clarify:

1. **Audience** — engineers? designers? executives? consumers?
2. **Length** — 5 min lightning? 20 min share? 45 min talk?
3. **Language** — Chinese, English, bilingual? (Noto Sans SC is preloaded.)
4. **Format** — on-screen live, PDF export, or a projected talk?
5. **Tone** — clinical / playful / editorial / cyber?

The audience + tone map to a theme; the length maps to slide count; the
format maps to runtime features (live → notes + T-cycle; PDF → page-break
CSS, already handled in `base.css`).

## 2. Pick a theme

Use `references/themes.md`. When in doubt:

- **Engineers** → `catppuccin-mocha` / `tokyo-night` / `dracula`.
- **Designers / product** → `editorial-serif` / `aurora` / `soft-pastel`.
- **Execs** → `minimal-white` / `arctic-cool` / `swiss-grid`.
- **Consumers** → `xiaohongshu-white` / `sunset-warm` / `soft-pastel`.
- **Cyber / CLI / infra** → `terminal-green` / `blueprint` / `gruvbox-dark`.
- **Pitch / bold** → `neo-brutalism` / `sharp-mono` / `bauhaus`.
- **Launch / product reveal** → `glassmorphism` / `aurora`.

Wire the theme as `<link id="theme-link" href="../assets/themes/NAME.css">`
and list 3-5 alternatives in `data-themes` so the user can press T to audition.

## 3. Outline the slides

A solid 20-minute talk is usually:

```
cover → toc → section-divider #1 → [2-4 body pages] →
section-divider #2 → [2-4 body pages] → section-divider #3 →
[2-4 body pages] → cta → thanks
```

Pick 1 layout per page from `references/layouts.md`. Don't repeat the same
layout twice in a row. An 8-page slides needs ≥4 families. **Never** make
three consecutive pages of `.grid.g3` cards — that is the default slop.

Default families that look finished (rotate, do not stack):

| job | layout |
|---|---|
| opener | `cover.html` (split / left-aligned, not centred pills) |
| one claim | `stat-highlight.html` |
| two ideas | `two-column.html` / `comparison.html` / `image-text-split.html` |
| process | `process-steps.html` / `timeline.html` |
| section break | `section-divider.html` |
| closer | `cta.html` / `thanks.html` |

`three-column.html` and `kpi-grid.html` are **asymmetric** now (2fr/1fr,
1 hero + 3 small). Do not flatten them back into equal cards.

## 4. Scaffold the slides

```bash
./scripts/new-deck.sh my-talk                    # base template -> examples/my-talk/
./scripts/new-deck.sh my-talk . -t pitch-deck    # full slide template, into ./my-talk/
./scripts/new-deck.sh my-talk ~/slides            # anywhere, inside the skill or not
```

This copies the chosen template into `<parent>/my-talk/index.html` and rewrites
every `assets/` reference to the prefix that is correct for **that** location,
then verifies each one resolves before reporting success. Add/remove
`<section class="slide">` blocks to match your outline.

## 5. Author each slide

For each outline item:

1. Open the matching single-page layout, e.g. `templates/single-page/kpi-grid.html`.
2. Copy the `<section class="slide">…</section>` block.
3. Paste into your slides.
4. Replace demo data with real data. Keep the class structure intact.
5. Set `data-title="..."` (used by the Overview grid).
6. Add `<div class="notes">…</div>` with speaker notes.

### Branding the slides with a logo

Declare it **once** on `<body>`, not per slide:

```html
<body data-logo="logo.svg" data-logo-position="bottom-right" data-logo-size="40px">
```

Position is one of `top-left` / `top-right` / `bottom-left` / `bottom-right`
(default `top-right`); `data-logo-size` sets the height. Drop the logo from an
individual slide with `<section class="slide" data-no-logo>` — the cover usually
already shows the brand at full size.

The image path is resolved relative to the slides's own HTML file, so keep the
file next to `index.html` (`examples/my-talk/logo.svg` → `data-logo="logo.svg"`).
Never hand-edit the `../` depth in asset paths — see the rule in section 10.

If the four presets don't fit, write the element yourself inside `.deck`:
`<img class="slides-logo" data-pos="top-left" src="logo.svg" alt="">`. That works
with `runtime.js` absent entirely, since the styling lives in `base.css`.

## 6. Add animations sparingly (export-first)

PDF / PPTX / LibreOffice capture a **static frame**. JS counters, canvas FX
and animation `from { opacity: 0 }` do not survive export.

Rules of thumb:

- Default: **no animation**. MOTION dial is 2.
- If the live stage wants one accent: Cover/title `rise-in` or `blur-in`.
- Never `stagger-list` as the only way a list becomes visible — print CSS
  freezes animations, but the DOM text must already be the final copy.
- Stat pages: put the real number in the markup (`<span class="counter" data-to="42">42</span>`), not `0`.
- Skip `perspective-zoom` / `cube-rotate-3d` / `typewriter` / `confetti-burst`
  unless the user asked for a theatrical live slides. They print as the end
  state or empty.

Pick **one** accent animation per slide, or none. Everything else calm.

## 7. Chinese + English slides

- Fonts are already imported in `fonts.css` (Noto Sans SC + Noto Serif SC).
- Use `lang="zh-CN"` on `<html>`.
- For bilingual titles, stack lines: `<h1 class="h1">主标题<br><span class="dim">English subtitle</span></h1>`.
- Keep English subtitles in a lighter weight (300) and dim color to avoid
  visual competition.

## 8. Review in-browser

```bash
open examples/my-talk/index.html
```

Walk through every slide with ← →. Press:

- **O** — overview grid; catch any layout clipping.
- **T** — cycle themes; make sure nothing looks broken in any theme.
- **S** — open speaker notes; verify every slide has notes.

## 9. Export to PNG

```bash
# single slide
./scripts/render.sh examples/my-talk/index.html

# all slides (autodetect count by looking for .slide sections)
./scripts/render.sh examples/my-talk/index.html all

# explicit slide count + output dir
./scripts/render.sh examples/my-talk/index.html 12 out/my-talk-png
```

Output is 1920×1080, and it stays 16:9: this skill makes slidess only, so there is no portrait/
小红书 branch here. If the user wants a 竖版图 or 信息图, that is a different artifact (see SKILL.md §Scope).

## 10. What to NOT do

- Don't hand-author from a blank file.
- Don't use raw hex colors in slide markup. Use tokens.
- Don't load heavy animation frameworks (no GSAP, no Motion, no Chart.js
  CDN unless the user asked for a chart page). Everything stays in the CSS/JS
  that already ships.
- Don't ship three equal cards, four equal KPIs, or emoji icons as the page.
- Don't put the real content only in an animation start state (`opacity:0`).
- Don't add more than one new template file unless a genuinely new layout
  type is needed. Prefer composition.
- Don't delete slides from the showcase slides.
- **Don't put presenter-only text on the slide.** Any descriptive text,
  narration cues, or explanations meant for the speaker (e.g. "这一页的重点是…",
  "Note: mention X here", small grey captions explaining the slide's purpose)
  MUST go inside `<div class="notes">`, not as visible elements. The `.notes`
  div is hidden (`display:none`) and only shown via the S overlay. Slides
  should contain ONLY audience-facing content.

## Troubleshooting

- **Theme doesn't switch with T**: check `data-themes` on `<body>` and
  `data-theme-base` pointing to the themes directory relative to the HTML
  file.
- **Fonts fall back**: make sure `fonts.css` is linked before the theme.
- **Chart.js colors wrong**: charts read CSS vars in JS; make sure they run
  after the DOM is ready (`addEventListener('DOMContentLoaded', …)`).
- **PNG too small**: bump `--window-size` in `scripts/render.sh`.
