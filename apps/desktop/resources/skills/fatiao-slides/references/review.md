# Review — render, record, finalize (the delivery gate)

Static lint answers "did the markup break a rule". It cannot answer "does the page
look right". This file covers the second half: a real Chromium renders every page,
the geometry is measured, page verdicts are recorded on disk, and **`finalize` is the
only thing allowed to say "safe to import"**.

```
scaffold → write pages → deck.py lint → deck.py review render → deck.py review record (per page)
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

`render` fails closed: nothing is written until **every** page has been screenshotted and
measured, so a failed run leaves the previous state untouched and re-running the same
command is always safe. Headless Chromium stalls intermittently on a loaded machine
(measured 1/12 renders stuck past the old 120s cap, concurrently with other work), so a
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
| `tmp/page-N.html` | the temp copy that was rendered (removed after a clean render) |

`blocks[]` is `getBoundingClientRect` + `scrollWidth/Height` + `clientWidth/Height` +
computed overflow + a 60-char text excerpt + preorder index / depth / nearest recorded
ancestor for every element in that page, measured in
canvas pixels (the transform scale is divided out, so a 1080×1440 post measures as
1080×1440 no matter the window). Capped at 600 blocks per page (`truncated: true`).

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

Page selection is fail-closed. The probe (and `assets/runtime.js`) address pages with
`section.slide` / `section[data-page=N]`, so a live `<section class="slide">` without its
own unique numeric `data-page` (or two sections sharing one) can never be screenshotted,
measured or reviewed. `render` refuses that deck **before** launching the browser and
names the offending section; `finalize` repeats the check so a `render.json` written
before this rule existed cannot ride an OK out.

A deck with no `.deck` canvas fails the render with the H5 message instead of measuring
against the whole document (the same defect that once squashed a 7-page deck's geometry
into 1/7 of the canvas).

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
corpus (all 39 theme starters + the 3 cover slots = 198 rendered pages → 0 findings). If
you hit a false positive, the fix is a real layout change or a threshold in `review.py`,
not a bypass.

## 5. The review contract (PPTAgent's `validate_review`, verbatim)

`record` refuses to write a line that violates it — the error is printed and the exit
code is 1:

* `verdict ∈ {pass, fail, unjudgeable}`;
* `--summary` must not be empty;
* every issue needs `severity ∈ {blocker, major, minor}` + `slide` (positive integer;
  `0` = whole deck) + `description` + `suggested_fix`;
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

## 7. `finalize --after-export` (the R09 hook)

HTML rendering passing does **not** mean the exported artifact is right: Office uses its
own line boxes and swaps fonts. `finalize --after-export` additionally requires a
deck-level verdict recorded after you looked at the exported file:

```sh
deck.py review record --kind export --slide 0 --verdict pass \
    --summary "exported pdf: 8 pages, no re-wrapping, table values intact"
```

Export findings use the same issue contract (severity + description + suggested_fix,
`slide` naming the offending page when there is one). Without that record,
`finalize --after-export` stays blocked; plain `finalize` ignores export reviews.

## 8. What this gate is not

* **Not a taste judge.** Composition monotony, wording, "AI filler" stay `[note]`
  material in `lint-deck.py`; a designer's eye on `pages/page-N.png` is what `record`
  is for.
* **Not a substitute for lint.** Run `deck.py lint` (or `deck.py check`) first: H1–H7
  are static rules this renderer cannot see (raw hex, gradient text, banned effects).
* **Not automatic mending.** `finalize` prints the prescription; the change and the
  next render are yours. Do not loosen `overflow` on `.deck`/`section.slide` to make a
  finding disappear.
