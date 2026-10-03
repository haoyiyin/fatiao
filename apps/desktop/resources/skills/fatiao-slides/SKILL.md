---
name: fatiao-slides
description: "**Read this file before writing any slides HTML** — a hand-rolled page of loose <section>s (`100vh` scroll deck, no `.deck` canvas) is not a slides file: it is measured against the whole document, so the PPTX prints its text on top of itself. Use this skill when the deliverable is a **slide presentation** — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 演讲稿 (the talk's slides). Always a **single .html file** edited in the app's slides editor, always a 16:9 1920×1080 slides — never .pptx. This skill makes SLIDES ONLY: it does not make 信息图 / infographics, 海报 / posters, 竖版图 / portrait images, 小红书图文 / social carousels, 落地页 / landing pages or 产品单页 / one-pagers — for those, say the request is outside this skill instead of producing a slides (long-form documents → fatiao-docs, tables → fatiao-sheets). Also use when the user wants an existing deck **edited** rather than rebuilt (「换个风格」/ 换版式 / 增删页 → `restyle` / `swap` / `pages`, never a regenerate), when reading an existing PowerPoint (.pptx) to extract its outline, notes or images, or when the user wants an existing .pptx modified in place."
license: MIT (html-ppt design system by lewis) + Fatiao editor contract
---

# Presentations are HTML (html-ppt inside Fatiao — 1920×1080 + runtime)

