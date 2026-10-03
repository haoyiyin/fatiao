# Review — render, record, finalize (the delivery gate)

Static lint answers "did the markup break a rule". It cannot answer "does the page
look right". This file covers the second half: a real Chromium renders every page,
the geometry is measured, page verdicts are recorded on disk, and **`finalize` is the
only thing allowed to say "safe to import"**.

```
scaffold → write pages → deck.py check → deck.py review render → deck.py review record (per page)
        → deck.py review finalize → artifact.import
```

Nothing here needs a 600MB install or a public font CDN: the renderer is the Chrome /
Chromium / Edge already present on the machine.

---

## 1. Commands

```sh
# 1. screenshot + measure every page with a real Chromium
deck.py review render deck.html --out .review/

# 2. one record per page, after YOU looked at pages/page-N.png
deck.py review record --slide 3 --verdict pass --summary "hero number fits, no clipping"
deck.py review record --slide 4 --verdict fail --summary "title runs under the card" \
    --issues issues.json

# 3. the gate (exit 0 = every page has a fresh pass and no measured defect)
deck.py review finalize
deck.py review finalize --after-export    # also requires an export review (see §7)
```

`--out` defaults to `.review/` **in the session cwd**. State never goes into the skill
folder: the skill directory is not writable at delivery time, and evidence must not
leak between sessions. `review.py` refuses a path inside the skill and exits 1.

Exit codes: `0` ok · `1` blocked/bad input · `2` no Chromium found.

`render` fails closed: the previous evidence is not touched until **every** page has been
screenshotted and measured. Page screenshots are staged under `tmp/pages/` and only moved
into `pages/` (and `render.json` rewritten) after the last page succeeds, so a run that
fails on page 3 leaves the old `pages/page-N.png` and `render.json` exactly as they were
and re-running the same command is always safe. Headless Chromium stalls intermittently on
a loaded machine (measured 1/12 renders stuck past the old 120s cap, concurrently with
other work), so a
`chromium timed out after 60s` launch is retried once on the same page copy. If both
attempts time out, just re-run `render` - never switch to a different renderer or skip
the gate.

## 2. What lands in `.review/`

| File | Contents |
|---|---|
| `render.json` | per page: `png`, `png_sha1`, `png_bytes`, `fonts_ready`, `scale`, `slide` rect, `blocks[]`, `overflow_blocks[]`, `findings[]`; plus `deck_sha`, `shared_hash`, canvas, chromium path, seconds |
| `pages/page-N.png` | the screenshot you actually look at |
| `reviews.jsonl` | one line per page verdict (append-only) |
| `export-reviews.jsonl` | deck-level verdicts recorded with `--kind export` |
| `tmp/page-N.html` | the temp copy that was rendered (removed when the render finishes) |
| `tmp/pages/page-N.png` | staged screenshot; moved to `pages/page-N.png` only after every page rendered |

`blocks[]` is `getBoundingClientRect` + `scrollWidth/Height` + `clientWidth/Height` +
computed overflow + a 60-char text excerpt + preorder index / depth / nearest recorded
ancestor for every element in that page, measured in
canvas pixels (the transform scale is divided out, so a 1080×1440 post measures as
1080×1440 no matter the window). A page with more than 600 measured elements is only
partially measured: the probe records the first 600 and sets `truncated: true`. `render`
**fails** such a page and `finalize` blocks any `render.json` that carries one — a gate
that never looked at the rest of the page (a clipped box, an overlap, a spill after the
cap) cannot call it clean. Split the page or cut its element count; the cap is
`MAX_BLOCKS` in `review.py`.

## 3. How the render works, and why it cannot silently screenshot page 1 (F03)

The old flow put eight pages in one document and switched pages with `?n=` / `#/n`,
which the screenshot path ignored: eight "different" page screenshots came back
byte-identical. Here, for each page N:

* a **temp copy** of the deck is written with the probe baked in — the page number is a
  literal in the copy, not a URL parameter, so page selection cannot be ignored;
* the requested page is switched on the way the deck's own runtime does it: the probe adds
  `is-active` to that `section.slide` and gives it the same `display` mode the deck uses for
  a visible page (the injected `!important` rules additionally pin opacity/visibility and
  hide every other slide). Decks that hide inactive pages with `display:none` therefore
  measure and screenshot their real content instead of a blank 0×0 rectangle;
* the probe waits for `document.fonts.ready` **with a bounded timeout**, then two
  animation frames, then measures;
