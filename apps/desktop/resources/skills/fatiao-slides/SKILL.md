---
name: fatiao-slides
description: "**Read this file before writing any slides HTML** — a hand-rolled page of loose <section>s (`100vh` scroll deck, no `.deck` canvas) is not a slides file: it is measured against the whole document, so the PPTX prints its text on top of itself. Use this skill when the deliverable is a **slide presentation** — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 演讲稿 (the talk's slides). Always a **single .html file** edited in the app's slides editor, always a 16:9 1920×1080 slides — never .pptx. This skill makes SLIDES ONLY: it does not make 信息图 / infographics, 海报 / posters, 竖版图 / portrait images, 小红书图文 / social carousels, 落地页 / landing pages or 产品单页 / one-pagers — for those, say the request is outside this skill instead of producing a slides (long-form documents → fatiao-docs, tables → fatiao-sheets). Also use when reading an existing PowerPoint (.pptx) to extract its outline, notes or images, or when the user wants an existing .pptx modified in place."
license: MIT (html-ppt design system by lewis) + Fatiao editor contract
---

# Presentations are HTML (html-ppt inside Fatiao — 1920×1080 + runtime)

Design system from [html-ppt](https://github.com/lewislulu/html-ppt-skill)
(MIT, lewis): **36 themes**, **16 families**, **15 full slide templates**, token
CSS. Fatiao's WebDeckEditor runs it natively at **1920×1080 with runtime**.

| html-ppt (browser) | Fatiao WebDeckEditor |
|---|---|
| 1920×1080 + `runtime.js` scale | **1920×1080** — same canvas (do NOT rewrite to 1280×720) |
| Motion via CSS animations | **none** — animations cannot be exported, so the assembler ships no animation CSS |
| `.slide.is-active` overlay (runtime) | **runtime drives `.is-active`**; filmstrip also reads `data-page` |
| `fonts.css` CDN webfonts | **CDN `@import` allowed** on live stage (inlined `fonts.css` inside `<style>`) |
| `<script src="runtime.js">` | **inlined `<script>runtime.js</script>`** at end of body (file stays single-file) |

## Scope — slides only

This skill produces **slidess**: a sequence of 16:9 pages, meant to be presented or exported in
order. The canvas is always **1920×1080**. One idea per page.

It is **not** a general "make a nice HTML graphic" skill. If the request is one of these, say so and
do **not** build slides — they are the wrong artifact and the user will have to throw them away:

| Request | Why not this skill |
|---|---|
| 信息图 / infographic / 长图 | one tall graphic, not an ordered sequence of 16:9 pages |
| 海报 / 竖版图 / 小红书图文 / Instagram carousel | portrait output — the slide canvas is 16:9 and must stay that way |
| 落地页 / landing page / 产品单页 / one-pager | a web page, not slides: no page order |
| 报告 / 长文 / 文档 | use `fatiao-docs` |
| 表格 / 数据表 | use `fatiao-sheets` |

If the user asks for slides *and* one of the above, build the slides and say the other one is
outside this skill. `templates/full-decks/xhs-post/` is a portrait 小红书 template that ships with the
design system: **do not use it here** — it exists for the design system, not for this skill.

## What you produce

| The user wants | You do |
|---|---|
| Slides / 演示 / PPT | **Three cover previews first, then the pick** (§Style discovery) → outline as `page → family` (§Composition) → `assemble_deck.py` → replace copy page by page → `artifact.import { path }` |
| "A .pptx file" | Same HTML, then tell them: **导出 → PDF first, PPTX second** — do **not** write `.pptx` |
| To read an existing `.pptx` | `python scripts/pptx_read.py slides.pptx --outline` (`--notes`, `--images DIR`) |
| That existing `.pptx` edited in place | `python scripts/pptx_edit.py` |

`python-pptx` is preinstalled.

## Style discovery — show three looks, do not describe them

People recognise a design when they see it and cannot describe one in words, so **never ask the user to pick
a theme name, and never silently pick one yourself**. Build three real first slides and let them choose.
This step comes **before** composing anything, and the pick decides the theme for the whole deck; skip it only
when the user named a theme/look themselves or said they don't want options.

Always three, always different:

| slot | source |
|---|---|
| **safe** | a theme from the audience line in the map below, rotating within it (familiar, readable) |
| **bold** | a theme with its own display face — doc'd in the tool as “overrides `--font-display`” |
| **wildcard** | a second display-face theme, or a look you compose yourself from `references/graphics.md` + the tokens |

**Do not pick the three themes yourself and do not hardcode theme names.** 24 of the 39 themes carry a
display face, the slots rotate per project + audience, and repeating last session's trio is exactly what
makes the choice feel like a fixed menu. Three is the default; if the user asks for more options, run the
command again (or `--theme <one they named> --layout cover-split --out cover-N.html`) and offer that many.
One command writes all three covers — output goes into your **session cwd** (`preview/`), because a file
written inside the skill folder could never be imported:

```bash
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-slides"    # macOS: ~/Library/Application Support/Fatiao/agent/skills/fatiao-slides
python "$SKILL/scripts/assemble_deck.py" --audience tech-share --style-slots preview/
# -> preview/cover-1.html cover-2.html cover-3.html
#    stdout maps 1/2/3 -> safe/bold/wildcard + the theme behind each
```

The mapping is yours to read, not the user's to see. Edit each cover's copy to the deck's **real first slide**
— its actual title, subtitle and author/date from the brief, not the starter placeholder — then
`artifact.import` all three and `ask_user_question` (header "Style") in the same order as the filenames
(cover-1 = first option), describing them **by how they look** — never by theme id.

**The previews are slides, not mock-ups — never render process text on them.** No `Style A/B/C`, no theme
names or slugs, no `preview` / `template` / `option`, no notes about the briefing ("safe option", "for
internal use"). If a preview needs chrome, use real slides chrome: slides title, date, author, company, page
number. Read the rendered text before importing and fix anything internal.

If the user named a theme, honour it as one slot and build the other two around it (still one command per
slot: `--theme <theirs> --layout cover-split --out cover-1.html`, then `--style-slots preview/` for the rest). If
they say "you pick", skip the previews and use the audience line in the theme map.

## Composition — decide this before writing a single slide

Pick the families **first**, as `page → family`, and leave the list as a comment above `.deck`:

```html
<!-- 1 cover-split · 2 hero-number · 3 asym-2-1 · 4 steps-vertical · 5 cta-closing -->
```

Then write the slides. These six decide whether the slides read as *designed* or as *generated*:

1. **One family per page, no repeats** — never twice in the slides, never twice in a row. Five pages = five different families from the table below.
2. **Pick the family from what the page says**, not from what is easiest to type. One number → `hero-number`. A process → `steps-vertical` / `flow-pipeline`. Two options → `dual-compare` / `compare-weighted`. Past events → `timeline-h`. Images → `mosaic` / `bleed-image`. A table → `table-sparse`. A sentence used as evidence → `quote-large`. A closing ask → `cta-closing`.
3. **A `<div class="grid gN">` of equal `.card`s is the generated look.** Use it at most once per slides, and never on page 2.
4. **Copy the family's markup, do not invent a layout.** Open `templates/single-page/<slug>.html`, keep its structure, replace the copy — it is already spaced and typed for this canvas.
5. **Vary the density.** Put a low-density page (one number, one quote, one image) next to a dense one. Five pages of equal density still read as a template even when the markup differs.
6. **Kicker/eyebrow sparingly** — one or two per slides, not on every page.

The `assemble_deck.py` starter already follows all six; build your slides the same way.

## Editor contract

1. **One self-contained file.** All CSS in **one `<style>`** (base + theme + the `fonts.css` `@import` lines). Runtime in **one `<script>`** at end of body. No `<link rel=stylesheet>`.
2. **Pages = `<section class="slide" data-page="1">`…** in order. `data-page` drives Fatiao's filmstrip; `class="slide"` + `is-active` drives the runtime. Keep both — do not strip `class=slide`.
3. **1920×1080, overflow hidden — always.** These are slides: 16:9 on the native html-ppt canvas. Do not force 1280×720, and do **not** set `data-w`/`data-h` on `.deck` to change the aspect ratio. A portrait or poster-sized page is not a slide — if the user wants one (海报 / 竖版图 / 小红书图文 / 信息图), this skill is the wrong tool (see §Scope). A real session handed a 幻灯片 request a 3:4 page and the user saw "pages turned into a tall rectangle". **The canvas is what carries `<div class="deck">`** — the engine measures every block as a percentage of that box, so pages loose in `<body>` (a `100vh` scroll deck) are measured against the whole document: lint's H5 fails them, and the caught case shipped a 7-page deck whose PPTX boxes were 1/7 height with text printed on top of itself.
4. **Start from a template, never a blank white page.** The scripts sit next to this SKILL.md — call them by
   **absolute path** so your shell cwd stays in the session working directory (the only place you may write
   and the only place `artifact.import` can read).
   ```bash
   SKILL="$APPDATA/Fatiao/agent/skills/fatiao-slides"     # macOS: ~/Library/Application Support/Fatiao/agent/skills/fatiao-slides
   python "$SKILL/scripts/assemble_deck.py" --audience tech-share --out slides.html    # rotates inside that audience's themes
   python "$SKILL/scripts/assemble_deck.py" --theme aurora --out slides.html           # or name one explicitly
   python "$SKILL/scripts/assemble_deck.py" --layout hero-number --out one.html        # single-family starter
   python "$SKILL/scripts/assemble_deck.py" --audience tech-share --style-slots preview/   # the three previews (§Style discovery)
   python "$SKILL/scripts/assemble_deck.py" --list-themes
   python "$SKILL/scripts/assemble_deck.py" --list-layouts                            # the 16 families
   ```
   **Never `cd` into the skill folder and never write there.** It is outside the session working directory: your
   `write` tool is denied there and `artifact.import` cannot read it, so a deck built there can never reach the
   chat (the assembler now refuses such a path and prints the correct call). Deliverables — the deck, the
   previews, exports, scratch files — all belong in your session cwd; import them by their path relative to it.
   That inlines `assets/base.css` + the theme + `assets/fonts.css` and already uses `data-page` and an inlined `<script>` runtime. It ships **five pages in five different families** (`cover-split`, `hero-number`, `asym-2-1`, `steps-vertical`, `cta-closing`) — replace the copy, keep the families (see §Composition). Layout ideas: copy inner markup from `templates/single-page/<slug>.html` — the 20 are the 16 family pages plus `chart-bars`, `chart-trend`, `matrix-2x2`, `stack-layers` (see `references/layouts.md`).
5. **Tokens, not raw hex** for colours: `var(--bg)`, `var(--text-1)`, `var(--accent)`, `var(--grad)`, `var(--surface)`. Themes only override `:root`. See H4 in `references/constraints.md`.
6. **Images:** draft `<img src="assets/shot.png">`, then `python scripts/inline_images.py slides.html` (4 MB / 24 MB). Never `read` the file after inlining.
7. **Motion: none.** Animations are not shipped — they cannot be exported (the PDF is one screenshot per page, the PPTX is a static picture per figure), so do not author `data-anim`, `anim-*` classes, animation CSS or canvas FX. The resting frame must already be the finished design.

## Before writing slides — Design Read

**Do not guess the look.** One-line Design Read, then dials, then theme. Write the Read as a comment above `.deck`:

> Reading this as: **<kind>** for **<audience>**, **<vibe>** language, theme **<name>**, dials V/M/D = **n/n/n**.

Kinds: launch / pitch / tech-share / exec-update / course / 小红书. Audience picks the theme, not habit.

### Dials (1–10)

| Dial | 1 | 10 | Default |
|---|---|---|---|
| `DESIGN_VARIANCE` | centred, equal columns | split, 2fr/1fr, overlap | 7 |
| `MOTION_INTENSITY` | static | CSS entry only | **2** |
| `VISUAL_DENSITY` | gallery / air | cockpit | 4 |

**MOTION stays low.** PDF is a static raster (each page is one image since 2026-09: `pdf/generate.ts` renders one Chromium screenshot per page; LibreOffice is not involved). Live stage may use one CSS entry per page; the **resting frame must already be complete**. Never put the real number, title or list only in an animation `from` state. PPTX keeps **editable text** — the HTML text you author is the text the reader edits.

Theme map. `assemble_deck.py --list-themes` lists all 39; `--audience <kind>` rotates along a line from
left to right, so a fresh state picks the first entry.

- Tech sharing → `poster-acid` / `noir-brass` / `dracula` / `gruvbox-dark` / `tokyo-night`
- Formal / exec → `grotesk-bone` / `corporate-clean` / `swiss-grid` / `arctic-cool`
- Pitch / launch → `poster-acid` / `pitch-deck-vc` / `japanese-minimal` / `aurora`
- Editorial / brand → `noir-brass` / `grotesk-bone` / `editorial-serif` / `magazine-bold` / `japanese-minimal`
- 小红书 / 轻量 → `xiaohongshu-white` / `soft-pastel`
- Academic → `academic-paper`
- Cyber / CLI → `terminal-green` / `poster-acid` / `blueprint`

**Strong display faces** — the heading type itself carries the character, so reach here first:
`poster-acid` (Archivo Black, acid on black), `noir-brass` (Playfair Display + monospace captions),
`grotesk-bone` (Space Grotesk on bone paper), `neo-brutalism`, `sharp-mono`, `memphis-pop`, `bauhaus`,
`magazine-bold`, `editorial-serif`, `midcentury`, `retro-tv`, `news-broadcast`, `terminal-green`,
`blueprint`, `cyberpunk-neon`, `vaporwave`, `y2k-chrome`, `engineering-whiteprint`, `xiaohongshu-white`,
`japanese-minimal`, `academic-paper`.

**The quiet set** — Inter for display *and* body: safe, and the reason a set of slide sets can look alike:
`aurora`, `corporate-clean`, `minimal-white`, `swiss-grid`, `pitch-deck-vc`, `dracula`, `tokyo-night`,
`nord`, `gruvbox-dark`, `catppuccin-mocha`, `catppuccin-latte`, `rose-pine`, `arctic-cool`,
`glassmorphism`, `rainbow-gradient`, `soft-pastel`, `solarized-light`, `sunset-warm`. Three quiet themes
differ in palette, not in type — which is exactly what makes slides feel identical.

### The 16 families

**HARD rules are only H1–H4** (`references/constraints.md`). Everything else below is guidance — taste, not a lint failure. See `references/constraints.md` for the WHY behind each hard rule.

| # | slug | family | when to use | anti-example |
|---|---|---|---|---|
| 1 | `cover-split` | cover | Opening only | centred kicker + pills |
| 2 | `hero-number` | stat | one number | three equal cards |
| 3 | `dual-compare` | compare | two numbers together | two photocopied cards |
| 4 | `asym-2-1` | split | claim + evidence | equal columns |
| 5 | `bleed-image` | media | one photo sets the mood | image-on-top like a screenshot |
| 6 | `quote-large` | quote | a sentence as evidence | quote trapped in a card |
| 7 | `steps-vertical` | process | 3–5 steps | four cards in a row |
| 8 | `timeline-h` | timeline | 4–6 past events | five equal cards |
| 9 | `compare-weighted` | compare | tilted toward the new | neutral pros/cons |
| 10 | `terminal` | code | 12 lines, not a full file | whole file at 10px |
| 11 | `table-sparse` | table | 3–6×4 via spacing | every cell bordered |
| 12 | `mosaic` | gallery | 3–6 images, one leads | 3×2 uniform grid |
| 13 | `roadmap` | plan | NOW/NEXT/LATER/VISION | timeline + four cards |
| 14 | `cta-closing` | closing | verb + price + QR | "Thank you" wallpaper |
| 15 | `flow-pipeline` | process | 5-step pipeline | five equal cards |
| 16 | `section-break` | divider | chapter marker | second cover |
| 17 | `chart-bars` | chart | a few quantities, one is the point | three equal KPI cards |
| 18 | `chart-trend` | chart | change over 6–8 periods | bars pretending to be a trend |
| 19 | `matrix-2x2` | diagram | a trade-off on two axes | four equal cards |
| 20 | `stack-layers` | diagram | layers and their dependency direction | nested folder-tree boxes |

Full table with anti-examples: `references/layouts.md`.

**Run this before `artifact.import` — it is the only gate, and it is cheap:**

```bash
python scripts/lint-deck.py deck.html
```

Fix every `[H1]`–`[H4]` hit and re-run until it prints `PASS`. `[note]` lines are the §Composition
rules talking back — they do not fail the lint, but they are usually right, and slides that keep their
`[note]` are the ones the user calls monotonous.

Lint fails on nothing else — emoji, kicker counts and rotation are FREE there. FREE means *the lint won't fail you*, not *no opinion*: §Composition above is the design contract, and the `[note]` lines lint prints come from it. `references/constraints.md` under *FREE* has the reasons behind each one.

### Block model (optional alternate output)

The slides can also be emitted as block JSON instead of HTML. See `references/blocks.md`:

- each slide is `{ id, family, blocks: [{ id, kind, x,y,w,h (percent of 1920×1080), lines, paras[], fill, line, geom }] }`, one `family` per slide;
- the same JSON maps 1:1 onto the engine's `DeckBlock`/`DeckModel` (`packages/shared/src/office/model.ts` + `apps/desktop/src/main/artifact/*`);
- accepted outputs are **either** block JSON (rendered by the engine) **or** HTML that passes `lint-deck.py` — both are reviewable.

Catalogs (read when needed): `references/graphics.md` (inline SVG figures — the export contract and the patterns), `references/themes.md`, `references/layouts.md`, `references/blocks.md`, `references/constraints.md`, `references/full-decks.md`, `references/authoring-guide.md`.

## Existing .pptx (kept)

```bash
python scripts/pptx_read.py slides.pptx --outline
python scripts/pptx_read.py slides.pptx --notes
python scripts/pptx_read.py slides.pptx --images ./img
python scripts/pptx_render.py slides.pptx ./png    # needs LibreOffice
python scripts/pptx_edit.py slides.pptx --replace-text "Old" "New"
```

Creating `.pptx` from scratch is out of scope: write HTML, export in the editor.

## Attribution

Visual system, themes, layouts and templates: **html-ppt**, MIT,
Copyright (c) 2026 lewis &lt;sudolewis@gmail.com&gt; — see `LICENSE.html-ppt`.
Fatiao adapter (`assemble_deck.py`, `data-page`, 1920×1080, runtime) is
project-local.