Design system from [html-ppt](https://github.com/lewislulu/html-ppt-skill)
(MIT, lewis): **52 themes** (38 of them carry their own display face), **37 families**,
**61 single-page layouts**, **14 full decks**, token CSS. Every count here is measured —
`deck.py stats` prints them (`themes=52 display_face=38 families=37 single_page=61
full_decks=14`). Fatiao's WebDeckEditor runs it natively at **1920×1080 with runtime**.

| html-ppt (browser) | Fatiao WebDeckEditor |
|---|---|
| 1920×1080 + `runtime.js` scale | **1920×1080** — same canvas (do NOT rewrite to 1280×720) |
| Motion via CSS animations | **none** — animations cannot be exported, so the assembler ships no animation CSS |
| `.slide.is-active` overlay (runtime) | **runtime drives `.is-active`**; filmstrip also reads `data-page` |
| `fonts.css` CDN webfonts | **CDN `@import` allowed** on live stage; offline the export falls back to system fonts (lint prints a `[note]`) |
| `<script src="runtime.js">` | **inlined `<script>runtime.js</script>`** at end of body (file stays single-file) |

## Scope — slides only

This skill produces **slides**: a sequence of 16:9 pages, meant to be presented or exported in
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
| Slides / 演示 / PPT | Design Read picks the theme (§Style) → outline as `page → family` (§Composition) → `deck.py scaffold` → replace copy page by page → `deck.py check` → **§Delivery gate** (`review render` → per-page `record` → `review finalize`; after exporting also `regress --record` + `finalize --after-export`) → `artifact.import { path }` |
| 改稿 — "换个风格" / "这一页换个版式" / 增删页 | `deck.py restyle` (whole deck, content untouched) / `swap` (one page) / `pages` (move/delete/insert) — §Editing. Never regenerate for an edit |
| "A .pptx file" | Same HTML, then tell them: **导出 → PDF first, PPTX second** — do **not** write `.pptx` |
| To read an existing `.pptx` | `deck.py` scripts: `pptx_read.py slides.pptx --outline` (`--notes`, `--images DIR`) |
| A legacy `.ppt` in the session | Just import it: the bundled office engine normalizes it to `.pptx` first. An engine that is missing reports `E_OFFICE_BINARY_MISSING` on the card and keeps the original. `.wps` is not readable — ask the user to 另存为 `.pptx` |
| That existing `.pptx` edited in place | `pptx_edit.py` (same launcher) |

The launcher resolves the interpreter (the target machine has no `python` on PATH) and
`deck.py doctor` prints `python=… version=… python-pptx=…` — read that instead of assuming.

## Style — you decide, the user does not pick

There is **no style picker**: do not generate cover previews, do not create a `preview/` folder, and do not
ask the user to choose a style. Decide from the §Design Read — audience, tone, content — and go straight to
`deck.py scaffold`.

- The audience picks the theme line (the map under §Design Read). `scaffold --audience <kind>` walks that
  line, so two decks made in the same session do not come out identical. The rotation is internal — never
  explain it, and never show theme names to the user as options.
- If the user **names** a theme or a look, honour it: `scaffold --theme <name> --out slides.html`.
- The theme is applied by the scaffolder, which inlines `base.css` + the theme + `fonts.css` into one
  `<style>`. Do **not** hand-write `<link rel="stylesheet">`: the deliverable must stay a single
  self-contained file (§Editor contract).

Every launcher command below calls the skill through `$SKILL`, this skill's own folder — set it once per shell
(the app data path; adjust it if the install differs):

```bash
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-slides"   # PowerShell: $env:SKILL = "$env:APPDATA\Fatiao\agent\skills\fatiao-slides"
# macOS: SKILL="$HOME/Library/Application Support/Fatiao/agent/skills/fatiao-slides"
bash "$SKILL/deck.sh" scaffold --audience tech-share --out slides.html   # the tool decides the theme
bash "$SKILL/deck.sh" scaffold --theme aurora --out slides.html          # or a theme the user named
```

If a later request is "make it look different", rebuild with the theme they name — that is a fresh
`scaffold` decision, still not a preview-and-pick step.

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
   # Windows (PowerShell) — macOS/Linux: bash "$SKILL/deck.sh" <same subcommand>
   & "$env:APPDATA\Fatiao\agent\skills\fatiao-slides\deck.ps1" scaffold --audience tech-share --out slides.html
   & $env:SKILL\deck.ps1 scaffold --theme aurora --out slides.html        # or name one explicitly
   & $env:SKILL\deck.ps1 scaffold --layout hero-number --out one.html     # single-family starter
   & $env:SKILL\deck.ps1 themes                                           # all 52 theme ids
   & $env:SKILL\deck.ps1 layouts                                          # families first, then the one-off layouts
   ```

   **One shell call per step** — see §Tool-call discipline.
   **Never `cd` into the skill folder and never write there.** It is outside the session working directory: your
   `write` tool is denied there and `artifact.import` cannot read it, so a deck built there can never reach the
   chat (the assembler now refuses such a path and prints the correct call). Deliverables — the deck,
   exports, scratch files — all belong in your session cwd; import them by their path relative to it.
   That inlines `assets/base.css` + the theme + `assets/fonts.css` and already uses `data-page` and an inlined `<script>` runtime. It ships **five pages in five different families** (`cover-split`, `hero-number`, `asym-2-1`, `steps-vertical`, `cta-closing`) — replace the copy, keep the families (see §Composition). Layout ideas: copy inner markup from `templates/single-page/<slug>.html` — all 37 families are catalogued in `references/layouts.md`: the composition pages first, then the chart/diagram families, then the narrative ones.
5. **Tokens, not raw hex** for colours: `var(--bg)`, `var(--text-1)`, `var(--accent)`, `var(--grad)`, `var(--surface)`. Themes only override `:root`. See H4 in `references/constraints.md`.
6. **Images:** draft `<img src="assets/shot.png" alt="…">`, then `deck.py inline slides.html` (≤4 MB each, ≤24 MB total; `deck.py check` fails on an un-inlined or alt-less `<img>` — a `srcset`-only one counts). The same gate and the same `inline` pass also cover, quoted or not: a relative `data-logo`, a `srcset` candidate on `<img>` or `<source>` (comma-separated forms included), an SVG `<image href>`, a CSS `url(...)`, a `<video poster>`, an `<input type=image src>` and a legacy `background=`; a local `<link rel=stylesheet href>` / `<script src>` / other file type is refused by `check` like the render gate refuses it — a reference `inline` cannot rewrite (unknown type, over budget) is reported with that reason instead of an `inline` hint. Never `read` the file after inlining.
7. **Motion: none.** Animations are not shipped — they cannot be exported (the PDF is one screenshot per page, the PPTX is a static picture per figure), so do not author `data-anim`, `anim-*` classes, animation CSS or canvas FX. The resting frame must already be the finished design.

## Tool-call discipline (the target machine is not Linux)

Measured on the target machine: **no `bash`, no `python` on PATH**, and under the default
auto-approval mode a burst of parallel tool calls is rejected **as a batch** after an 8s timeout.
A generation that fires one call per step ends up at ~15 calls, several rejected, and the model
gives up on the scripts — architecture, not model behaviour:

1. **One shell call per step.** Never send several shell calls in one turn; when a step needs a
   pipeline, write it into one file and run that file once.
2. **`auto-approval denied: auto-approval timed out` is not a permission problem.** Do not retry,
   rephrase or work around it — merge the calls into a single command, or tell the user what is
   blocked. Two denials in a row: write the state to disk (the deck, `--json` output) and report.
3. **Whole authoring flow in ≤5 calls:** `scaffold` → author pages with the file tools
   (`write`/`edit`) → `check` → `inline` (only when local images are referenced). `check` already
   runs the lint, so do not call `lint` separately afterwards. The §Delivery gate adds one
   `review render` (all pages), one `review record` per page verdict, and one `review finalize` —
   still one call per step, never a burst.
4. **Every subcommand writes before it prints** (`wrote <path> (<bytes>)`): the disk is always the
   recovery point.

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

Theme map. `deck.py themes` lists all **52** ids; `--audience <kind>` rotates along a line from left to
right, so a fresh state picks the first entry. The `--audience` value in parentheses is the one the
scripts accept (these are the only seven valid names).

- Tech sharing (`--audience tech-share`) → `poster-acid` / `noir-brass` / `dracula` / `gruvbox-dark` / `tokyo-night`
- Formal / exec (`--audience exec`) → `grotesk-bone` / `corporate-clean` / `swiss-grid` / `arctic-cool`
- Pitch / launch (`--audience pitch`) → `poster-acid` / `pitch-deck-vc` / `japanese-minimal` / `aurora`
- Editorial / brand (`--audience editorial`) → `noir-brass` / `grotesk-bone` / `editorial-serif` / `magazine-bold` / `japanese-minimal`
- 小红书 / 轻量 (`--audience social`) → `xiaohongshu-white` / `soft-pastel`
- Academic (`--audience academic`) → `academic-paper`
- Cyber / CLI (`--audience cyber`) → `terminal-green` / `poster-acid` / `blueprint`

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

### The 37 families

**The 37 are the 23 family pages plus `chart-bars`, `chart-trend`, `matrix-2x2`, `stack-layers`, `cover`, `cta`, `table`, `comparison`, `big-quote`, `mindmap`, `process-steps`, `pros-cons`, `todo-checklist`, `gantt`** — the four graphic layouts plus the ten templates wired up by issue #7. `references/layouts.md` documents each one with a when-to-use and an anti-example.

**HARD rules are H1–H8** (export) **and Q1–Q8** (quality: contrast, type scale, diversity/density, content lint, and the four Chinese/Latin typography gates — `references/constraints.md`, `references/typography.md`); H5 (a `.deck` canvas must exist), H6 (font whitelist), H7 (charts are native inline SVG) and H8 (slot-contract capacity) are enforced with the same fail-closed severity as the other hard rules. Everything else below is guidance — taste, not a lint failure. See `references/constraints.md` for the WHY behind each hard rule.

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
| 21 | `agenda` | agenda | a 2–4 topic contents page, the first one owned | an evenly numbered list with no emphasis, or a full slide per topic |
| 22 | `kpi-row` | stat | several metrics of unequal importance on one baseline | three/four equal KPI cards with the same box |
| 23 | `funnel` | process | conversion stages that narrow, each with its own count | bars that do not match the values |
| 24 | `pyramid` | diagram | a hierarchy read bottom-up (tool → process → strategy → goal) | nested boxes three deep, or a stack with equal widths |
| 25 | `quote-portrait` | quote | a sentence in a named person's voice, next to their portrait frame | a quote trapped in an equal-padding card |
| 26 | `timeline-vertical` | timeline | 3–5 past events read top to bottom, present emphasised | a horizontal row of equal cards |
| 27 | `code-diff` | code | one before/after pair of short code or config lines | two full files side by side |
| 28 | `cover` | cover | alternate title page — editorial left column | centred title + pills |
| 29 | `cta` | closing | alternate closer — one verb + a link | "Thank you" wallpaper |
| 30 | `table` | table | a dense 5–6×6 table (numbers to compare) | every cell bordered and centred |
| 31 | `comparison` | compare | before → after, two leaning columns | two identical cards |
| 32 | `big-quote` | quote | one pull-quote with an attribution | quote trapped in a card |
| 33 | `mindmap` | diagram | a centre concept with 3–8 branches | four equal cards |
| 34 | `process-steps` | process | 2–4 numbered steps in a row | a vertical 4-card list |
| 35 | `pros-cons` | compare | honest two-column trade-off | a table pretending to be neutral |
| 36 | `todo-checklist` | list | a 1–8 item launch checklist | bullets with no state |
| 37 | `gantt` | timeline | 1–6 parallel tracks over 12 weeks | a bar chart with no time axis |

Full table with anti-examples: `references/layouts.md`.

**Run the static gate first — it is cheap, and it runs before the render gate:**

```bash
bash "$SKILL/deck.sh" check deck.html          # lint + "every local image is inlined" (static gate)
bash "$SKILL/deck.sh" lint deck.html           # lint alone (H1-H8, fail-closed)
bash "$SKILL/deck.sh" lint deck.html --json    # {rule,severity,slide,anchor,description,suggested_fix,fix_class}
bash "$SKILL/deck.sh" lint deck.html --fix-plan  # compact non-minor issue list for the next repair round
```

Fix every `[H1]`–`[H8]` hit and re-run until it prints `PASS`. `[note]` lines are the §Composition
rules talking back — they do not fail the lint, but they are usually right, and slides that keep their
`[note]` are the ones the user calls monotonous.

### What the quality gates check (Q1–Q8, fail-closed)

`deck.py check` runs the export rules **and** these; there is no separate command to remember:

| Gate | Fails when | Fix |
|---|---|---|
| **Q1** contrast | text on its own background is under 4.5:1 (3:1 at ≥32px) | move the text or the surface onto the theme's `--text-*` / `--surface` pair |
| **Q2** type scale | body under 16px or a caption under 12px | use the theme's `--fs-body` / `--fs-caption` |
| **Q3** diversity / density | a family repeats (or repeats adjacently), a second equal-card `.grid` appears (or one on page 2), more than 2 kickers, or two adjacent pages with identical density | re-pick the family from §Composition |
| **Q4** content lint | filler phrases, an unsourced growth figure, a topic-label title | write the claim instead of the label |
| **Q5–Q8** CJK typography | Chinese body under `line-height: 1.5`, a Chinese title under 48px with negative tracking, a body stack with no Chinese family, or a >28px run joining hanzi and Latin with no gap | see `references/typography.md` |

Every failure carries `suggested_fix` and a `fix_class`; `--json` adds per-page `metrics` (richness, density) and the render adds occupancy (blank bands, hollow cards).

Lint fails on nothing else — emoji, kicker counts and rotation are FREE there. FREE means *the lint won't fail you*, not *no opinion*: §Composition above is the design contract, and the `[note]` lines lint prints come from it. `references/constraints.md` under *FREE* has the reasons behind each one.

## Delivery — lint, then render/record/finalize, then the export check

```
scaffold -> author pages -> deck.py check -> deck.py review render -> per-page record
         -> deck.py review finalize -> export -> deck.py regress --record
         -> finalize --after-export -> artifact.import
```

**`artifact.import` does not happen until `finalize` exits 0** — and when the deck was exported
(PPTX/PDF), until `finalize --after-export` does. Static lint cannot see a clipped box,
a block sitting on top of its neighbour or a page that is half empty — those are measured from a real
render:

```bash
bash "$SKILL/deck.sh" review render deck.html --out .review/   # one PNG + DOM measurements per page
bash "$SKILL/deck.sh" review record --slide 3 --verdict pass --summary "hero number fits, no clipping"
bash "$SKILL/deck.sh" review record --slide 4 --verdict fail --summary "title runs under the card" \
    --issues issues.json
bash "$SKILL/deck.sh" review finalize                          # exit 0 = safe to import
```

Look at `pages/page-N.png` before you record the verdict (that is what `record` is for);
`finalize` stays blocked while any page has no fresh pass, or the render measurements carry a
blocker/major finding. Editing the shared CSS voids every page review by design.

**This self-check needs NO 600MB install.** The renderer is the Chromium the app already ships
(the system Chrome/Edge on a dev machine); `review render` exits 2 with the full search report when
it cannot find one, and never downloads anything. Fonts are forced offline, so an unreachable CDN
cannot hang the render (the static side prints a `[note]` about export font fallback).

**The export is a second renderer.** After exporting, `deck.py regress slides.html --export
slides.pptx --record` reads the `.pptx` back and reports blocks whose box moved, whose text no
longer matches, or whose line budget no longer fits; that verdict is what `finalize --after-export`
waits for. The three outputs are honest about what they carry:

| Output | Priority | What it does not carry over |
|---|---|---|
| HTML | full interactivity — the source of truth | nothing; it is the artifact the review gate measured |
| PPTX | **editable** — shapes and text stay editable, fonts are embedded (Latin) | deck runtime chrome (page numbers, progress bar), `text-transform` casing, animations/transitions, shadows and background filters, CJK fonts (subsetted or substituted — the wrap check exists because of this) |
| PDF | **fidelity** — the browser's own layout, fonts inlined | interactivity, editable text objects, and anything the print stylesheet drops |

**The HTML carries its own print sheet.** `assets/base.css` declares `@page{size:1920px 1080px;margin:0}` in its print block, and `runtime.js` rewrites that rule to the deck's resolved canvas — `data-w`/`data-h`, then `--deck-w`/`--deck-h`, then the 1920×1080 default — because CSS `@page` cannot take `var()`. So 打印 / 另存为 PDF (Chrome's `--print-to-pdf`, the default path from the deck) lands one slide per page at 16:9 instead of collapsing into US Letter portrait (612×792pt), where the absolutely-sized 1920×1080 slides clipped and reflowed. A deck that runs without the runtime keeps the base.css default; `<body data-fit="fluid">` injects no page size and falls back to it too.

- family capacity, `validate()` / `fill()` and the slot contracts: `references/slots.md`;
- review contract, invalidation rules (`shared_hash` / page PNG hashes), findings and the
  export regression: `references/review.md`.

### Block model — JSON is a first-class output

The same slides can be read and written as block JSON (shape in `references/blocks.md`):

```bash
bash "$SKILL/deck.sh" emit json deck.html --out deck.json                          # HTML -> JSON
bash "$SKILL/deck.sh" emit json deck.html --measured .review/render.json --out deck.json  # + measured geometry
bash "$SKILL/deck.sh" render --from-json deck.json --out deck.html                 # JSON -> HTML
```

- each slide is `{ id, family, blocks: [{ id, kind, x,y,w,h (percent of 1920×1080), lines, paras[], fill, line, geom }] }`, one `family` per slide;
- the same JSON maps 1:1 onto the engine's `DeckBlock`/`DeckModel` (`packages/shared/src/office/model.ts` + `apps/desktop/src/main/artifact/*`);
- an untouched round trip is byte-identical **without `--measured`**, and editing one slide leaves every other slide's HTML unchanged; with `--measured R` the DOM measurements are recorded in the JSON and the render stamps them onto each page — `data-x/y/w/h` on slot blocks, the equivalent `position:absolute;left/top/width/height` inline style on the generic ones — so a measured round trip differs by exactly those stamps (see `references/blocks.md` §5);
- accepted outputs are **either** block JSON (rendered by `deck.py render`) **or** HTML that passes `deck.py check` — both are reviewable.

Catalogs (read when needed): `references/graphics.md` (inline SVG figures — the export contract and the patterns), `references/slots.md`, `references/review.md`, `references/themes.md`, `references/layouts.md`, `references/blocks.md`, `references/constraints.md`, `references/typography.md` (Chinese/Latin rules), `references/editing.md` (restyle / swap / pages), `references/full-decks.md`, `references/authoring-guide.md`.

## Editing an existing deck (cheaper than regenerating)

A deck already carries sentences, numbers and images the user approved: **edit it, do not rebuild it.**
Three subcommands do the surgery, and each one writes a new file (a sibling by default, `--in-place`
to overwrite) atomically:

```bash
bash "$SKILL/deck.sh" restyle deck.html --theme aurora --out deck-aurora.html   # whole-deck look
bash "$SKILL/deck.sh" swap    deck.html --slide 3 --family chart-bars --out d2.html
bash "$SKILL/deck.sh" pages   deck.html --delete 2 --out d3.html
bash "$SKILL/deck.sh" pages   deck.html --move 1:3 --out d4.html
bash "$SKILL/deck.sh" pages   deck.html --insert 3 --family kpi-row --out d5.html
```

- `restyle` replaces only the theme block: every page, page number and `data-slot` value stays
  **byte-identical**, so a look change can never lose content.
- `swap` migrates text by `data-slot` name and **lists every field it could not migrate on stderr** —
  read that list and re-add the text yourself; a silent drop is a bug, not a behaviour.
- `pages` renumbers `data-page` continuously, so the filmstrip and the page chrome never skip.

After any edit, re-run `deck.py check` (and the §Delivery gate when the edit touched layout) before
importing. Design notes, the protected-fields table and the error codes: `references/editing.md`.

## Existing .pptx (kept)

```bash
bash "$SKILL/deck.sh" lint --help >/dev/null            # (launcher sanity; any subcommand works)
# run the pptx tools through the launcher, e.g. Windows:
& $env:SKILL\deck.ps1 doctor                            # what is available on this machine
# and the tools themselves:
#   pptx_read.py   slides.pptx --outline | --notes | --images DIR
#   pptx_render.py slides.pptx ./png      # bundled office engine, else LibreOffice (doctor reports which)
#   pptx_edit.py   slides.pptx --replace-text "Old" "New"
```

| capability | needs | when missing |
|---|---|---|
| `pptx_read.py` outline/notes/images | `python-pptx` | run `deck.py doctor`; the field is optional for making decks |
| `pptx_edit.py` replace-text | `python-pptx` | tell the user; do not hand-edit OOXML |
| `pptx_render.py` | bundled office engine, else LibreOffice | fall back to exporting from the app's editor (`deck.py doctor` reports it) |

Creating `.pptx` from scratch is out of scope: write HTML, export in the editor.

## Attribution

Visual system, themes, layouts and templates: **html-ppt**, MIT,
Copyright (c) 2026 lewis &lt;sudolewis@gmail.com&gt; — see `LICENSE.html-ppt`.
Fatiao adapter (`assemble_deck.py`, `data-page`, 1920×1080, runtime) is
project-local.

The quality gates (Q1–Q8), the theme-as-design-system-card shape and the typography rules were
designed from a survey of the market's slide agents rather than copied from any of them — the
mechanisms came from, in the order they shaped the work:
[SlideSpeak `slide-design-skill`](https://github.com/SlideSpeak/slide-design-skill) and
[`presentation-design-prompts`](https://github.com/SlideSpeak/presentation-design-prompts)
(code-enforced design gates; a theme as an executable card), Gamma (content-driven layout,
one-click restyle), Beautiful.ai (constrained smart layouts), iSlide (per-script font pairing),
Kimi Slides (outline-first, embedded fonts on export) and
[PPTAgent](https://arxiv.org/abs/2501.03936) / Paper2Poster (render → measure/critique → fix).
No text or code was copied from them; the rules, templates and gates here are this project's own.
Plan and the underlying survey notes: `docs/analysis/fatiao-slides-plan.md`.
