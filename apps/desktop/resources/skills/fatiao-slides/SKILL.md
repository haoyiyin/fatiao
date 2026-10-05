---
name: fatiao-slides
description: "**Read this file before writing any slides HTML** — a hand-rolled page of loose <section>s (`100vh` scroll deck, no `.deck` canvas) is not a slides file: it is measured against the whole document, so the PPTX prints its text on top of itself. Use this skill when the deliverable is a **slide presentation** — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 演讲稿 (the talk's slides). Always a **single .html file** edited in the app's slides editor, always a 16:9 1920×1080 slides — never .pptx. This skill makes SLIDES ONLY: it does not make 信息图 / infographics, 海报 / posters, 竖版图 / portrait images, 小红书图文 / social carousels, 落地页 / landing pages or 产品单页 / one-pagers — for those, say the request is outside this skill instead of producing a slides (long-form documents → fatiao-docs, tables → fatiao-sheets). Also use when the user wants an existing deck **edited** rather than rebuilt (「换个风格」/ 换版式 / 增删页), or when reading an existing PowerPoint (.pptx) to extract its outline, notes or images."
license: MIT (html-ppt design system by lewis) + Fatiao editor contract
---

# Presentations are HTML (html-ppt inside Fatiao — 1920×1080 + runtime)

Design system from [html-ppt](https://github.com/lewislulu/html-ppt-skill)
(MIT, lewis): **86 themes** (72 of them carry their own display face), **37 families**,
**61 single-page layouts**, **53 full decks**, token CSS. Every count here is measured —
the tool catalog prints them (`themes=86 display_face=72 families=37 single_page=61 full_decks=53`).
Fatiao's WebDeckEditor runs it natively at **1920×1080 with runtime**.

| html-ppt (browser) | Fatiao WebDeckEditor |
|---|---|
| 1920×1080 + `runtime.js` scale | **1920×1080** — same canvas (do NOT rewrite to 1280×720) |
| Motion via CSS animations | **none** — animations cannot be exported, so the scaffolder ships no animation CSS |
| `.slide.is-active` overlay (runtime) | **runtime drives `.is-active`**; filmstrip also reads `data-page` |
| `fonts.css` CDN webfonts | **CDN `@import` allowed** on live stage; offline the export falls back to system fonts |
| `<script src="runtime.js">` | **inlined `<script>runtime.js</script>`** at end of body (file stays single-file) |

## Tools — the whole product path, no shell

Seven host tools run inside the app's own Node + Chromium process. They are the entire
authoring path: **no shell, no Python interpreter, no system browser is spawned**. Call
`deck.status` first, then follow the picker in §Style and the flow in §Delivery.

| Tool | What it does | What it returns |
|---|---|---|
| `deck.status` | engine + catalog availability (cheap, idempotent, **never throws**) | `{ ok, degraded, reason?, skillRoot, themes, families, engine }` |
| `deck.themes` | list the visual-style **categories**, or the themes in one category (read-only, writes nothing) | `{ mode, total, categories?: [{ id, label, labelEn, note, count, sample }], themes?: [{ slug, note }] }` |
| `deck.preview` | render a 1920×1080 cover PNG per candidate theme so the user can see the look before committing | `{ outDir, previewDir, themes: [{ theme, path, bytes }] }` (PNG paths workspace-relative) |
| `deck.scaffold` | plan the pages and write the starter HTML into the session cwd; **uses the `theme` you pin from a cover rendered this session; omitting `theme` is honoured only in an unattended run** | `{ path, theme, themeReason, themeSource, themeCategory, emphasis, pages: [{ role, family, headline }], bytes }` |
| `deck.check` | static + computed gates on the written HTML (no screenshot) | `{ path, pages: <count>, findings, counts, ok }` (`ok:false` = blocker/major finding) |
| `deck.render` | render every page in the app's Chromium, screenshot + measure each | `{ reviewDir, pages: [{ page, png, pngSha1 }], findings, counts }` |
| `deck.finalize` | verify the render evidence is consistent and contains no blocker/major finding | `{ ok, note }`; on failure the call itself returns `ok:false` with the problems |

The user picks the **skin** (`deck.themes` + `deck.preview`) and the **narrative
emphasis**; `deck.scaffold` composes the page families live. Omit `theme` only in an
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
| Slides / 演示 / PPT | Design Read (§Design Read) → `deck.status` → **picker (§Style): `deck.themes` → `deck.preview` → confirm** → `deck.scaffold { theme, emphasis }` (page→family plan composed live) → replace copy page by page with `write`/`edit` → `deck.check` → `deck.render` → `deck.finalize` → `artifact.import { path }` |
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
4. **Start from the tool's starter, never a blank white page.** `deck.scaffold` writes a single self-contained file into the **session cwd** with the theme and the families already inlined. Never write into the skill folder: it is outside the session working directory, your `write` tool is denied there and `artifact.import` cannot read it. Deliverables — the deck, exports, scratch files — all belong in your session cwd; import them by their path relative to it. To vary the inner markup, copy a family's structure from `templates/single-page/<slug>.html` — all 37 families are catalogued in `references/layouts.md`.
5. **Tokens, not raw hex** for colours: `var(--bg)`, `var(--text-1)`, `var(--accent)`, `var(--grad)`, `var(--surface)`. Themes only override `:root`.
6. **Images:** draft `<img src="data:image/png;base64,…" alt="…">` — the deck must already be self-contained when you hand it to `deck.check`; ≤4 MB each, ≤24 MB total. Do not reference local files: `deck.check` fails on an un-inlined or alt-less `<img>` (a `srcset`-only one counts). The same gate and the same `inline` pass also cover, quoted or not: a relative `data-logo`, a `srcset` candidate on `<img>` or `<source>` (comma-separated forms included), an SVG `<image href>`, a CSS `url(...)`, a `<video poster>`, an `<input type=image src>` and a legacy `background=`; a local `<link rel=stylesheet href>` / `<script src>` / other file type is refused by `deck.check` like the render gate refuses it. Never `read` the file after inlining.
7. **Motion: none.** Animations are not shipped — they cannot be exported (the PDF is one screenshot per page, the PPTX is a static picture per figure), so do not author `data-anim`, `anim-*` classes, animation CSS or canvas FX. The resting frame must already be the finished design.

## Tool-call discipline (the tools, not a shell)

The seven tools above are the only interface to the engine. There is no bash step in the product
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

### Style — pick with the user (类型 → 主题 → 封面 → 叙事倾向 → 生成)

A theme is a **combination**, not a frozen template: the picker locks only the **skin**
(one of the **86 themes**) and the **narrative emphasis**, while `deck.scaffold`'s `planPages`
**composes the page sequence live** from **all 37 families**. That is why one skin can produce
thousands of different layouts — it is stronger than writing a whole deck per look. So show the
user real choices, in this order, **one tool call per step**:

1. **类型 — the visual-style category.** Call `deck.themes` with **no arguments**; it returns the
   **9 visual-style categories** (`id` / `label` / `note` / theme count / sample themes — 极简白 /
   暗色科技 / 赛博霓虹 / 杂志编辑 / 复古 / 手绘自然 / 暖色调 / 社交图文 / 商务专业). Present them
   in the user's language, **in the order the catalogue returned them**, with their neutral notes —
   do **not** promote a favourite first or call one "the best fit".
2. **主题 — the theme.** Call `deck.themes { category: '<id>' }` to list that category's themes
   (`slug` + one-line note). **This choice is your judgement, made here from the catalogue's own
   notes**: when the user has described what they want — in their own words, any language — read
   the one-line notes and judge the single best fit yourself. There is **no hard-coded word list and
   no scoring to consult**; prefer the theme whose note actually matches what the user asked for,
   say which theme that is and why, then ask the user to confirm. When the user has no
   preference, present the themes with their neutral notes and let them pick. The catalog lists all **86** ids
   across the categories, so a user who names a theme directly can be honoured — skip to step 3 with that slug.
3. **看封面 — show the covers.** Render one 1920×1080 cover per candidate with
   `deck.preview { themes: ['<slug>', …] }`. Narrate each PNG with the user's **real title**, not the
   preview file's neutral demo headline — the point of the step is the look. For **every** PNG the
   call returns, call `artifact.import { path: '<png>', preferFile: true }` so the image itself
   reaches the user (a path in your reply is not the picture); then ask which one they want. An
   `ok:false` because the offscreen renderer is unavailable is the §Hard rule stop-and-report, not a
   reason to shell out.
4. **选叙事倾向 — the narrative emphasis.** Ask one question: **数据 / 故事 / 流程 / 对比** — that is
   `emphasis: 'data' | 'story' | 'process' | 'compare'`. It biases which semantic families lead each
   body page and never narrows the catalog, so it is safe to skip when the user has no preference.
5. **生成 — build it.** Call `deck.scaffold { path, brief, theme: '<slug>', emphasis: 'data' }`
   with the slug whose cover step 3 rendered and the user then confirmed; the tool honours it
   (`themeSource: 'picker'`) and `planPages` still composes the families live. A `theme` with no
   cover from this session is refused with `E_THEME_NOT_CHOSEN` (hard rules below). The rest of
   the flow is §Delivery.

**If you cannot ask (unattended run).** A scheduled / background run has nobody to answer, so the ask
step is unavailable. This is the **only** path that may omit `theme`: do **not** invent a theme, and
never call one "chosen by the user". Skip the picker and call
`deck.scaffold { path, brief }` with **no `theme` and no `emphasis`** so the engine
auto-picks from the brief, then say one line: 「这套自动挑了 <theme>，要换风格说一声」.

**Escape hatch — "你决定 / 随便 / you pick".** The user hands the choice back at any step, and that is
a real choice — but it is **yours**, not theirs: choose **one** theme **uniformly at random out of all 86**
(`deck.themes` with no arguments lists every slug; no shortlist, no favourite, no default skin).
Make it genuinely random — not a favourite, not the first slug in the list, and never carried over
from an earlier deck or from anything you remember about the user. Then render that one theme's cover with `deck.preview`, call `artifact.import` for the PNG so the picture
reaches the user, and build with that slug. Say in the conversation which theme you picked and that
they can swap it, and do **not** present the random pick as the user's choice — it is yours, and you
say so. Never reuse the same skin by default. The random pick is a `theme` like any other: pass it to
`deck.scaffold`. Never call `deck.scaffold`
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

**A live conversation never falls back to the engine pick.** In an attended run `deck.scaffold` without a `theme` is refused with `E_THEME_NOT_CHOSEN`: run §Style. If the user hands the choice back (「你决定 / 随便 / you pick」), choose **one** theme **uniformly at random out of all 86**, render its cover with `deck.preview`, call `artifact.import` for the PNG, build with that slug, and say which theme you picked and that they can swap it — the random pick is yours, not the user's. Only a background/scheduled run with nobody present may omit `theme` and let the engine pick.

### Composition — the tool plans the families, you fill them

`deck.scaffold` returns a `pages: [{ role, family, headline }]` plan chosen from **all 37
families** by page semantics (one number → `hero-number`, a process → `steps-vertical`, two options
→ `dual-compare`, …). It guarantees one family per page, no repeats, no adjacent repeats, fixed
cover/closing duties, and ≥6 distinct families in the starter; `deck.check`'s Q3 gate enforces the
same diversity at the gate. Keep the plan; replace the copy.

Leave the plan as a comment above `.deck`:

```html
<!-- 1 cover-split · 2 hero-number · 3 asym-2-1 · 4 steps-vertical · 5 cta-closing -->
```

1. **One family per page, no repeats** — never twice in the slides, never twice in a row (Q3 fails it).
2. **A `<div class="grid gN">` of equal `.card`s is the generated look.** Use it at most once per slides, and never on page 2 (Q3 fails it).
3. **Copy the family's markup, do not invent a layout.** Keep the structure the starter wrote, replace the copy — it is already spaced and typed for this canvas.
4. **Vary the density.** Put a low-density page (one number, one quote, one image) next to a dense one. `deck.render` reports blank bands on a page that ended up too empty.
5. **Kicker/eyebrow sparingly** — one or two per slides, not on every page (Q3 fails more than 2 pages).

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
| **Q3** diversity / density | a family repeats (or repeats adjacently), a second equal-card `.grid` appears (or one on page 2), more than 2 kickers, or two adjacent pages with identical density | re-pick the family from the plan |
| **Q4** content lint | filler phrases, an unsourced growth figure, a topic-label title (the three classes ported; the rest is oracle) | write the claim instead of the label |
| **Q5–Q8** CJK typography | Chinese body under `line-height: 1.5`, a Chinese title under 48px with negative tracking, a body stack with no Chinese family, or a >28px run joining hanzi and Latin with no gap | see `references/typography.md` |

Every failure carries `suggested_fix` and a `fix_class`; the render adds per-page `metrics` (richness, density) and occupancy (blank bands, hollow cards).

## Delivery — check, render, finalize, then import

```
deck.status → (picker §Style: deck.themes → deck.preview → confirm) → deck.scaffold → write pages
deck.check → deck.render → deck.finalize → artifact.import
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
emit/render commands are **dev/CI oracle only tonight** — the product path uses the seven tools above:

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