* measurements are base64-JSON'd into a marker element read back with `--dump-dom`;
* the screenshot and the DOM dump come from the **same** headless launch
  (`--screenshot=… --dump-dom --virtual-time-budget=5000`), i.e. the pixels and the
  numbers describe the same render.

Offline by construction: `--disable-remote-fonts` plus
`--host-resolver-rules=MAP * ~NOTFOUND`, so a Google-Fonts `@import` can neither hang
the render nor silently change it (F06). A page whose fonts did not settle reports
`fonts_ready: false` but still renders.

Page selection is fail-closed. The probe (and `assets/runtime.js`'s slide list) address
pages with `section.slide[data-page=N]`, and the page inventory / the rendered-page list
count exactly that slide-only set. A live `<section class="slide">` without its own unique
numeric `data-page` (or two sections sharing one) can never be screenshotted, measured or
reviewed, so `render` refuses that deck **before** launching the browser and names the
offending section; `finalize` repeats the check so a `render.json` written before this
rule existed cannot ride an OK out. A `<section data-page=N>` that is **not** a live slide
is refused and named the same way: the renderer would never measure it, but it still
paints, so it could land in another page's screenshot while page N itself was never
covered. A deck with **no** addressable `<section class="slide" data-page=N>` page at all
(e.g. pages built from `<div class="slide">`) is refused by both commands too - an empty
coverage list must never satisfy the page check.

A deck with no `.deck` canvas fails the render with the H5 message instead of measuring
against the whole document (the same defect that once squashed a 7-page deck's geometry
into 1/7 of the canvas).

The markup is read with the browser's own rules (stdlib `html.parser`), not a `[^>]*`
regex: an unquoted `class=slide` / `data-page=2`, single quotes and a `>` inside a quoted
attribute (`data-note="Revenue > Costs"`) all parse; a commented-out section and the
`<section class="slide" data-no-logo>` text quoted inside the inlined runtime.js are not
pages. A live page the parser cannot address is refused before the browser launches,
naming the offending section.

**Self-contained files only.** `artifact.import` ships one HTML file and the renderer
works from a temp copy, so `render` (and `finalize`, as defense in depth) refuses a deck
that references a local file. The refused set covers the reference kinds a one-file
artifact can lose:
`<img src>` / `srcset`, an SVG `<image href>` / `<image xlink:href>` / `<use href>` /
`<feImage href>`, `<input type=image src>`, `<video src|poster>`, `<audio src>`,
`<source src|srcset>`, `<track src>`, `<embed src>`, `<iframe src>`, `<object data>`,
a local `<script src>`, a local `<link rel=stylesheet>`, a legacy `background=` on
`<body>`/table tags, the `data-logo="logo.svg"` the runtime turns into `.deck-logo`
(on `<body>` or `<html>`), a `url()` in an SVG presentation attribute
(`filter=`, `clip-path=`, `mask=`, `fill=`, `stroke=`, `marker-*=`), and a CSS reference
in a style block or `style=` attribute: `url('bg.png')`, an `@import` to a local sheet
(quoted or `url()`, with or without a space after the at-keyword, with comments between
the tokens, and with a CSS-escaped at-keyword such as `@\69 mport`) and an
`image-set('bg.png' 1x)` / `-webkit-image-set('bg.png' 1x)` quoted candidate. Any of
these renders as a broken glyph or an empty box - with no geometry finding, so the
screenshot the reviewer approves
would not be the artifact. Fix with
`deck.py inline` for `<img src>` / `srcset` / SVG `<image href>` / `data-logo` / a CSS
`url()` in `<style>` or `style=`, or a `data:` URL inside `<style>`, then re-render.

Two shapes a browser honours but a literal scan cannot resolve are refused conservatively
instead of resolved, because "cannot verify" must mean "refuse":

* an `image-set()` candidate built from a `var()`/`env()` custom property
  (`--u: "vbg.png"` plus `image-set(var(--u) 1x)` is a real file Chrome fetches — the
  property may be declared anywhere in the document, so the call site alone cannot prove
  the reference self-contained); a plain `background: var(--bg)` colour and the inert
  `url(var(--u))` spelling (Chrome cannot substitute into a url-token and computes
  `none`) are not affected;
* a local reference inside `<iframe srcdoc>` markup (`<img src>`/`<video src>`/a CSS
  `url()` there is resolved against the deck by Chrome, while `html.parser` hands the
  `srcdoc` value over as an opaque attribute).

Neither is rewritten by `deck.py inline`: drop them, or make the reference a `data:` URL.
The `srcdoc` scan is bounded (nested `srcdoc` markup is followed a few levels deep);
nesting past that bound is refused rather than skipped, so the ceiling cannot hide a
reference.

Chromium discovery order: `FATIAO_SLIDES_CHROME` → the standard macOS/Windows/Linux
install paths (Chrome, Chrome Canary, Chromium, Edge, Brave, Homebrew/snap/apt) →
`PATH`. `review.py render` with exit 2 prints the whole search report.

## 4. Findings — geometry the renderer can prove by itself

`render.json` carries `findings[]` per page; `finalize` blocks on `blocker`/`major`
**even if a pass review was recorded**:

| kind | trigger | prescription |
|---|---|---|
| `render` | the page's `section` measured 0×0 (or the page did not render at all) | the slide has no visible box, so nothing was measurable; fix the page's hiding rule and re-render — a blank screenshot is never evidence |
| `clipped` | `scrollHeight/Width` exceeds `clientHeight/Width` with that axis not `visible` | shorten the copy, raise the box or lower the font-size — and **never unlock overflow on `.deck` or `section.slide`**; only leaf text containers may drop `overflow:hidden` |
| `out_of_canvas` | an element sits >2px outside the 1920×1080 canvas | move or resize it back inside; `.slide` clips at the edge |
| `content_overflow` | the box fits, but its content on an `overflow:visible` axis reaches past the canvas edge (nowrap text, a headline escaping its card) | let the copy wrap, lower the font-size or resize the box — `.deck` cuts the excess in every export |
| `overlap` | two text blocks overlap by >400px² and >15% of the smaller one | separate them, or make the page a single-block layout |
| `empty_card` | a `.card`-classed block covers ≥4% of the canvas with no text and no children | put real content in the card, drop the border, or delete it — a hollow surface reads as generated |
| `sparse_band` | a blank band >40% of the canvas height sits between text bands, on a page with ≥3 text blocks | move the groups together, add the missing middle content, or split the page — a deliberate single-block cover has one band and never fires |

Every page also carries an `occupancy` object in `render.json` (`text_blocks`, `bands`,
`max_blank_band_px`, `max_blank_band_ratio`, `text_area_ratio`, `richness`) and `render --json`
prints the whole document, so an agent can steer on the numbers instead of guessing.

Containment is decided by DOM ancestry, not by rectangles: a clipped container is smaller
than the text spilling out of it, so a rect test would double-report the same defect as an
overlap. The probe records each block's nearest **recorded** ancestor, so when that field
is present the real parent/child pairs are already gone; two remaining leaves that share a
text prefix are two independent subtrees painting the same copy and their overlap counts
(regression: `Q3` vs `Q3 results`, both `parent: -1`, was silently suppressed). Only
payloads **without** the `parent` field (hand-built fixtures, pre-R07 renders) fall back
to the depth stack, which distrusts any supposed ancestor whose recorded text cannot
contain the descendant's and keeps the prefix guard as a last resort.

Tolerances are deliberately small and tuned to zero false positives on the shipped
corpus (every theme's starter page + the 3 cover slots, hundreds of rendered pages → 0
findings). If
you hit a false positive, the fix is a real layout change or a threshold in `review.py`,
not a bypass.

`finalize` does not take `render.json` on faith either: it checks the recorded canvas
and page list against the deck itself (a deck with no addressable page at all is blocked,
not vacuously passed), and re-derives `findings[]` from the recorded
`blocks[]`. Editing the file to empty a `findings` list, drop a page from the list or
swap the canvas is detected and blocked ("the stored findings do not match the recorded
block measurements"), so a page with a measured defect cannot ride an OK out of the gate.

## 5. The review contract (PPTAgent's `validate_review`, verbatim)

`record` refuses to write a line that violates it — the error is printed and the exit
code is 1:

* `verdict ∈ {pass, fail, unjudgeable}`;
* `--summary` must not be empty;
* every issue needs `severity ∈ {blocker, major, minor}` + `slide` (non-negative
  integer; `0` = whole deck) + `description` + `suggested_fix`; the slide must name a page
  the current render actually produced, so `--issues` with `"slide": 5` on a 3-page render
  is refused instead of leaving a dangling anchor in the record;
* **`verdict=pass` must not coexist with a blocker/major issue**;
* `fail`/`unjudgeable` need at least one issue (`pass` may carry minor ones).

`--issues` takes a path to a JSON list (`[...]` or `{"issues": [...]}`) or the JSON
itself. A review may only be recorded against the current render: if the deck file
changed after `render`, `record` refuses and tells you to re-render.

## 6. Invalidation — the hash rules

`shared_hash = sha1(all <style> blocks outside the page markup + stylesheet link hrefs
+ the hashes of every inline `data:` image)`. Three independent rules, all fail-closed:

1. **deck file changed after render** → the render is stale; re-render before anything
   else (over-eager on purpose: the render is cheap).
2. **`shared_hash` changed** (you edited theme tokens, base CSS, a font import or an
   inline image) → **every page review is void**, even for pages you did not touch;
   `finalize` lists them as "recorded against different shared CSS/fonts/images".
3. **a page's `png_sha1` changed** (that page was re-rendered differently) → that page's
   review is void. Pages whose pixels are unchanged keep their reviews, so fixing one
   page normally costs one re-record, not a full re-review.

Editing a page's copy only → rule 1 (re-render), page 1's pass survives if its PNG is
byte-identical. Editing `<style>` → rule 2 (everything is re-reviewed). That asymmetry
is the whole point: shared CSS is a global change, one page's text is not.

## 7. `finalize --after-export` — `regress.py`, then your eyes (the R09 hook)

HTML rendering passing does **not** mean the exported artifact is right: Office uses its
own line boxes and swaps fonts. Two steps close that gap, in this order.

**1. `deck.py regress` — the automated leg.** It reads the exported `.pptx` back (zip +
XML; no python-pptx needed) and compares every text block against the render
measurements:

```sh
deck.py regress slides.html --export slides.pptx --out .review --record
```

* `off-by` — the exported box moved (position/height, or got narrower than the rendered
text). Reported with `delta_px` and `culprit_block_id`; a whole-factor error means the
model-px -> pt conversion drifted.
* `text-changed` / `missing-in-export` — the run no longer matches the page, or the
exporter dropped the block (a truncated run, a lost entity, a dead font).
* `text-wrap` — the line budget: the box cannot hold the line count the page renders, or
the font swap needs more lines than the page uses (the CJK failure mode).
* `--save-baseline` / `--baseline` add the render-vs-approved-state check: a headline
  changed from 96px to 120px is reported on its page with the culprit block.

`--record` writes the verdict into `export-reviews.jsonl`, which is exactly what
`finalize --after-export` waits for:

```sh
deck.py regress slides.html --export slides.pptx --record    # fail => delivery stays blocked
deck.py review finalize --after-export                       # exit 0 only with a fresh pass
```

**2. `review record --kind export` — the human leg**, for what no scanner can see (the
figure the viewer re-laid out, a table whose columns you had to eyeball):

```sh
deck.py review record --kind export --slide 0 --verdict pass \
    --summary "exported pdf: 8 pages, no re-wrapping, table values intact"
```

Export findings use the same issue contract (severity + description + suggested_fix,
`slide` naming the offending page when there is one). Without that record,
`finalize --after-export` stays blocked; plain `finalize` ignores export reviews.

Honest ceilings: the two measurement paths can disagree on **width** by up to ~15% (the
exporter re-derives boxes in its own hidden window, absolute CSS constraints like
`max-width:62ch` land differently), so the width check only fires when the box got
narrower than the rendered text; the wrap screening is an estimate (CJK 1 em, Latin 0.52 em,
6% slack) and can be skipped with `--ignore-wrap`; shapes inside a `<p:grpSp>` are read
without the group transform.

## 8. What this gate is not

* **Not a taste judge.** Composition monotony and "AI filler" are now hard gates in
  `lint-deck.py` (Q3 diversity/density, Q4 content lint), while the whitespace measurements
  (`empty_card` / `sparse_band`) live here in the render findings; a designer's eye on
  `pages/page-N.png` is still what `record` is for.
* **Not a substitute for lint.** Run `deck.py check` first (the static H1–H8 rules, the Q1–Q4
  quality gates and the inlining gate): raw hex, gradient text, banned effects, slot-capacity
  overruns, low contrast, undersized type, layout monotony and AI filler are things this renderer
  cannot see.
* **Not automatic mending.** `finalize` prints the prescription; the change and the
  next render are yours. Do not loosen `overflow` on `.deck`/`section.slide` to make a
  finding disappear.
