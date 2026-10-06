---
name: fatiao-slides
description: "**Read this file before writing any slides HTML** — a hand-rolled page of loose <section>s (`100vh` scroll deck, no `.deck` canvas) is not a slides file: it is measured against the whole document, so the PPTX prints its text on top of itself. Use this skill when the deliverable is a **slide presentation** — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 演讲稿 (the talk's slides). Always a **single .html file** edited in the app's slides editor, always a 16:9 1920×1080 slides — never .pptx. This skill makes SLIDES ONLY: it does not make 信息图 / infographics, 海报 / posters, 竖版图 / portrait images, 小红书图文 / social carousels, 落地页 / landing pages or 产品单页 / one-pagers — for those, say the request is outside this skill instead of producing a slides (long-form documents → fatiao-docs, tables → fatiao-sheets). Also use when the user wants an existing deck **edited** rather than rebuilt (「换个风格」/ 换版式 / 增删页), or when reading an existing PowerPoint (.pptx) to extract its outline, notes or images."
license: MIT (html-ppt design system by lewis) + Fatiao editor contract
---

# Presentations are HTML (html-ppt inside Fatiao — 1920×1080 + runtime)

Design system from [html-ppt](https://github.com/lewislulu/html-ppt-skill)
(MIT, lewis): **128 themes** (114 of them carry their own display face), **37 families**,
**80 single-page layouts**, token CSS. Every count here is measured —
the tool catalog prints them (`themes=128 display_face=114 families=37 single_page=80`).
The old 53-deck `templates/full-decks/` library was retired in D13 — see `references/full-decks.md`
for where its skins and pages went.
Fatiao's WebDeckEditor runs it natively at **1920×1080 with runtime**.

| html-ppt (browser) | Fatiao WebDeckEditor |
|---|---|
| 1920×1080 + `runtime.js` scale | **1920×1080** — same canvas (do NOT rewrite to 1280×720) |
| Motion via CSS animations | **none** — animations cannot be exported, so the scaffolder ships no animation CSS |
| `.slide.is-active` overlay (runtime) | **runtime drives `.is-active`**; filmstrip also reads `data-page` |
| `fonts.css` CDN webfonts | **CDN `@import` allowed** on live stage; offline the export falls back to system fonts |
| `<script src="runtime.js">` | **inlined `<script>runtime.js</script>`** at end of body (file stays single-file) |

## Tools — the whole product path, no shell

Nine host tools run inside the app's own Node + Chromium process. They are the entire
authoring path: **no shell, no Python interpreter, no system browser is spawned**. Call
`deck.status` first, then follow the picker in §Style and the flow in §Delivery.

| Tool | What it does | What it returns |
|---|---|---|
| `deck.status` | engine + catalog availability (cheap, idempotent, **never throws**) | `{ ok, degraded, reason?, skillRoot, themes, families, engine }` |
| `deck.themes` | list the visual-style **categories** (L1 风格), a category's **tiers** (L2 用途), or the themes in one tier (L3 主题) — read-only, writes nothing | `{ mode, total, categories?: [{ id, label, labelEn, note, count, sample }], tiers?: [{ id, label, labelEn, note, count, sample }], themes?: [{ slug, note }], tier?: { id, label, labelEn, note } }` |
| `deck.preview` | write a self-contained cover per theme so the user can see the look before committing; pass `themes: [<slug>]` or a whole tier as `{ category, tier }` (**HTML** is the default — one `.html` per theme, no renderer; `format:"png"` renders a 1920×1080 image instead) | `{ outDir, previewDir, format, themes: [{ theme, path, bytes, format }] }` (paths workspace-relative) |
| `deck.scaffold` | write the deck **shell** into the session cwd — theme + runtime + a per-page plan (role/kind/hint), **no pages yet**; **uses the `theme` you pin from a cover rendered this session; omitting `theme` is honoured only in an unattended run** | `{ path, theme, themeReason, themeSource, themeCategory, emphasis, pages: [{ role, family: '', headline, kind, hint }], catalog, nextStep, bytes }` |
| `deck.blocks` | search the **block catalog** to pick each page's layout; filter by `role` / `tier` / `tag` / keyword | `{ catalog, matched, returned, truncated, groups: [{ role, count, blocks: [{ slug, role, when, tier, tags, sourceDeck }] }] }` |
| `deck.addPage` | land one catalog block as a page: copy its `<section>`, stamp `data-page`/`data-family`, insert (optional `index`), renumber every page; an unknown slug is refused | `{ path, added, page, pages, count, bytes }` |
| `deck.check` | static + computed gates on the written HTML (no screenshot) | `{ path, pages: <count>, findings, counts, ok }` (`ok:false` = blocker/major finding) |
| `deck.render` | render every page in the app's Chromium, screenshot + measure each | `{ reviewDir, pages: [{ page, png, pngSha1 }], findings, counts }` |
| `deck.finalize` | verify the render evidence is consistent and contains no blocker/major finding | `{ ok, note }`; on failure the call itself returns `ok:false` with the problems |

The user picks the **skin** (`deck.themes` + `deck.preview`) and the **narrative
emphasis**; `deck.scaffold` writes the shell, then you pick one **block per page**
from the catalog (`deck.blocks`) and land it (`deck.addPage`). Omit `theme` only in an
unattended run, where the engine picks one from the brief and returns **why** (§Style).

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
outside this skill.

## What you produce

| The user wants | You do |
|---|---|
| Slides / 演示 / PPT | Design Read (§Design Read) → `deck.status` → **picker (§Style): `deck.themes` → `deck.preview` → confirm** → `deck.scaffold { theme, emphasis }` (shell + page plan) → **`deck.blocks` → `deck.addPage` one block per page** → replace copy page by page with `write`/`edit` → `deck.check` → `deck.render` → `deck.finalize` → `artifact.import { path }` |
| 改稿 — "换个风格" / "这一页换个版式" / 增删页 | The edit actions (`restyle` / `swap` / `pages`) are **not part of tonight's tool surface** — see §Editing. Do not rebuild the deck to change one page |
| "A .pptx file" | Same HTML, then tell them: **导出 → PDF first, PPTX second** — do **not** write `.pptx` |
| To read an existing `.pptx` | Read tools are **not part of tonight's tool surface** — report that instead of faking it |
| A legacy `.ppt` in the session | Just import it: the bundled office engine normalizes it to `.pptx` first. `.wps` is not readable — ask the user to 另存为 `.pptx` |

## Hard rule — a degraded engine ends the task

`deck.status` is the one call that tells you whether the tools can run at all. Treat it as a gate,
not a formality:

1. **Call `deck.status` before anything else.** It is cheap and idempotent.
2. If it reports `degraded: true` (or `ok: false`), **report that once and stop.** Say what the
   reason string says, in the user's language, and stop the slides task. Do **not** retry, do not
   rephrase the call, and do **not** fall back to a shell, a Python interpreter or a system browser
   — those are not a second path, and the machine may have none of them.
3. **Two failures of the same call stop the flow.** If any tool fails twice with the same call,
   write whatever state you have to disk and report the failure; do not keep trying variants
   (§Tool-call discipline).
4. The same rule covers `deck.check` / `deck.render` / `deck.finalize`: a `degraded`/`ok:false`
   result is a stop-and-report, not an invitation to work around the gate.

## Editor contract

1. **One self-contained file.** All CSS in **one `<style>`** (base + theme + the `fonts.css` `@import` lines). Runtime in **one `<script>`** at end of body. No `<link rel=stylesheet>`.
2. **Pages = `<section class="slide" data-page="1">`…** in order. `data-page` drives Fatiao's filmstrip; `class="slide"` + `is-active` drives the runtime. Keep both — do not strip `class=slide`.
3. **1920×1080, overflow hidden — always.** These are slides: 16:9 on the native html-ppt canvas. Do not force 1280×720, and do **not** set `data-w`/`data-h` on `.deck` to change the aspect ratio. A portrait or poster-sized page is not a slide — if the user wants one (海报 / 竖版图 / 小红书图文 / 信息图), this skill is the wrong tool (see §Scope). **The canvas is what carries `<div class="deck">`** — the engine measures every block as a percentage of that box, so pages loose in `<body>` (a `100vh` scroll deck) are measured against the whole document: the H5 gate (`deck.check`) fails them, and the caught case shipped a 7-page deck whose PPTX boxes were 1/7 height with text printed on top of itself.
4. **Start from the tool's shell, never a blank white page.** `deck.scaffold` writes a single self-contained file into the **session cwd** with the theme inlined and a **per-page plan** (role/kind/hint) — but no pages. Land one catalog block per page with `deck.addPage`, then fill the copy. Never write into the skill folder: it is outside the session working directory, your `write` tool is denied there and `artifact.import` cannot read it. Deliverables — the deck, exports, scratch files — all belong in your session cwd; import them by their path relative to it. Every page is a catalog block: list them with `deck.blocks`, never invent a layout.
5. **Tokens, not raw hex** for colours: `var(--bg)`, `var(--text-1)`, `var(--accent)`, `var(--grad)`, `var(--surface)`. Themes only override `:root`.
6. **Images:** draft `<img src="data:image/png;base64,…" alt="…">` — the deck must already be self-contained when you hand it to `deck.check`; ≤4 MB each, ≤24 MB total. Do not reference local files: `deck.check` fails on an un-inlined or alt-less `<img>` (a `srcset`-only one counts). The same gate and the same `inline` pass also cover, quoted or not: a relative `data-logo`, a `srcset` candidate on `<img>` or `<source>` (comma-separated forms included), an SVG `<image href>`, a CSS `url(...)`, a `<video poster>`, an `<input type=image src>` and a legacy `background=`; a local `<link rel=stylesheet href>` / `<script src>` / other file type is refused by `deck.check` like the render gate refuses it. Never `read` the file after inlining.
7. **Motion: none.** Animations are not shipped — they cannot be exported (the PDF is one screenshot per page, the PPTX is a static picture per figure), so do not author `data-anim`, `anim-*` classes, animation CSS or canvas FX. The resting frame must already be the finished design.

## Tool-call discipline (the tools, not a shell)

The nine tools above are the only interface to the engine. There is no bash step in the product
path, and a burst of parallel tool calls is rejected as a batch under the default approval mode:

1. **One tool call per step.** Never send several authoring calls in one turn. `deck.check` already
   runs the whole static + computed gate set, so do not call anything twice to "confirm".
2. **A denied/timed-out call is not a permission problem.** Do not retry, rephrase or work around
   it — report what is blocked. Two denials/failures in a row: write the state to disk (the deck,
   the check output) and report.
3. **Whole authoring flow in ≤6 calls after the picker:** the picker (§Style) adds up to four
   interactive calls (`deck.themes` → `deck.themes {category}` → `deck.preview` → user confirm),
   then the build is `deck.scaffold` → author pages with the file tools (`write`/`edit`) →
   `deck.check` → `deck.render` → `deck.finalize`. One call per step, never a burst.
4. **Every tool writes before it prints.** `deck.scaffold` writes the file, `deck.render` writes
   `pages/page-N.png` + `render.json` under the session cwd: the disk is always the recovery point.

## Before writing slides — Design Read

**Do not guess the look.** Run the picker (§Style) and let the user choose the skin and the
narrative emphasis, or take an explicit "你决定 / 随便" and make the random draw §Style describes.
Either way, give the tool an honest read of the request,
then record what was decided. One-line Design Read, written as a comment above `.deck` after
scaffolding:

> Reading this as: **<kind>** for **<who it is for>**, **<vibe>** language, theme **<name>**, dials V/M/D = **n/n/n**.

Kinds: launch / pitch / tech-share / exec-update / course / 小红书.

### Dials (1–10)

| Dial | 1 | 10 | Default |
|---|---|---|---|
| `DESIGN_VARIANCE` | centred, equal columns | split, 2fr/1fr, overlap | 7 |
| `MOTION_INTENSITY` | static | CSS entry only | **2** |
| `VISUAL_DENSITY` | gallery / air | cockpit | 4 |

**MOTION stays low.** PDF is a static raster (each page is one image: the app renders one Chromium screenshot per page). Live stage may use one CSS entry per page; the **resting frame must already be complete**. Never put the real number, title or list only in an animation `from` state. PPTX keeps **editable text** — the HTML text you author is the text the reader edits.

### Style — pick with the user (风格 → 用途 → 主题)

A theme is a **combination**, not a frozen template: the picker locks only the **skin**
(one of the **128 themes**) and the **narrative emphasis**, while `deck.scaffold` writes the
**shell** and you pick the page sequence from the **block catalog**. That is why one skin can produce
thousands of different layouts — it is stronger than writing a whole deck per look. So show the
user real choices, in this order, **one tool call per step**. **Each step ends with a question to the
user — present, then ask, never a bare list — unless the choice was already handed back (§Escape hatch).**

1. **风格 — the visual-style category (L1).** Call `deck.themes` with **no arguments**; it returns
   the categories (`id` / `label` / `labelEn` / `note` / `count` / `sample`). Present **all** of them in
   the user's language — never hide the others; you **may** rank and recommend one.
2. **用途 — the tier inside that category (L2; the tool field is still `tier`).** Call
   `deck.themes { category: '<id>' }`; it returns that category's tiers (same fields). Present **every**
   tier with its note, then **ask the user to choose one**; you **may** rank and recommend. A theme the
   user names directly skips to step 3 — the catalog lists all **128** ids.
3. **主题 — show every theme as an HTML card.** Call
   `deck.preview { category: '<id>', tier: '<tier-id>' }`; it expands the **whole tier** and writes one
   self-contained cover per theme (`format: 'html'` is the default — no renderer, fast). **Every** theme
   of the tier, no shortlist and no pre-pick: the choice is the user's, so previewing only part of a
   tier is refused `deck.scaffold` later with `E_TIER_NOT_FULLY_PREVIEWED`. For **every** HTML the call
   returns, call `artifact.import { path: '<html>' }` so each cover reaches the user as an HTML card the
   slides editor opens. Caption each with the user's **real title**, not the preview's neutral demo
   headline. There is no hard-coded word list and no scoring to consult; if the user described what
   they want, say which cover you would suggest and why — the choice is still theirs. An `ok:false`
   because the renderer is unavailable is the §Hard rule stop-and-report, not a reason to shell out.
   (`format: 'png'` still exists for unattended / image-only uses.)
4. **选一个并生成 — ask which cover, then build it.** Ask which cover the user wants, plus one
   narrative-emphasis question: **数据 / 故事 / 流程 / 对比** — that is
   `emphasis: 'data' | 'story' | 'process' | 'compare'`. It biases which semantic families lead each
   body page and never narrows the catalog, so it is safe to skip when the user has no preference.
   Then call `deck.scaffold { path, brief, theme: '<slug>', emphasis: 'data' }` with the slug whose
   cover step 3 rendered and the user then confirmed; the tool honours it (`themeSource: 'picker'`)
   and the shell still comes back with a per-page plan. A `theme` with no cover from this session is
   refused with `E_THEME_NOT_CHOSEN`, and a `theme` whose tier step 3 did not preview in full with
   `E_TIER_NOT_FULLY_PREVIEWED` (hard rules below). The rest of the flow is §Delivery.

**If you cannot ask (unattended run).** A scheduled / background run has nobody to answer, so the ask
step is unavailable. This is the **only** path that may omit `theme`: do **not** invent a theme, and
never call one "chosen by the user". Skip the picker and call
`deck.scaffold { path, brief }` with **no `theme` and no `emphasis`** so the engine
auto-picks from the brief, then say one line: 「这套自动挑了 <theme>，要换风格说一声」.

**Escape hatch — "你决定 / 随便 / you pick".** The user hands the choice back at any step, and that is
a real choice — but it is **yours**, not theirs: choose **one** theme **uniformly at random out of all 128**
(no shortlist, no favourite, no default skin).
Make it genuinely random — not a favourite, not the first slug in the list, and never carried over
from an earlier deck or from anything you remember about the user. Then render that one theme's cover with `deck.preview` (HTML, the default), call `artifact.import` for the HTML so the cover
reaches the user, and build with that slug. When the choice was handed back, do **not** stop after the
covers and wait: draw, preview, import and `deck.scaffold` in the same turn. Say in the conversation
which theme you picked and that they can swap it, and do **not** present the random pick as the user's
choice — it is yours, not theirs. Never reuse the same skin by default. Never call `deck.scaffold`
without a `theme` while a human is present — only the unattended path below may omit it.

Whether the theme came from the user or the engine, never hand-edit the inlined `<style>` block to
change a look — go back through this picker instead. `themeSource: 'picker'` means the slug was
rendered as a cover by `deck.preview` in this session; with no `theme` (unattended only) the engine
reports its own source and the deck is still chosen fresh in this conversation.

**The theme is chosen in this conversation — five hard rules.**

**A theme is never carried over.** A theme from an earlier conversation or from an earlier deck is not a choice: run §Style and let the user pick. Never narrate 「主题已锁」/「theme locked」.

**Every deck asks the user for the theme.** Nothing carries a theme across conversations — the theme belongs to the deck being made now.

**An explicit `theme` needs a cover from this session.** Pass `theme` only after `deck.preview` rendered that slug here and the user confirmed it; otherwise the tool refuses with `E_THEME_NOT_CHOSEN` — run the picker instead of re-issuing the same call.

**This skill is self-contained.** It names no plugin and depends on none; the rules above hold whatever is installed.

**A live conversation never falls back to the engine pick.** In an attended run `deck.scaffold` without a `theme` is refused with `E_THEME_NOT_CHOSEN`: run §Style. If the user hands the choice back (「你决定 / 随便 / you pick」), choose **one** theme **uniformly at random out of all 128**, render its cover with `deck.preview`, call `artifact.import` for the HTML, build with that slug, and say which theme you picked and that they can swap it — the random pick is yours, not the user's. Only a background/scheduled run with nobody present may omit `theme` and let the engine pick.

### Composition — the tool gives you the skeleton, you pick the blocks

`deck.scaffold` returns a `pages: [{ role, kind, hint, headline }]` **skeleton**: page 1 is a
`cover`, the last is `closing`, the middle are `body`, and each body page carries the `kind`
inferred from the brief/content plus a one-line `hint`. It does **not** choose layouts. The
catalog — `templates/single-page/blocks.index.json`, read by **`deck.blocks`** — is the only
source of truth for which layouts exist.

The build loop, one call per step:

1. read the plan comment `deck.scaffold` left above `.deck` (page N: role / kind / hint);
2. `deck.blocks { role, query }` — e.g. `{ role: 'body', query: 'timeline' }` — and pick a slug;
3. `deck.addPage { path, slug, index }` to land it (it stamps `data-page`/`data-family` and renumbers every page);
4. repeat for every page, then fill the copy with `write`/`edit`.

Choosing a block:

1. **Content semantics win.** Match the page's `kind`/`hint` to the block's `when`, not to habit — the hint names the shapes that usually fit.
2. **One block per page, no repeats** — never twice in the deck, never twice in a row (Q3 fails it).
3. **Do not invent a layout, and do not guess a slug.** Every page must be a catalog block landed by `deck.addPage`; a hand-written `data-family` that is not in the catalog, a missing `data-family`, or a body block used as page 1 all fail `deck.check`'s Q3 gate.
4. **Vary the density.** Put a low-density page (one number, one quote, one image) next to a dense one; `deck.render` reports blank bands on a page that ended up too empty.
5. **A `<div class="grid gN">` of equal `.card`s is the generated look.** At most one per deck; never on page 2 (Q3 fails it).
6. **Kicker/eyebrow sparingly** — at most two pages of the whole deck (Q3 fails more than 2).
7. **Prefer reusing a catalog block over authoring a new page.** If nothing fits, pick the closest block and edit its copy/structure — a new family is a maintenance cost, not a feature.

The plan comment stays above `.deck` as the running index of what each page is for:

```html
<!-- 1 cover · kind=cover → cover-split · 2 body · kind=number → hero-number · 3 body · kind=process → steps-vertical · 4 closing · kind=closing → cta-closing -->
```

### The 37 families

**The 37 are the 23 family pages plus `chart-bars`, `chart-trend`, `matrix-2x2`, `stack-layers`, `cover`, `cta`, `table`, `comparison`, `big-quote`, `mindmap`, `process-steps`, `pros-cons`, `todo-checklist`, `gantt`** — the four graphic layouts plus the ten templates wired up by issue #7. `references/layouts.md` documents each one with a when-to-use and an anti-example.

**HARD rules are H1–H8** (export) **and Q1–Q8** (quality: contrast, type scale, diversity/density, content lint, and the four Chinese/Latin typography gates — `references/constraints.md`, `references/typography.md`). The table in §Gates says which of them tonight's `deck.check`/`deck.render` enforce and which are still only covered by the Python oracle. Everything else below is guidance — taste, not a gate.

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

## Gates — what runs tonight, and what is still the oracle

`deck.check` and `deck.render` enforce the left column. The right column is the Python tree under
`scripts/` — the **dev/CI oracle** that this port is checked against. It is **not** part of the
product path; do not call it, and do not claim a rule is covered that is not.

| Rule | Tonight (`deck.check` / `deck.render`) | Python oracle only |
|---|---|---|
| H5 — the `.deck` canvas | **yes** | (also) |
| no `<link rel=stylesheet>` / `<script src>` / local file refs | **yes** | (also) |
| every local image inlined (≤4 MB each, ≤24 MB total) | **yes** | (also) |
| no `data-anim` / `anim-*` / CSS animation | **yes** | (also) |
| H1 gradient-text | — | **yes** |
| H2 `box-shadow` / `backdrop-filter` / `mix-blend-mode` / `<canvas>` / external image URLs | — | **yes** |
| H3 export-safe type | — | **yes** |
| H4 token colours | — | **yes** |
| H6 font whitelist | — | **yes** |
| H7 charts are native inline SVG | — | **yes** |
| H8 slot-contract capacity | — | **yes** |
| Q1 contrast | **yes** | (also) |
| Q2 type scale | **yes** | (also) |
| Q3 diversity / density | **yes** | (also) |
| Q4 content lint | **filler word / unsourced growth figure / topic-label title only** | the rest of the list |
| Q5–Q8 Chinese/Latin typography | **yes** | (also) |
| render findings — clipping, overflow, blank bands, hollow cards, per-page PNG | **yes** (`deck.render`) | (also) |
| Q9–Q15 aesthetic thresholds | — | **yes** |

`references/constraints.md` carries the WHY behind every rule and the full oracle ceiling list.

### What the quality gates check (Q1–Q8, fail-closed)

`deck.check` runs the export rules **and** these; there is no separate command to remember:

| Gate | Fails when | Fix |
|---|---|---|
| **Q1** contrast | text on its own background is under 4.5:1 (3:1 at ≥32px) | move the text or the surface onto the theme's `--text-*` / `--surface` pair |
| **Q2** type scale | body under 16px or a caption under 12px | use the theme's `--fs-body` / `--fs-caption` |
| **Q3** diversity / density | a family repeats (or repeats adjacently), a second equal-card `.grid` appears (or one on page 2), more than 2 kickers, or two adjacent pages with identical density | re-pick the block from `deck.blocks` |
| **Q4** content lint | filler phrases, an unsourced growth figure, a topic-label title (the three classes ported; the rest is oracle) | write the claim instead of the label |
| **Q5–Q8** CJK typography | Chinese body under `line-height: 1.5`, a Chinese title under 48px with negative tracking, a body stack with no Chinese family, or a >28px run joining hanzi and Latin with no gap | see `references/typography.md` |

Every failure carries `suggested_fix` and a `fix_class`; the render adds per-page `metrics` (richness, density) and occupancy (blank bands, hollow cards).

## Delivery — check, render, finalize, then import

```
deck.status → (picker §Style: deck.themes → deck.preview → confirm) → deck.scaffold
  → per page: deck.blocks → deck.addPage → fill copy
  → deck.check → deck.render → deck.finalize → artifact.import
```

The static leg is exactly the dev/CI oracle's `deck.py check` — same rule ids, same findings shape.
Static lint cannot see a clipped box, a block sitting on top of its neighbour or a page that is half
empty; those are measured from a real render:

```text
deck.check({ path: "slides.html" })                 # static + computed gates; exits clean before you render
deck.render({ path: "slides.html" })                # one PNG + DOM measurement per page -> .review/
deck.finalize({ path: "slides.html" })              # ok:true = safe to import
```

`deck.render` writes `pages/page-N.png` and `render.json` under `<outDir>/.review/` (the tool
returns it as `reviewDir`; `outDir` defaults to the deck file's folder), and fails closed: the
previous evidence is not touched until every page has been screenshotted and measured.
`deck.finalize` checks the recorded page PNGs against `render.json` (sha1), then blocks
while any blocker/major finding remains.

**`artifact.import` does not happen until `deck.finalize` returns `ok: true`.** The old per-page
"record a verdict" semantics are **not ported tonight** — `deck.finalize` is evidence-based, not
verdict-based; do not look for a `record` step. See `references/review.md`.

- family capacity, `validate()` / `fill()` and the slot contracts (oracle): `references/slots.md`;
- review contract, invalidation rules and findings: `references/review.md`.

### Block model — JSON is a first-class output (oracle reference)

The same slides can be read and written as block JSON (shape in `references/blocks.md`). The
emit/render commands are **dev/CI oracle only tonight** — the product path uses the nine tools above:

```text
scripts/deck.py emit json deck.html --out deck.json          # oracle, not the product path
scripts/deck.py render --from-json deck.json --out deck.html # oracle, not the product path
```

- each slide is `{ id, family, blocks: [{ id, kind, x,y,w,h (percent of 1920×1080), lines, paras[], fill, line, geom }] }`, one `family` per slide;
- the same JSON maps 1:1 onto the engine's `DeckBlock`/`DeckModel` (`packages/shared/src/office/model.ts` + `apps/desktop/src/main/artifact/*`);
- an untouched round trip is byte-identical **without `--measured`**, and editing one slide leaves every other slide's HTML unchanged; with measured geometry the render stamps `data-x/y/w/h` on slot blocks and the equivalent `position:absolute;left/top/width/height` inline style on the generic ones (see `references/blocks.md` §5).

Catalogs (read when needed): `references/graphics.md` (inline SVG figures — the export contract and the patterns), `references/slots.md`, `references/review.md`, `references/themes.md`, `references/layouts.md`, `references/blocks.md`, `references/constraints.md`, `references/typography.md` (Chinese/Latin rules), `references/editing.md` (the unported edit actions), `references/full-decks.md`, `references/authoring-guide.md`.

## Editing an existing deck (not ported tonight)

A deck already carries sentences, numbers and images the user approved: **edit it, do not rebuild
it.** The edit actions (`restyle` / `swap` / `pages`) exist in the Python oracle and are documented
in `references/editing.md`, but they are **not part of tonight's tool surface**. When the user asks
for a look change or a page swap:

- do not regenerate the whole deck to change one page, and
- do not call a shell or the oracle; say the edit action is not available yet and hand-build the
  change with `write`/`edit` on the returned file (or report the limitation), then re-run
  `deck.check` → `deck.render` → `deck.finalize` if you did edit.

After any edit, re-run the same gate chain before importing. Design notes, the protected-fields
table and the error codes: `references/editing.md`.

## Existing .pptx (kept, oracle only)

Reading or editing an existing `.pptx` (`pptx_read` / `pptx_edit` / `pptx_render`) lives in the
Python oracle under `scripts/` and is **not part of tonight's tool surface**:

| capability | needs | when missing |
|---|---|---|
| read outline/notes/images | the oracle's pptx reader | tell the user the read tool is not available tonight |
| edit an existing `.pptx` in place | the oracle's pptx editor | tell the user; do not hand-edit OOXML |
| render `.pptx` to images | bundled office engine, else LibreOffice | fall back to exporting from the app's editor |

Creating `.pptx` from scratch is out of scope: write HTML, export in the editor.

## Attribution

Visual system, themes, layouts and templates: **html-ppt**, MIT,
Copyright (c) 2026 lewis &lt;sudolewis@gmail.com&gt; — see `LICENSE.html-ppt`.
Fatiao adapter (`data-page`, 1920×1080, runtime) is project-local.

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
