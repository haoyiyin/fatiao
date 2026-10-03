#!/usr/bin/env python3
"""Issue #7 R07 acceptance tests for the render -> record -> finalize state machine.

Run:  python tests/test_review.py

The pure-logic half (shared hash, page discovery, finding classification, the review
contract) always runs. The rendering half needs a real Chromium; when none is found the
script prints `SKIP ...` with the search report and exits 0 (nothing is faked: a render
test that silently passed without a browser would be worse than no test).

Covered acceptance criteria from the issue:
  * two different pages produce PNGs with different bytes (regression of F03, where eight
    page screenshots were byte-identical because the page came from a URL parameter);
  * the same holds for decks that hide inactive pages with `display:none` (R07 repair: the
    probe forces the page on the way the runtime does, so hidden pages are not blank);
  * a deliberately overflowing page makes `finalize` exit 1 naming that page + a
    prescription, and the fixed deck finalizes 0;
  * a zero-size wrapper between visible siblings does not invert DOM containment (the
    probe records the nearest recorded ancestor; the depth-stack fallback distrusts the
    inference when the supposed ancestor's text cannot contain the descendant's);
  * `verdict=pass` together with a blocker/major issue is an error;
  * editing the shared CSS invalidates every recorded page review;
  * a live `<section class="slide">` without its own numeric `data-page` (or a duplicated
    one) cannot be rendered, so it blocks at `render` AND at `finalize`;
  * two recorded sibling leaves whose copy shares a prefix (`Q3` vs `Q3 results`) still
    report their overlap - the prefix guard only applies to guessed containment;
  * glyphs painting past the canvas edge from an `overflow:visible` box are reported even
    though the box itself sits inside (`content_overflow`);
  * a transient chromium timeout is retried once;
  * legal-but-unusual HTML parses the way a browser parses it (unquoted `class=slide` /
    `data-page=2`, a `>` inside a quoted attribute, commented-out sections);
  * a non-inlined local reference - `<img src>`, an SVG `<image href>`, `<video poster>`,
    `<input type=image src>`, a legacy `background=`, a local `<link rel=stylesheet>` or
    bare `@import "theme.css"`, or the CSS `url()` the static image gate misses - is
    refused by render and by finalize;
  * `record` refuses an issue anchored to a slide the last render does not have, and
    `finalize` refuses a deck with no addressable page even when render.json is empty;
  * a stray `<section data-page="N">` without the slide class is refused (fail-closed,
    offender named) instead of shadowing the real slide N, while the probe still selects
    the same slide-only set the inventory reasons over;
  * an `@import` hidden behind CSS comments or an escaped at-keyword, and a `url()` in an
    SVG presentation attribute, are refused like any other local reference - and a real
    headless Chrome probe proves Chrome applies the sneaky @import spellings and resolves
    `filter="url(pic.svg#f)"` to a real file URL;
  * a re-render that fails on a later page leaves the previous `pages/*.png` and
    `render.json` byte-identical (they are staged under `tmp/` and committed at the end);
  * finalize re-derives `findings[]` and the page coverage from the recorded
    measurements, so an edited render.json (findings emptied, page list emptied, canvas
    swapped) cannot ride an OK out of the gate;
  * a page that hit the 600-element measurement cap (`truncated: true`) blocks delivery:
    `render` fails it and `finalize` refuses the render state even with a fresh pass;
  * a local file hidden behind a CSS custom property (`image-set(var(--u) 1x)` with
    `--u: "vbg.png"`) or inside `<iframe srcdoc>` markup is refused instead of resolved
    (real headless Chrome resolves and fetches both);
  * the whole 2-page loop runs in a few seconds, with no install of any kind.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import html as _html
import importlib.util
import io
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
REVIEW = ROOT / "scripts" / "review.py"

failures = 0
skips: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def skip(msg: str) -> None:
    skips.append(msg)
    print(f"SKIP {msg}")


def run(*args: str, cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(REVIEW), *args], capture_output=True,
                          text=True, encoding="utf-8", errors="replace", cwd=str(cwd))


def load_module():
    spec = importlib.util.spec_from_file_location("fatiao_review", REVIEW)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules["fatiao_review"] = mod
    spec.loader.exec_module(mod)
    return mod


review = load_module()

# ── pure logic ───────────────────────────────────────────────────────────

DECK_OK = """<!doctype html><html><head><style>
:root { --bg: #101418; --fg: #f5f7fa; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: system-ui; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; padding: 80px; box-sizing: border-box; }
h1 { font-size: 92px; line-height: 1.15; margin: 0; }
p { font-size: 28px; line-height: 1.5; margin: 24px 0 0; max-width: 40ch; }
</style></head>
<body><div class="deck">
<section data-page="1" class="slide is-active"><h1>Page one title</h1><p>First page body.</p></section>
<section data-page="2" class="slide"><h1>Page two title</h1><p>Second page body.</p></section>
</div></body></html>
"""

DECK_CLIPPED = DECK_OK.replace(
    '<section data-page="2" class="slide"><h1>Page two title</h1><p>Second page body.</p></section>',
    '<section data-page="2" class="slide"><h1>Page two title</h1>'
    '<div style="height:60px;overflow:hidden"><p style="font-size:24px;line-height:1.5">'
    'one<br>two<br>three<br>four<br>five<br>six</p></div></section>')
assert DECK_CLIPPED != DECK_OK

# Contract-valid hiding: `display:none` on inactive pages, `.slide.is-active{display:block}`.
# The old probe forced only opacity/visibility, so every non-first page measured 0x0 with a
# blank screenshot (verifier finding on R07).
DECK_DISPLAY = """<!doctype html><html><head><style>
:root { --bg: #101418; --fg: #f5f7fa; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: system-ui; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; display: none; padding: 80px; box-sizing: border-box; }
.slide.is-active { display: block; }
h1 { font-size: 92px; line-height: 1.15; margin: 0; }
p { font-size: 28px; line-height: 1.5; margin: 24px 0 0; max-width: 40ch; }
</style></head>
<body><div class="deck">
<section data-page="1" class="slide is-active"><h1>Display page one</h1><p>First page body.</p></section>
<section data-page="2" class="slide"><h1>Display page two</h1>
<div style="height:60px;overflow:hidden"><p style="font-size:24px;line-height:1.5">one<br>two<br>three<br>four<br>five<br>six</p></div></section>
<section data-page="3" class="slide"><h1>Display page three</h1><p>Third page body.</p></section>
</div></body></html>
"""

# A 0x0 wrapper between two visible siblings: the probe skips it, and the child's nearest
# RECORDED ancestor is none - the old depth stack treated the earlier sibling as a parent.
DECK_WRAPPER = """<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: #101418; color: #f5f7fa; font-family: system-ui; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; }
h1 { font-size: 40px; margin: 0; }
p { font-size: 24px; margin: 0; }
</style></head>
<body><div class="deck">
<section data-page="1" class="slide is-active">
<h1 style="position:absolute;left:100px;top:100px;width:400px;height:100px">Alpha heading</h1>
<div style="position:absolute;left:100px;top:100px;width:0;height:0"><p style="width:400px;height:100px">Beta body copy</p></div>
</section>
</div></body></html>
"""

# Verifier fixture: two sibling leaves whose copy shares a prefix (`Q3` vs `Q3 results`).
# The probe records parent=-1 for both, so containment is KNOWN to be none and the overlap
# must be reported (the old prefix guard swallowed it even when ancestry was recorded).
DECK_PREFIX_OVERLAP = """<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: #101418; color: #f5f7fa; font-family: system-ui; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; }
</style></head>
<body><div class="deck">
<section data-page="1" class="slide is-active">
<p style="position:absolute;left:200px;top:200px;width:600px;height:200px;margin:0">Q3</p>
<p style="position:absolute;left:260px;top:260px;width:600px;height:200px;margin:0">Q3 results</p>
</section>
</div></body></html>
"""

# Verifier repro: legal HTML spellings a `[^>]*` regex mis-parses - unquoted `class=slide`
# / `data-page=1`, and a `>` inside a quoted attribute value. Both pages must render.
DECK_ODD_QUOTING = """<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: #101418; color: #f5f7fa; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; padding: 80px; box-sizing: border-box; }
h1 { font-size: 92px; line-height: 1.15; margin: 0; }
</style></head>
<body><div class="deck">
<section data-page=1 class=slide><h1>Odd quoting one</h1></section>
<section data-note="Revenue > Costs" class='slide' data-page="2"><h1>Odd quoting two</h1></section>
</div></body></html>
"""

# A commented-out page must not send render hunting for page 9 (verifier finding).
DECK_COMMENTED = """<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: #101418; color: #f5f7fa; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; padding: 80px; box-sizing: border-box; }
h1 { font-size: 92px; line-height: 1.15; margin: 0; }
</style></head>
<body><div class="deck">
<!-- <section data-page="9" class="slide">commented out</section> -->
<section data-page="1" class="slide"><h1>Only page</h1></section>
</div></body></html>
"""

# Verifier fixture: the element's BOX is inside the canvas, but nowrap text paints past the
# 1920px edge and `.deck` cuts it. The old detector only compared the box rect.
DECK_SPILL = """<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: #101418; color: #f5f7fa; font-family: system-ui; }
.deck { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
.slide { position: absolute; inset: 0; overflow: hidden; }
</style></head>
<body><div class="deck">
<section data-page="1" class="slide is-active">
<p style="position:absolute;left:1200px;top:400px;width:500px;white-space:nowrap;overflow:visible;margin:0">Revenue grew by twenty three percent year over year across every region, and the fourth quarter alone added more than the entire previous year combined.</p>
</section>
</div></body></html>
"""

def _text_blk(i: int, depth: int, text: str, parent: int | None = None) -> dict:
    b = {"i": i, "depth": depth, "tag": "p", "cls": "", "text": text, "has_text": True,
         "rect": {"x": 100, "y": 100, "w": 400, "h": 100}, "scroll": {"w": 400, "h": 100},
         "client": {"w": 400, "h": 100}, "overflow": "visible/visible", "font_size": 24,
         "child_count": 0, "clipped": False}
    if parent is not None:
        b["parent"] = parent
    return b

check("deck_pages finds both pages", review.deck_pages(DECK_OK) == [1, 2], str(review.deck_pages(DECK_OK)))
check("deck_pages ignores non-numeric data-page",
      review.deck_pages('<section data-page="{}" class="slide"></section>'
                        '<section data-page="3" class="slide"></section>') == [3])
check("canvas_size defaults to 1920x1080", review.canvas_size(DECK_OK) == (1920, 1080))
check("canvas_size reads data-w/data-h (3:4 post)",
      review.canvas_size('<div class="deck" data-w="1080" data-h="1440"></div>') == (1080, 1440))
check("canvas_size ignores placeholder comments",
      review.canvas_size('<div class="deck" data-w=".." data-h=".."></div>') == (1920, 1080))

base_hash = review.shared_hash(DECK_OK)
check("shared_hash is stable", base_hash == review.shared_hash(DECK_OK))
check("shared_hash ignores per-page content",
      base_hash == review.shared_hash(DECK_OK.replace("Page one title", "Rewritten headline")))
check("shared_hash follows a shared CSS edit",
      base_hash != review.shared_hash(DECK_OK.replace("--bg: #101418", "--bg: #ffe600")))
check("shared_hash follows an inline image",
      base_hash != review.shared_hash(DECK_OK.replace("</style>", ".x{background:url(data:image/gif;base64,R0lGOD)}</style>")))

fake_page = {
    "page": 2, "canvas": {"w": 1920, "h": 1080},
    "blocks": [
        {"i": 0, "depth": 1, "tag": "div", "cls": "", "text": "a b c", "has_text": True, "rect": {"x": 100, "y": 100, "w": 400, "h": 60},
         "scroll": {"w": 400, "h": 200}, "client": {"w": 400, "h": 60}, "overflow": "visible/hidden",
         "font_size": 24, "child_count": 1, "clipped": True},
        {"i": 1, "depth": 2, "tag": "p", "cls": "lede", "text": "a b c", "has_text": True, "rect": {"x": 100, "y": 100, "w": 400, "h": 180},
         "scroll": {"w": 400, "h": 180}, "client": {"w": 400, "h": 180}, "overflow": "visible/visible",
         "font_size": 24, "child_count": 0, "clipped": False},
        {"i": 2, "depth": 1, "tag": "p", "cls": "note", "text": "other text", "has_text": True, "rect": {"x": 120, "y": 120, "w": 300, "h": 50},
         "scroll": {"w": 300, "h": 50}, "client": {"w": 300, "h": 50}, "overflow": "visible/visible",
         "font_size": 20, "child_count": 0, "clipped": False},
    ],
}
kinds = {f["kind"] for f in review.page_findings(fake_page)}
check("clipped block -> major finding", "clipped" in kinds, str(kinds))
check("overlapping text leaves -> overlap finding", "overlap" in kinds, str(kinds))
check("the clipped container is not also reported as an overlap",
      [f["kind"] for f in review.page_findings(fake_page)].count("overlap") == 1,
      str(review.page_findings(fake_page)))
check("no finding for the nested child of a clipped box",
      all(f["kind"] != "out_of_canvas" for f in review.page_findings(fake_page)))
check("prescription text is present on every finding",
      all(f.get("prescription") for f in review.page_findings(fake_page)))
check("severities are major or blocker",
      all(f["severity"] in ("blocker", "major") for f in review.page_findings(fake_page)))

outside = {"page": 1, "canvas": {"w": 1920, "h": 1080},
           "blocks": [{"i": 0, "tag": "h1", "cls": "", "text": "x", "has_text": True,
                       "rect": {"x": -40, "y": 100, "w": 800, "h": 120}, "scroll": {"w": 800, "h": 120},
                       "client": {"w": 800, "h": 120}, "overflow": "visible/visible", "font_size": 92,
                       "child_count": 0, "clipped": False}]}
check("element outside the canvas -> out_of_canvas finding",
      [f["kind"] for f in review.page_findings(outside)] == ["out_of_canvas"])

clean = {"page": 1, "canvas": {"w": 1920, "h": 1080},
         "blocks": [{"i": 0, "tag": "h1", "cls": "", "text": "x", "has_text": True,
                     "rect": {"x": 100, "y": 100, "w": 800, "h": 120}, "scroll": {"w": 800, "h": 120},
                     "client": {"w": 800, "h": 120}, "overflow": "visible/visible", "font_size": 92,
                     "child_count": 0, "clipped": False}]}
check("a clean page produces no findings", review.page_findings(clean) == [])

# ── R07 repair: containment around skipped zero-size elements ─────────────

skipped_wrapper = {"page": 2, "canvas": {"w": 1920, "h": 1080},
                   "blocks": [_text_blk(1, 1, "Alpha heading"), _text_blk(9, 2, "Beta body copy")]}
check("a skipped zero-size wrapper does not make the earlier sibling a parent",
      [b["i"] for b in review._text_blocks(skipped_wrapper)] == [1, 9],
      str([b["i"] for b in review._text_blocks(skipped_wrapper)]))
check("overlapping text split by a skipped wrapper still reports overlap",
      [f["kind"] for f in review.page_findings(skipped_wrapper)] == ["overlap"],
      str(review.page_findings(skipped_wrapper)))

parented = {"page": 2, "canvas": {"w": 1920, "h": 1080},
            "blocks": [_text_blk(1, 1, "Alpha heading", parent=-1),
                       _text_blk(9, 2, "Beta body copy", parent=-1)]}
check("the probe's parent index decides containment when present",
      [b["i"] for b in review._text_blocks(parented)] == [1, 9],
      str([b["i"] for b in review._text_blocks(parented)]))

nested = {"page": 2, "canvas": {"w": 1920, "h": 1080},
          "blocks": [_text_blk(1, 1, "Title Body", parent=-1),
                     _text_blk(2, 2, "Body", parent=1)]}
check("a recorded parent still absorbs its child (no false overlap)",
      [b["i"] for b in review._text_blocks(nested)] == [2],
      str([b["i"] for b in review._text_blocks(nested)]))
check("...and produces no findings", review.page_findings(nested) == [], str(review.page_findings(nested)))

zero_slide = {"page": 2, "canvas": {"w": 1920, "h": 1080},
              "slide": {"x": 0, "y": 0, "w": 0, "h": 0}, "blocks": []}
zero_findings = review.page_findings(zero_slide)
check("a 0x0 slide is a blocker, not a clean page",
      [f["kind"] for f in zero_findings] == ["render"] and zero_findings[0]["severity"] == "blocker",
      str(zero_findings))

# ── R07 repair: every live page must be addressable (fail-closed) ────────

check("page inventory: a fully named deck is clean", review.page_inventory_problem(DECK_OK) is None)
unnamed = DECK_OK.replace('<section data-page="2" class="slide">', '<section class="slide">')
problem = review.page_inventory_problem(unnamed) or ""
check("page inventory: a section without data-page is a problem",
      "section #2" in problem, problem)
duplicated = DECK_OK.replace('<section data-page="2" class="slide">',
                             '<section data-page="1" class="slide">')
problem = review.page_inventory_problem(duplicated) or ""
check("page inventory: a duplicated data-page is a problem", "twice" in problem, problem)
check("page inventory: the duplicated deck really has fewer pages than slides",
      review.deck_pages(duplicated) == [1] and len(review.section_page_numbers(duplicated)) == 2)
check("page inventory: a document without slides is not an inventory problem",
      review.page_inventory_problem("<html><body><p>hi</p></body></html>") is None)
fake_in_script = ("<html><body><div class=\"deck\">"
                  "<section data-page=\"1\" class=\"slide\">a</section>"
                  "<script>/* <section class=\"slide\" data-no-logo> */</script>"
                  "<!-- <section class=\"slide\">commented out</section> -->"
                  "</div></body></html>")
check("page inventory: sections faked inside scripts/comments do not count",
      review.page_inventory_problem(fake_in_script) is None,
      str(review.section_page_numbers(fake_in_script)))
check("page inventory: a single-quoted class='slide' without data-page is still caught",
      "section #1" in (review.page_inventory_problem(
          "<div class=\"deck\"><section class='slide'>x</section></div>") or ""),
      str(review.page_inventory_problem(
          "<div class=\"deck\"><section class='slide'>x</section></div>")))

# ── R07 repair (round 2): legal HTML must parse the way a browser parses it ──

ODD_QUOTING_A = ('<div class="deck"><section data-page="1" class="slide">one</section>'
                 '<section class=slide><h1>two</h1></section></div>')
problem = review.page_inventory_problem(ODD_QUOTING_A) or ""
check("page inventory: an unquoted class=slide is still a live section",
      "section #2" in problem, problem or "no problem")
ODD_QUOTING_B = ('<div class="deck"><section data-page="1" class="slide">one</section>'
                 '<section data-note="Revenue > Costs" class="slide"><h1>two</h1></section></div>')
problem = review.page_inventory_problem(ODD_QUOTING_B) or ""
check("page inventory: a '>' inside a quoted attribute does not hide the section",
      "section #2" in problem, problem or "no problem")
check("...and the quoted '>' deck keeps both sections in document order",
      review.section_page_numbers(ODD_QUOTING_B) == [1, None],
      str(review.section_page_numbers(ODD_QUOTING_B)))
DUP_GT = ('<div class="deck"><section data-page="1" class="slide">A</section>'
          '<section data-page="1" title="Growth > Churn" class="slide">B</section></div>')
problem = review.page_inventory_problem(DUP_GT) or ""
check("page inventory: a duplicate data-page behind a '>' attribute is caught",
      "twice" in problem, problem or "no problem")
check("deck_pages ignores a commented-out section",
      review.deck_pages('<div class="deck"><section data-page="1" class="slide">a</section>'
                        '<!-- <section data-page="9" class="slide">x</section> --></div>') == [1])
check("deck_pages accepts an unquoted data-page=2",
      review.deck_pages('<div class="deck"><section data-page=2 class="slide">a</section></div>') == [2])
check("page inventory: an unquoted data-page=2 is addressable",
      review.page_inventory_problem(
          '<div class="deck"><section data-page=2 class="slide">a</section></div>') is None)
# C-1 (round 2): a non-slide <section data-page="2"> earlier in the document used to
# count as page 2 AND shadow the real slide 2 (the probe selected section[data-page=N]
# while the inventory reasoned over section.slide), so the stray was measured/screenshotted
# and the real slide never covered - finalize still printed OK. Discovery and the probe
# must count the same slide-only set.
check("deck_pages counts only <section class=\"slide\"> pages (a stray section is not a page)",
      review.deck_pages('<div class="deck"><section data-page="2">stray</section>'
                        '<section data-page="1" class="slide">a</section></div>') == [1])
check("the probe selects section.slide[data-page=N], not any section",
      "querySelector('section.slide[data-page=" in review.PROBE_JS
      and "querySelector('section[data-page=" not in review.PROBE_JS)
# C-NEW1 (round 4): ignoring a stray data-page section still let it paint into a page's
# screenshot while never being measured. The inventory now refuses the deck outright and
# names the offender (fail-closed), so a shadowing element cannot ride an OK.
stray_problem = review.page_inventory_problem(
    '<div class="deck"><section data-page="2">stray</section>'
    '<section data-page="1" class="slide">a</section></div>')
check("page inventory refuses a stray <section data-page> and names it (fail-closed)",
      stray_problem is not None and "section #1" in stray_problem
      and 'data-page="2"' in stray_problem and "not a live slide" in stray_problem,
      stray_problem or "")
check("...a valueless <section data-page> is refused too",
      review.page_inventory_problem(
          '<div class="deck"><section data-page>stray</section>'
          '<section data-page="1" class="slide">a</section></div>') is not None)
check("...and a real slide's data-page is never mistaken for a stray",
      review.page_inventory_problem(
          '<div class="deck"><section data-page="1" class="slide">a</section></div>') is None)
check("...a commented-out stray is prose, not a refusal",
      review.page_inventory_problem(
          '<div class="deck"><!-- <section data-page="2">x</section> -->'
          '<section data-page="1" class="slide">a</section></div>') is None)

# ── R07 repair (round 2): non-inlined local assets are refused ──────────

check("a local <img src> is refused as not inlined",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img src="pic.png" alt="pic"></section></div>') is not None)
check("an unquoted <img src=pic.png> is still caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img src=pic.png alt=pic></section></div>') is not None)
srcset_problem = review.local_asset_problem(
    '<div class="deck"><section data-page="1" class="slide">'
    '<img srcset="data:image/png;base64,AAA 1x, pic.png 2x" alt="p">'
    "</section></div>") or ""
check("a local srcset candidate is caught, its data URL and descriptors are not",
      "pic.png" in srcset_problem and "base64" not in srcset_problem, srcset_problem)
check("a srcset that is only a data URL is self-contained",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img srcset="data:image/png;base64,AAA 1x, data:image/png;base64,BBB 2x" alt="p">'
          "</section></div>") is None)
check("a data: <img> is self-contained",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img src="data:image/png;base64,AAAA" alt="x"></section></div>') is None)
check("a remote <img> is left to the static H2 gate",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img src="https://example.invalid/a.png" alt="x"></section></div>') is None)
check("template placeholders are not broken images",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<img src="{{shot}}" alt="…"></section></div>') is None)
check("a CSS background url() is caught (the hole the <img> gate leaves)",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          "<style>.hero{background-image:url('bg.png')}</style></section></div>") is not None)
check("a CSS url() in an inline style attribute is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<div style="background-image: url(assets/bg.png)"></div></section></div>') is not None)
check("a data: CSS url() is self-contained",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          "<style>.hero{background:url(data:image/gif;base64,R0lGOD)}</style></section></div>") is None)
check("url(#paint) and url(var(--x)) are not file references",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          "<style>.a{fill:url(#g)}.b{background-image:url(var(--img))}</style></section></div>") is None)
check("a url() inside a <script> string is prose, not an asset",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<script>var css = "url(pic.png)";</script></section></div>') is None)

# ── R07 repair (round 3): every reference kind a one-file artifact must carry ──

check("an SVG <image href> is caught (the <img> gate misses it)",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg viewBox="0 0 10 10"><image href="hero-picture.png"/></svg></section></div>') is not None)
check("an SVG <image xlink:href> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><image xlink:href="pic.png"/></svg></section></div>') is not None)
check("an SVG <image href=\"#icon\"> is an in-page reference, not a file",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><image href="#icon"/></svg></section></div>') is None)
check("an SVG <use href=\"sprite.svg#icon\"> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><use href="sprite.svg#icon"/></svg></section></div>') is not None)
check("<input type=image src> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<input type="image" src="btn.png" alt="go"></section></div>') is not None)
check("<input type=text> is not an image",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<input type="text" name="x"></section></div>') is None)
check("<video poster> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<video poster="pic.png"></video></section></div>') is not None)
check("<video src> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<video src="clip.mp4"></video></section></div>') is not None)
check("<source src> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<video><source src="clip.mp4"></video></section></div>') is not None)
check("a legacy <body background> is caught",
      review.local_asset_problem(
          '<body background="pic.png"><div class="deck">'
          '<section data-page="1" class="slide">x</section></div></body>') is not None)
check("a local <link rel=stylesheet> is caught",
      review.local_asset_problem(
          '<head><link rel="stylesheet" href="theme.css"></head><body><div class="deck">'
          '<section data-page="1" class="slide">x</section></div></body>') is not None)
check("a remote <link rel=stylesheet> is left alone (offline render drops it)",
      review.local_asset_problem(
          '<head><link rel="stylesheet" href="https://fonts.example/x.css"></head><body>'
          '<div class="deck"><section data-page="1" class="slide">x</section></div></body>') is None)
check("a bare @import \"theme.css\" is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import "theme.css";</style></section></div>') is not None)
check("an @import url(\"theme.css\") is caught too",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import url("theme.css");</style></section></div>') is not None)
check("a remote @import is left to the render",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import url("https://fonts.example/x.css");</style></section></div>') is None)
check("a local <script src> is caught (it would not travel either)",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">x</section></div>'
          '<script src="app.js"></script>') is not None)
# C-1/D-1: the documented logo path (`<body data-logo=…>`, read by assets/runtime.js to
# build `.deck-logo`) is a local file like any other image reference.
check("a data-logo reference is caught (the runtime builds .deck-logo from it)",
      review.local_asset_problem(
          '<body data-logo="logo.svg"><div class="deck">'
          '<section data-page="1" class="slide">x</section></div></body>') is not None)
check("data-logo on <html> is caught too",
      review.local_asset_problem(
          '<html data-logo="logo.svg"><body><div class="deck">'
          '<section data-page="1" class="slide">x</section></div></body></html>') is not None)
check("a data: data-logo is self-contained",
      review.local_asset_problem(
          '<body data-logo="data:image/svg+xml;base64,AAAA"><div class="deck">'
          '<section data-page="1" class="slide">x</section></div></body>') is None)
check("data-logo-position / data-logo-size / data-logo-print are values, not files",
      review.local_asset_problem(
          '<body data-logo-position="bottom-right" data-logo-size="40px">'
          '<div class="deck" data-logo-print="top-right">'
          '<section data-page="1" class="slide">x</section></div></body>') is None)
# C-1 residual: `@import"theme.css";` is valid CSS (the at-keyword ends at the quote)
# and Chrome applies it, but CSS_IMPORT_RE required whitespace, so it leaked end-to-end
# (render 0 -> record 0 -> finalize 0 while the imported local CSS would not travel).
check('@import"theme.css"; (no whitespace after the at-keyword) is caught',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import"theme.css";</style></section></div>') is not None)
check("...and the single-quoted tight form is caught too",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          "<style>@import'theme.css';</style></section></div>") is not None)
check('a remote tight @import"https://..." is left to the render',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import"https://fonts.example/x.css";</style></section></div>') is None)
# C-1 residual (round 2): comments between @import's tokens and a CSS-escaped at-keyword
# are valid CSS Chrome applies, but the literal regex matched neither, so a local sheet
# that will not travel still rode render 0 -> record 0 -> finalize 0.
check('@import/*c*/"theme.css" (comment before the string) is caught',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import/*c*/"theme.css";</style></section></div>') is not None)
check('@import url(/*c*/"theme.css") (comment inside url()) is caught',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@import url(/*c*/"theme.css");</style></section></div>') is not None)
check('@\\69 mport "theme.css" (escaped at-keyword) is caught',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@\\69 mport "theme.css";</style></section></div>') is not None)
check("...and the escaped remote form stays non-local",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>@\\69 mport "https://fonts.example/x.css";</style></section></div>') is None)
check("a comment elsewhere in the sheet does not break the import scan",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<style>/* theme */ @import "theme.css";</style></section></div>') is not None)
# C-1 residual (new shape): `image-set('bg.png' 1x)` has no url() to match, yet Chrome
# resolves the quoted candidate to a real file URL (`image-set(url("file:///…") 1dppx)`,
# probed), so it is a live local reference the url()-only scan missed.
def _imageset(css: str) -> str | None:
    return review.local_asset_problem(
        '<div class="deck"><section data-page="1" class="slide">'
        f'<div style="{css}"></div></section></div>')

check("image-set('bg.png' 1x) string candidate is caught",
      _imageset("background-image:image-set('bg.png' 1x)") is not None)
check("-webkit-image-set('bg.png' 1x) is caught too",
      _imageset("background-image:-webkit-image-set('bg.png' 1x)") is not None)
check("image-set(url(bg.png) 1x) keeps working (the url() form)",
      _imageset("background-image:image-set(url(bg.png) 1x)") is not None)
check("every candidate of a multi-candidate image-set is scanned",
      (lambda p: p is not None and "a.png" in p and "b.png" in p)(
          _imageset("background-image:image-set('a.png' 1x, 'b.png' 2x)")))
check("a ')' inside a quoted image-set candidate does not truncate the scan",
      _imageset("background-image:image-set('a)b.png' 1x)") is not None)
check("an image-set candidate in a stylesheet <style> block is caught too",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          "<style>.hero{background-image:image-set('bg.png' 1x)}</style></section></div>") is not None)
check("a data: image-set candidate is self-contained",
      _imageset('background-image:image-set("data:image/png;base64,AAAA" 1x)') is None)
check("a remote image-set candidate is left to the render",
      _imageset('background-image:image-set("https://example.invalid/a.png" 1x)') is None)
check("an image-set template placeholder is not a file",
      _imageset('background-image:image-set("{{hero}}" 1x)') is None)
# C-1 residual: SVG filter primitive image, the same shape as <image href>.
check("an SVG <feImage href> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><filter><feImage href="pic.png"/></filter></svg></section></div>') is not None)
check("an SVG <feImage xlink:href> is caught",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><filter><feImage xlink:href="pic.png"/></filter></svg></section></div>') is not None)
check("a fragment <feImage href='#f'> is an in-page reference, not a file",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><filter><feImage href="#f"/></filter></svg></section></div>') is None)
# C-1 residual (round 2): a url() in an SVG presentation attribute is not inside style=,
# and none of these tags are in REF_ATTRS, so filter/clip-path/mask loading a local file
# shipped a broken shape with no geometry finding at all.
check('an SVG filter="url(pic.svg#f)" presentation attribute is caught',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><rect filter="url(pic.svg#f)"/></svg></section></div>') is not None)
check('clip-path="url(pic.svg#c)" is caught too',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><g clip-path="url(pic.svg#c)"/></svg></section></div>') is not None)
check('mask="url(pic.svg#m)" is caught too',
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><g mask="url(pic.svg#m)"/></svg></section></div>') is not None)
check("a fragment filter/clip-path is an in-page reference, not a file",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><rect filter="url(#blur)"/><g clip-path="url(#clip)"/></svg></section></div>') is None)
check("a data: presentation-attribute url() is self-contained",
      review.local_asset_problem(
          '<div class="deck"><section data-page="1" class="slide">'
          '<svg><rect filter="url(data:image/svg+xml;base64,AA)"/></svg></section></div>') is None)

# C-NEW2 (round 5, fail-open): a local image-set candidate routed through a CSS custom
# property is invisible to the literal scan, while Chrome resolves `--u` at computed-value
# time and fetches the file (real Chrome proof further down). Refuse rather than resolve:
# the property may be declared anywhere in the document.
def _page(markup: str) -> str:
    return ('<div class="deck"><section data-page="1" class="slide">'
            + markup + "</section></div>")

check("image-set(var(--u) 1x) with a string custom property is refused",
      review.local_asset_problem(_page(
          '<style>:root{--u:"vbg.png"}.s{background-image:image-set(var(--u) 1x)}</style>')) is not None)
check("...the same indirection in a style attribute is refused too",
      review.local_asset_problem(_page(
          '<div style="--u:\'inl.png\';background-image:image-set(var(--u) 1x)"></div>')) is not None)
check("url(var(--u)) is inert in Chrome (computed none), so it is not refused",
      review.local_asset_problem(_page(
          '<div style="background-image:url(var(--u))"></div>')) is None)
check("a plain colour var() is not a reference (no false positive)",
      review.local_asset_problem(_page('<div style="background:var(--bg)"></div>')) is None)
check("a candidate literally named var(--x).png is not a var() indirection",
      review.local_asset_problem(_page(
          '<div style="background-image:url(\'var(--x).png\')"></div>')) is None)

# C-NEW3 (round 5, fail-open): `srcdoc` is markup Chrome parses and resolves relative
# references in, but html.parser hands it over as an opaque attribute value - scan it as
# markup, bounded, instead of shipping the invisible broken reference.
check("a local <img> inside <iframe srcdoc> is refused",
      review.local_asset_problem(_page(
          '<iframe srcdoc="<img src=\'srcd.png\'>"></iframe>')) is not None)
check("...and the refusal names the srcdoc route",
      "srcdoc" in (review.local_asset_problem(_page(
          '<iframe srcdoc="<img src=\'srcd.png\'>"></iframe>')) or ""))
check("a data: image inside srcdoc is self-contained",
      review.local_asset_problem(_page(
          '<iframe srcdoc="<img src=\'data:image/png;base64,AA\'>"></iframe>')) is None)
check("a CSS url() inside srcdoc is refused too",
      review.local_asset_problem(_page(
          '<iframe srcdoc="<style>.x{background:url(vbg.png)}</style>"></iframe>')) is not None)
check("srcdoc markup without local references stays clean",
      review.local_asset_problem(_page('<iframe srcdoc="<p>hello</p>"></iframe>')) is None)
check("a nested srcdoc is followed",
      review.local_asset_problem(_page(
          '<iframe srcdoc="<iframe srcdoc=\'<img src=nest.png>\'></iframe>"></iframe>')) is not None)


def _wrap_srcdoc(markup: str) -> str:
    # real nesting must entity-escape the inner markup; quote juggling breaks at level 3
    return f'<iframe srcdoc="{_html.escape(markup, quote=True)}"></iframe>'


deep_srcdoc = "<img src=deep.png>"
for _ in range(getattr(review, "SRCDOC_MAX_DEPTH", 4) + 2):
    deep_srcdoc = _wrap_srcdoc(deep_srcdoc)
check("srcdoc nesting past the scan depth is refused, not silently skipped",
      review.local_asset_problem(_page(deep_srcdoc)) is not None)

# C-NEW1 (round 5, fail-open): a page over the 600-block cap was only partially measured,
# so a clipped block after the cap produced findings=[] and finalize still printed OK.
check("truncation_problem() exists (the cap must be blockable)",
      callable(getattr(review, "truncation_problem", None)))
_trunc = (review.truncation_problem({"page": 3, "truncated": True, "blocks": [{}] * 600,
                                     "element_count": 708})
          if callable(getattr(review, "truncation_problem", None)) else None)
check("a truncated page names the cap and the measured/total counts",
      _trunc is not None and "600" in _trunc and "708" in _trunc, str(_trunc))
check("a page that measured every element is not a truncation problem",
      callable(getattr(review, "truncation_problem", None))
      and review.truncation_problem({"page": 3, "blocks": [{}], "element_count": 1}) is None)

# ...and the cap is wired into `render` itself (no Chromium: a fake run_chrome returns a
# real marker payload, so the whole cmd_render path runs).
def _fake_chrome_truncated(chrome, page_html, png, canvas, timeout=60, attempts=2):
    png.parent.mkdir(parents=True, exist_ok=True)
    png.write_bytes(b"\x89PNG\r\n\x1a\ntruncated")
    payload = {"page": 1, "canvas": {"w": 1920, "h": 1080}, "scale": 1.0,
               "slide": {"x": 0, "y": 0, "w": 1920, "h": 1080}, "blocks": [],
               "truncated": True, "element_count": 708, "overflow_blocks": [],
               "fonts_ready": True, "font_status": "loaded"}
    blob = base64.b64encode(json.dumps(payload).encode("utf-8")).decode("ascii")
    return f'<script type="application/json" id="fatiao-review-data">{blob}</script>', ""

orig_find_chrome, orig_run_chrome = review.find_chrome, review.run_chrome
trunc_tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-review-cap-"))
try:
    cap_deck = trunc_tmp / "deck.html"
    cap_deck.write_text(DECK_OK, encoding="utf-8")
    review.find_chrome = lambda: Path("/fake/chrome")
    review.run_chrome = _fake_chrome_truncated
    cap_err = io.StringIO()
    with contextlib.redirect_stderr(cap_err):
        cap_rc = review.cmd_render(argparse.Namespace(deck=str(cap_deck),
                                                      out=trunc_tmp / ".review"))
    check("render fails a page that hit the measurement cap", cap_rc == 1, cap_err.getvalue()[-300:])
    check("...naming the cap and the counts",
          "600" in cap_err.getvalue() and "708" in cap_err.getvalue(),
          cap_err.getvalue()[-300:])
    check("...and commits no render state",
          not (trunc_tmp / ".review" / "render.json").exists())
finally:
    review.find_chrome, review.run_chrome = orig_find_chrome, orig_run_chrome
    shutil.rmtree(trunc_tmp, ignore_errors=True)

# D-4: the delivery diagram must name `check` - `lint` alone exits 0 on a relative
# `<img src>` (the inlining gate lives in `check`), so a model following the diagram would
# skip the gate this whole module exists for.
_review_doc = (ROOT / "references" / "review.md").read_text(encoding="utf-8")
check("the review doc's delivery diagram uses deck.py check, not the lint-only form",
      "deck.py check → deck.py review render" in _review_doc
      and "deck.py lint → deck.py review render" not in _review_doc)
# C-1 doc/behaviour mismatch: after the misses above the scan cannot honestly claim
# universality; the doc must enumerate the refused kinds instead.
check("the review doc lists the refused reference kinds instead of claiming universality",
      "every way a local file can be named" not in _review_doc)

# render refuses these before any browser is launched, so no Chromium is needed here.
asset_tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-review-assets-"))
try:
    img_deck = asset_tmp / "img.html"
    img_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body><div class="deck">'
        '<section data-page="1" class="slide"><img src="pic.png" alt="p" width="200" height="100">'
        "</section></div></body></html>", encoding="utf-8")
    res = run("render", str(img_deck), "--out", str(asset_tmp / ".review"), cwd=asset_tmp)
    check("render refuses a deck with a non-inlined <img>",
          res.returncode == 1 and "not inlined" in res.stderr, res.stderr[-300:])
    check("...and writes no render state", not (asset_tmp / ".review" / "render.json").exists())
    bg_deck = asset_tmp / "bg.html"
    bg_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        ".slide{position:absolute;inset:0}.hero{background-image:url(bg.png)}</style></head>"
        '<body><div class="deck"><section data-page="1" class="slide"><div class="hero"></div>'
        "</section></div></body></html>", encoding="utf-8")
    res = run("render", str(bg_deck), "--out", str(asset_tmp / ".review-bg"), cwd=asset_tmp)
    check("render refuses a CSS background url() the static image gate misses",
          res.returncode == 1 and "url('bg.png')" in res.stderr, res.stderr[-300:])
    svg_deck = asset_tmp / "svg.html"
    svg_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body><div class="deck">'
        '<section data-page="1" class="slide">'
        '<svg viewBox="0 0 10 10"><image href="hero-picture.png"/></svg>'
        "</section></div></body></html>", encoding="utf-8")
    res = run("render", str(svg_deck), "--out", str(asset_tmp / ".review-svg"), cwd=asset_tmp)
    check("render refuses an SVG <image href> the static image gate misses",
          res.returncode == 1 and 'image href="hero-picture.png"' in res.stderr, res.stderr[-300:])
    link_deck = asset_tmp / "link.html"
    link_deck.write_text(
        '<!doctype html><html><head><link rel="stylesheet" href="theme.css"></head><body>'
        '<div class="deck"><section data-page="1" class="slide">x</section></div>'
        "</body></html>", encoding="utf-8")
    res = run("render", str(link_deck), "--out", str(asset_tmp / ".review-link"), cwd=asset_tmp)
    check("render refuses a local <link rel=stylesheet>",
          res.returncode == 1 and "theme.css" in res.stderr, res.stderr[-300:])
    import_deck = asset_tmp / "import.html"
    import_deck.write_text(
        '<!doctype html><html><head><style>@import "theme.css";.deck{width:1920px;'
        'height:1080px}.slide{position:absolute;inset:0}</style></head><body>'
        '<div class="deck"><section data-page="1" class="slide">x</section></div>'
        "</body></html>", encoding="utf-8")
    res = run("render", str(import_deck), "--out", str(asset_tmp / ".review-import"), cwd=asset_tmp)
    check('render refuses a bare @import "theme.css"',
          res.returncode == 1 and 'theme.css' in res.stderr, res.stderr[-300:])
    logo_deck = asset_tmp / "logo.html"
    logo_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body data-logo="logo.svg">'
        '<div class="deck"><section data-page="1" class="slide">x</section></div>'
        "</body></html>", encoding="utf-8")
    res = run("render", str(logo_deck), "--out", str(asset_tmp / ".review-logo"), cwd=asset_tmp)
    check("render refuses the data-logo the static image gate misses",
          res.returncode == 1 and 'data-logo="logo.svg"' in res.stderr, res.stderr[-300:])
    check("...and writes no render state for the data-logo deck",
          not (asset_tmp / ".review-logo" / "render.json").exists())
    tight_import = asset_tmp / "import_tight.html"
    tight_import.write_text(
        '<!doctype html><html><head><style>@import"theme.css";.deck{width:1920px;'
        'height:1080px}.slide{position:absolute;inset:0}</style></head><body>'
        '<div class="deck"><section data-page="1" class="slide">x</section></div>'
        "</body></html>", encoding="utf-8")
    res = run("render", str(tight_import), "--out", str(asset_tmp / ".review-import-tight"),
              cwd=asset_tmp)
    check('render refuses @import"theme.css" (no whitespace after the at-keyword)',
          res.returncode == 1 and "theme.css" in res.stderr, res.stderr[-300:])
    imgset_deck = asset_tmp / "imageset.html"
    imgset_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body><div class="deck">'
        '<section data-page="1" class="slide">'
        '<div style="background-image:image-set(\'bg.png\' 1x)"></div>'
        "</section></div></body></html>", encoding="utf-8")
    res = run("render", str(imgset_deck), "--out", str(asset_tmp / ".review-imageset"),
              cwd=asset_tmp)
    check("render refuses an image-set('bg.png' 1x) string candidate",
          res.returncode == 1 and "bg.png" in res.stderr, res.stderr[-300:])
    esc_import = asset_tmp / "import_escaped.html"
    esc_import.write_text(
        '<!doctype html><html><head><style>@\\69 mport "theme.css";.deck{width:1920px;'
        'height:1080px}.slide{position:absolute;inset:0}</style></head><body>'
        '<div class="deck"><section data-page="1" class="slide">x</section></div>'
        "</body></html>", encoding="utf-8")
    res = run("render", str(esc_import), "--out", str(asset_tmp / ".review-import-escaped"),
              cwd=asset_tmp)
    check("render refuses an @import with a CSS-escaped at-keyword",
          res.returncode == 1 and "theme.css" in res.stderr, res.stderr[-300:])
    pres_deck = asset_tmp / "presentation_attr.html"
    pres_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body><div class="deck">'
        '<section data-page="1" class="slide">'
        '<svg><rect filter="url(pic.svg#f)"/></svg></section></div></body></html>',
        encoding="utf-8")
    res = run("render", str(pres_deck), "--out", str(asset_tmp / ".review-presentation-attr"),
              cwd=asset_tmp)
    check("render refuses a url() in an SVG presentation attribute",
          res.returncode == 1 and "pic.svg" in res.stderr, res.stderr[-300:])

    # C-NEW2/C-NEW3 wired into `render` (the refusal happens before Chromium discovery,
    # so nothing is launched here).
    var_deck = asset_tmp / "var-image.html"
    var_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}:root{--u:"vbg.png"}'
        ".hero{background-image:image-set(var(--u) 1x)}</style></head><body><div class=\"deck\">"
        '<section data-page="1" class="slide"><div class="hero"></div></section>'
        "</div></body></html>", encoding="utf-8")
    res = run("render", str(var_deck), "--out", str(asset_tmp / ".review-var"), cwd=asset_tmp)
    check("render refuses an image-set candidate behind var()",
          res.returncode == 1 and "custom property" in res.stderr, res.stderr[-300:])
    srcdoc_deck = asset_tmp / "srcdoc.html"
    srcdoc_deck.write_text(
        '<!doctype html><html><head><style>.deck{width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}</style></head><body><div class="deck">'
        '<section data-page="1" class="slide">'
        '<iframe srcdoc="<img src=\'srcd.png\'>"></iframe></section></div></body></html>',
        encoding="utf-8")
    res = run("render", str(srcdoc_deck), "--out", str(asset_tmp / ".review-srcdoc"),
              cwd=asset_tmp)
    check("render refuses a local <img> inside iframe srcdoc",
          res.returncode == 1 and "srcdoc" in res.stderr, res.stderr[-300:])
    # Round 5: the fix text still claimed a CSS url() / SVG <image> "must be inlined by
    # hand" although `deck.py inline` rewrites both (R16 widening).
    res = run("render", str(bg_deck), "--out", str(asset_tmp / ".review-bg-text"), cwd=asset_tmp)
    check("the render fix text points at deck.py inline, not hand-inlining",
          res.returncode == 1 and "deck.py inline" in res.stderr
          and "must be inlined by hand" not in res.stderr, res.stderr[-400:])
    check("...and says a CSS url() is part of what deck.py inline rewrites",
          "a CSS url() in <style>/style=" in res.stderr, res.stderr[-400:])
finally:
    shutil.rmtree(asset_tmp, ignore_errors=True)

# ── R07 repair (round 2): finalize re-derives instead of trusting render.json ──

CLIPPED_BLOCK = {"i": 0, "depth": 1, "tag": "div", "cls": "box", "text": "a b c",
                 "has_text": True, "rect": {"x": 100, "y": 100, "w": 400, "h": 60},
                 "scroll": {"w": 400, "h": 200}, "client": {"w": 400, "h": 60},
                 "overflow": "visible/hidden", "font_size": 24, "child_count": 1,
                 "clipped": True}

def _synthetic_state(root: Path, name: str, deck: Path, html: str, pages: list[dict],
                     canvas: dict | None = None) -> Path:
    """A hand-built render.json + one PNG per page; no Chromium involved."""
    review_dir = root / name
    (review_dir / "pages").mkdir(parents=True, exist_ok=True)
    for page in pages:
        png = review_dir / page["png"]
        png.write_bytes(b"\x89PNG\r\n\x1a\nsynthetic")
        page["png_sha1"] = review.sha1_file(png)
    state = {"deck": str(deck), "deck_sha": review.sha1_file(deck),
             "shared_hash": review.shared_hash(html),
             "canvas": canvas or {"w": 1920, "h": 1080}, "pages": pages}
    (review_dir / "render.json").write_text(json.dumps(state), encoding="utf-8")
    return review_dir

tamper_tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-review-tamper-"))
try:
    one_page = DECK_OK.replace('<section data-page="2" class="slide">'
                               "<h1>Page two title</h1><p>Second page body.</p></section>", "")
    tamper_deck = tamper_tmp / "deck.html"
    tamper_deck.write_text(one_page, encoding="utf-8")
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [CLIPPED_BLOCK], "findings": []}
    review_dir = _synthetic_state(tamper_tmp, ".review-derived", tamper_deck, one_page, [page])
    res = run("record", "--slide", "1", "--verdict", "pass", "--summary", "looked fine",
              "--out", str(review_dir), cwd=tamper_tmp)
    check("a pass can be recorded against a hand-built render state",
          res.returncode == 0, res.stderr[-200:])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize re-derives findings: an edited `findings: []` cannot hide a clipped block",
          res.returncode == 1 and "clipped" in res.stdout and "do not match" in res.stdout,
          res.stdout[-400:])

    review_dir = _synthetic_state(tamper_tmp, ".review-empty", tamper_deck, one_page, [])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize refuses a render.json whose page list does not cover the deck",
          res.returncode == 1 and "covers page" in res.stdout, res.stdout[-300:])

    derived = review.page_findings({"page": 1, "blocks": [CLIPPED_BLOCK]}, (1920, 1080))
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [CLIPPED_BLOCK], "findings": derived}
    review_dir = _synthetic_state(tamper_tmp, ".review-canvas", tamper_deck, one_page, [page],
                                  canvas={"w": 9999, "h": 9999})
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize refuses a render.json measured for another canvas",
          res.returncode == 1 and "another deck" in res.stdout, res.stdout[-300:])

    # C-NEW1 (round 5): a page over the 600-block cap was only partially measured; a fresh
    # pass review must not carry it past the gate (the blocks after the cap were never
    # looked at).
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [], "findings": [],
            "truncated": True, "element_count": 708}
    review_dir = _synthetic_state(tamper_tmp, ".review-truncated", tamper_deck, one_page, [page])
    res = run("record", "--slide", "1", "--verdict", "pass", "--summary", "looked at the png",
              "--out", str(review_dir), cwd=tamper_tmp)
    check("a pass can be recorded on a truncated render state",
          res.returncode == 0, res.stderr[-200:])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize blocks a truncated (partially measured) page even with a fresh pass",
          res.returncode == 1 and "600" in res.stdout and "measurement cap" in res.stdout
          and "OK: every page" not in res.stdout,
          res.stdout[-500:])

    # Round 5 (D-5): finalize's asset prescription must not send the reader hand-inlining
    # what `deck.py inline` rewrites (a CSS url() in a style block/attribute).
    asset_html = one_page.replace("</style>", ".hero{background-image:url(bg.png)}</style>")
    assert asset_html != one_page
    asset_deck = tamper_tmp / "deck_asset.html"
    asset_deck.write_text(asset_html, encoding="utf-8")
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [], "findings": []}
    review_dir = _synthetic_state(tamper_tmp, ".review-asset-text", asset_deck, asset_html, [page])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize's asset prescription names deck.py inline and what it rewrites",
          res.returncode == 1 and "deck.py inline" in res.stdout
          and "a CSS url() in <style>/style=" in res.stdout
          and "must be inlined by hand" not in res.stdout, res.stdout[-500:])

    two_deck = tamper_tmp / "deck2.html"
    two_deck.write_text(DECK_OK, encoding="utf-8")
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [], "findings": []}
    review_dir = _synthetic_state(tamper_tmp, ".review-skipped", two_deck, DECK_OK, [page])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize refuses a render that skipped a live page",
          res.returncode == 1 and "covers page" in res.stdout, res.stdout[-300:])

    # finalize fail-open corner (verifier): pages built from <div class="slide"> are not
    # addressable, so a hand-built {"pages": []} matched the empty expected list ([]==[])
    # and rode a vacuous OK out of the coverage check.
    div_html = ('<!doctype html><html><head><style>.deck{width:1920px;height:1080px;'
                'position:relative}.slide{position:absolute;inset:0}</style></head><body>'
                '<div class="deck"><div class="slide" data-page="1">one</div>'
                '<div class="slide" data-page="2">two</div></div></body></html>')
    div_deck = tamper_tmp / "deck_divs.html"
    div_deck.write_text(div_html, encoding="utf-8")
    res = run("render", str(div_deck), "--out", str(tamper_tmp / ".review-divs-render"),
              cwd=tamper_tmp)
    check("render refuses a deck with no addressable <section data-page=N> page",
          res.returncode == 1 and "no <section data-page" in res.stderr, res.stderr[-300:])
    review_dir = _synthetic_state(tamper_tmp, ".review-divs", div_deck, div_html, [])
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("finalize refuses the same deck even with an empty render.json (no vacuous pass)",
          res.returncode == 1 and "no addressable" in res.stdout, res.stdout[-300:])

    # record must not accept an issue anchored to a page the render never produced.
    page = {"page": 1, "png": "pages/page-1.png", "blocks": [], "findings": []}
    review_dir = _synthetic_state(tamper_tmp, ".review-anchors", tamper_deck, one_page, [page])
    ghost = json.dumps([{"severity": "major", "slide": 5, "description": "ghost",
                         "suggested_fix": "n/a"}])
    res = run("record", "--slide", "1", "--verdict", "fail", "--summary", "ghost anchor",
              "--issues", ghost, "--out", str(review_dir), cwd=tamper_tmp)
    check("record refuses an issue anchored to a page the render does not have",
          res.returncode == 1 and "slide 5" in res.stderr, res.stderr[-300:])
    check("...and records nothing", not (review_dir / "reviews.jsonl").exists())
    res = run("record", "--slide", "1", "--verdict", "fail", "--summary", "real anchor",
              "--issues", json.dumps([{"severity": "major", "slide": 1, "description": "real",
                                       "suggested_fix": "fix"}]),
              "--out", str(review_dir), cwd=tamper_tmp)
    check("record accepts an issue anchored to a rendered page",
          res.returncode == 0, res.stderr[-300:])
    res = run("record", "--kind", "export", "--slide", "0", "--verdict", "fail",
              "--summary", "x", "--issues", ghost, "--out", str(review_dir), cwd=tamper_tmp)
    check("record refuses a ghost anchor on an export review too",
          res.returncode == 1 and "slide 5" in res.stderr, res.stderr[-300:])
    res = run("record", "--slide", "1", "--verdict", "pass", "--summary", "deck note",
              "--issues", json.dumps([{"severity": "minor", "slide": 0, "description": "note",
                                       "suggested_fix": "n/a"}]),
              "--out", str(review_dir), cwd=tamper_tmp)
    check("issue slide 0 (whole deck) is still a legal anchor",
          res.returncode == 0, res.stderr[-300:])

    # D-2 (issue #7 F01): the target machine has no python on PATH, so every command this
    # gate prints back must name the skill launcher, never a bare interpreter invocation.
    check("launcher() names a real skill launcher",
          review.launcher() in ("deck.sh", "deck.ps1"), review.launcher())
    check("prescribe() builds a launcher command, not a bare interpreter",
          review.prescribe("review finalize").startswith(review.launcher() + " review finalize"))
    check("review.py source never prescribes a bare python interpreter",
          not re.search(r"\bpython3?\s+scripts/", REVIEW.read_text(encoding="utf-8")))
    review_dir = _synthetic_state(tamper_tmp, ".review-stale", tamper_deck, one_page, [page])
    tamper_deck.write_text(one_page.replace("Page one title", "Renamed title"), encoding="utf-8")
    res = run("finalize", "--out", str(review_dir), cwd=tamper_tmp)
    check("a stale render's prescription is a launcher command",
          res.returncode == 1 and f"{review.launcher()} review render" in res.stdout
          and "python scripts" not in res.stdout, res.stdout[-300:])
    res = run("record", "--slide", "1", "--verdict", "pass", "--summary", "x",
              "--out", str(tamper_tmp / "no-such-review"), cwd=tamper_tmp)
    check("the missing-render hint is a launcher command too",
          res.returncode == 1 and f"{review.launcher()} review render" in res.stderr
          and "python scripts" not in res.stderr, res.stderr[-300:])
finally:
    shutil.rmtree(tamper_tmp, ignore_errors=True)

# ── R07 repair: recorded ancestry decides; the prefix guard is a fallback ─

def _parented_text_block(i: int, text: str, x: int, y: int) -> dict:
    return {"i": i, "depth": 1, "tag": "p", "cls": "", "text": text, "has_text": True,
            "rect": {"x": x, "y": y, "w": 600, "h": 200}, "scroll": {"w": 600, "h": 200},
            "client": {"w": 600, "h": 200}, "overflow": "visible/visible", "font_size": 28,
            "child_count": 0, "clipped": False, "parent": -1}

prefix_overlap = {"page": 1, "canvas": {"w": 1920, "h": 1080}, "scale": 1.0,
                  "blocks": [_parented_text_block(0, "Q3", 200, 200),
                             _parented_text_block(1, "Q3 results", 260, 260)]}
kinds = [f["kind"] for f in review.page_findings(prefix_overlap)]
check("recorded siblings sharing a text prefix still report overlap", kinds == ["overlap"], str(kinds))
guessed = {"page": 1, "canvas": {"w": 1920, "h": 1080},
           "blocks": [{k: v for k, v in b.items() if k != "parent"} for b in prefix_overlap["blocks"]]}
check("without the parent field the depth-stack prefix guard still applies",
      review.page_findings(guessed) == [], str(review.page_findings(guessed)))

# ── R07 repair: ink past the canvas edge although the box fits ───────────

spill_block = {"i": 0, "depth": 1, "tag": "p", "cls": "", "text": "long single line",
               "has_text": True, "rect": {"x": 1200, "y": 400, "w": 500, "h": 18},
               "scroll": {"w": 1573, "h": 18}, "client": {"w": 500, "h": 18},
               "overflow": "visible/visible", "font_size": 28, "child_count": 0,
               "clipped": False, "parent": -1}
spilled = {"page": 1, "canvas": {"w": 1920, "h": 1080}, "scale": 1.0, "blocks": [spill_block]}
check("a box inside the canvas whose glyphs spill past the edge is reported",
      [f["kind"] for f in review.page_findings(spilled)] == ["content_overflow"],
      str(review.page_findings(spilled)))
hidden_spill = dict(spill_block, overflow="hidden/hidden", clipped=True)
check("the same overflow under overflow:hidden is 'clipped', not double-reported",
      [f["kind"] for f in review.page_findings({"page": 1, "canvas": {"w": 1920, "h": 1080},
                                                "scale": 1.0, "blocks": [hidden_spill]})] == ["clipped"])
scaled_block = dict(spill_block, rect={"x": 800, "y": 400, "w": 500, "h": 18},
                    scroll={"w": 1500, "h": 18})
check("content_overflow divides the raw scroll extent by the canvas scale (no false positive)",
      review.page_findings({"page": 1, "canvas": {"w": 1920, "h": 1080}, "scale": 2.0,
                            "blocks": [scaled_block]}) == [])
check("...and the same fixture at scale 1 is a real overflow",
      [f["kind"] for f in review.page_findings({"page": 1, "canvas": {"w": 1920, "h": 1080},
                                                "scale": 1.0, "blocks": [scaled_block]})]
      == ["content_overflow"])

# ── R07 repair: a transient chromium timeout is retried once ─────────────

calls = {"n": 0}

def _fake_once_ok(chrome, page_html, png, canvas, timeout):
    calls["n"] += 1
    if calls["n"] == 1:
        return "", f"chromium timed out after {timeout}s: {chrome}"
    return "<html>ok</html>", ""

orig_once, orig_pause = review._run_chrome_once, review.CHROME_RETRY_PAUSE
review._run_chrome_once, review.CHROME_RETRY_PAUSE = _fake_once_ok, 0
try:
    dump, err = review.run_chrome(Path("/nonexistent-chrome"), Path("/tmp/x.html"),
                                  Path("/tmp/x.png"), (100, 100))
finally:
    review._run_chrome_once, review.CHROME_RETRY_PAUSE = orig_once, orig_pause
check("a transient chromium timeout is retried once",
      calls["n"] == 2 and dump == "<html>ok</html>" and not err, f"calls={calls['n']} err={err!r}")

calls["n"] = 0

def _fake_once_always_timeout(chrome, page_html, png, canvas, timeout):
    calls["n"] += 1
    return "", f"chromium timed out after {timeout}s: {chrome}"

review._run_chrome_once, review.CHROME_RETRY_PAUSE = _fake_once_always_timeout, 0
try:
    dump, err = review.run_chrome(Path("/nonexistent-chrome"), Path("/tmp/x.html"),
                                  Path("/tmp/x.png"), (100, 100))
finally:
    review._run_chrome_once, review.CHROME_RETRY_PAUSE = orig_once, orig_pause
check("two timeouts keep the error and say how many attempts were made",
      calls["n"] == 2 and "2 attempts" in err, f"calls={calls['n']} err={err!r}")

try:
    review.load_issues(json.dumps([{"severity": "major", "slide": 1, "description": "d"}]))
    check("an issue without suggested_fix is rejected", False, "no SystemExit")
except SystemExit as exc:
    check("an issue without suggested_fix is rejected", "suggested_fix" in str(exc))
try:
    review.load_issues(json.dumps([{"severity": "catastrophic", "slide": 1, "description": "d",
                                    "suggested_fix": "f"}]))
    check("an unknown severity is rejected", False, "no SystemExit")
except SystemExit as exc:
    check("an unknown severity is rejected", "severity" in str(exc))
try:
    review.load_issues(json.dumps([{"severity": "major", "slide": 0, "description": "d",
                                    "suggested_fix": "f"}]))
    ok = True
except SystemExit:
    ok = False
check("slide 0 (whole deck) is a legal anchor", ok)
check("issue anchors: 0 is the whole deck and a rendered page is fine",
      review.issue_slide_problem([{"slide": 0}, {"slide": 2}], {1, 2}) is None)
check("issue anchors: a page the render does not have is refused",
      "slide 9" in (review.issue_slide_problem([{"slide": 9}], {1, 2}) or ""))

# ── occupancy / richness: the measured metrics and the two whitespace gates ──
def _blk(i, text, x, y, w, h, cls="", children=0, tag="p"):
    return {"i": i, "depth": 1, "tag": tag, "cls": cls, "text": text, "has_text": bool(text),
            "rect": {"x": x, "y": y, "w": w, "h": h}, "scroll": {"w": w, "h": h},
            "client": {"w": w, "h": h}, "overflow": "visible/visible", "font_size": 24,
            "child_count": children, "clipped": False}

band_page = {"page": 1, "canvas": {"w": 1920, "h": 1080},
             "blocks": [_blk(1, "Header", 100, 80, 600, 50),
                        _blk(2, "Middle", 100, 200, 600, 50),
                        _blk(3, "Footer", 100, 1000, 600, 50)]}
band = review._text_band_metrics(band_page, 1920, 1080)
check("occupancy measures the largest blank band between text bands",
      band["text_blocks"] == 3 and band["bands"] == 3 and band["max_blank_band_px"] == 750, str(band))
check("a dead middle band is a sparse_band finding",
      any(f["kind"] == "sparse_band" for f in review._occupancy_findings(band_page, 1920, 1080)),
      str(review._occupancy_findings(band_page, 1920, 1080)))
card_page = {"page": 2, "canvas": {"w": 1920, "h": 1080},
             "blocks": [_blk(1, "Title", 100, 80, 600, 60),
                        _blk(2, "", 100, 300, 1400, 600, cls="card")]}
check("an empty card is an empty_card finding",
      any(f["kind"] == "empty_card" for f in review._occupancy_findings(card_page, 1920, 1080)),
      str(review._occupancy_findings(card_page, 1920, 1080)))
check("a two-block cover page never fires sparse_band",
      review._occupancy_findings({"page": 3, "blocks": [_blk(1, "Cover", 100, 100, 600, 80),
                                                        _blk(2, "sub", 100, 240, 600, 40)]},
                                 1920, 1080) == [], "")
check("richness counts text + card visual events",
      review.richness_metrics(card_page) == 2, str(review.richness_metrics(card_page)))

# ── render / record / finalize (needs a real Chromium) ───────────────────

chrome = review.find_chrome()
if chrome is None:
    skip("no Chromium/Chrome on this machine - run with FATIAO_SLIDES_CHROME=<path> to cover "
         "the render state machine:\n" + review.chrome_report())
else:
    print(f"# chromium: {chrome}")
    tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-review-test-"))
    deck = tmp / "deck.html"
    deck.write_text(DECK_CLIPPED, encoding="utf-8")
    review_dir = tmp / ".review"

    t0 = time.time()
    res = run("render", str(deck), "--out", str(review_dir), cwd=tmp)
    render_seconds = time.time() - t0
    check("render exits 0", res.returncode == 0, res.stderr[-400:])
    state = json.loads((review_dir / "render.json").read_text(encoding="utf-8"))
    pages = {p["page"]: p for p in state["pages"]}
    check("render measured both pages", sorted(pages) == [1, 2], str(sorted(pages)))
    check("every page has a PNG on disk",
          all((review_dir / p["png"]).is_file() for p in pages.values()))
    check("two pages produce different PNG bytes",
          pages[1]["png_sha1"] != pages[2]["png_sha1"],
          f"{pages[1]['png_sha1'][:8]} vs {pages[2]['png_sha1'][:8]}")
    check("two pages produce different PNG sizes",
          pages[1]["png_bytes"] != pages[2]["png_bytes"],
          f"{pages[1]['png_bytes']} vs {pages[2]['png_bytes']}")
    blob1 = (review_dir / pages[1]["png"]).read_bytes()
    blob2 = (review_dir / pages[2]["png"]).read_bytes()
    check("PNG pixel payload differs well beyond the header",
          sum(1 for a, b in zip(blob1, blob2) if a != b) > 100)
    width, height = struct.unpack(">II", blob1[16:24])
    check("PNG is a real screenshot of the canvas", width > 800 and height > 400, f"{width}x{height}")
    check("page 1 is clean, page 2 reports the clipped box",
          pages[1]["findings"] == [] and [f["kind"] for f in pages[2]["findings"]] == ["clipped"],
          str([f["kind"] for f in pages[2]["findings"]]))
    check("render records the fonts state", pages[1]["fonts_ready"] is True)

    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("finalize blocks an unreviewed deck", res.returncode == 1)
    check("finalize names the clipped page", "page 2" in res.stdout, res.stdout[-400:])
    check("finalize prints a prescription for the clipped page",
          "prescription" in res.stdout and "clipped" in res.stdout, res.stdout[-400:])

    run("record", "--slide", "1", "--verdict", "pass", "--summary", "cover ok",
        "--out", str(review_dir), cwd=tmp)
    res = run("record", "--slide", "2", "--verdict", "pass", "--summary", "looked fine",
              "--out", str(review_dir), cwd=tmp)
    check("recording pass on a measured-bad page is allowed (finalize is the gate)",
          res.returncode == 0, res.stderr[-300:])
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("measurements still block after a pass review", res.returncode == 1)
    check("the blocker is the clipped box, not the review", "clipped" in res.stdout)

    res = run("record", "--slide", "2", "--verdict", "pass", "--summary", "everything is fine",
              "--issues", json.dumps([{"severity": "major", "slide": 2, "description": "text clipped",
                                       "suggested_fix": "shorten"}]),
              "--out", str(review_dir), cwd=tmp)
    check("verdict=pass with a major issue is an error", res.returncode == 1, res.stdout)
    check("...and says why", "pass cannot coexist" in res.stderr, res.stderr[-200:])

    fixed = DECK_CLIPPED.replace('style="height:60px;overflow:hidden"', 'style="min-height:60px"')
    deck.write_text(fixed, encoding="utf-8")
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("editing the deck without re-rendering blocks", res.returncode == 1 and "stale" in res.stdout,
          res.stdout[-300:])

    res = run("render", str(deck), "--out", str(review_dir), cwd=tmp)
    check("re-render of the fixed deck exits 0", res.returncode == 0, res.stderr[-300:])
    state2 = json.loads((review_dir / "render.json").read_text(encoding="utf-8"))
    pages2 = {p["page"]: p for p in state2["pages"]}
    check("the fixed page has no findings", pages2[2]["findings"] == [], str(pages2[2]["findings"]))
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("page 1 keeps its pass, page 2 needs a new review",
          res.returncode == 1 and "page 1: pass" in res.stdout and "page 2: unreviewed" in res.stdout,
          res.stdout[-500:])
    run("record", "--slide", "2", "--verdict", "pass", "--summary", "no clipping any more",
        "--out", str(review_dir), cwd=tmp)
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("a clean deck with fresh reviews finalizes 0", res.returncode == 0, res.stdout[-400:])

    run("record", "--slide", "1", "--verdict", "fail", "--summary", "bad crop",
        "--issues", json.dumps([{"severity": "major", "slide": 1, "description": "headline is cut",
                                 "suggested_fix": "raise the box or lower the font-size"}]),
        "--out", str(review_dir), cwd=tmp)
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("a fail verdict blocks finalize", res.returncode == 1 and "page 1: fail" in res.stdout,
          res.stdout[-400:])
    check("the failing review's issue and its fix are printed",
          "headline is cut" in res.stdout and "raise the box or lower the font-size" in res.stdout)
    run("record", "--slide", "1", "--verdict", "pass", "--summary", "fixed and re-checked",
        "--out", str(review_dir), cwd=tmp)
    check("the later pass review supersedes the fail",
          run("finalize", "--out", str(review_dir), cwd=tmp).returncode == 0)

    victim = review_dir / pages2[1]["png"]
    saved = victim.read_bytes()
    victim.unlink()
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("a missing page screenshot blocks finalize",
          res.returncode == 1 and "evidence missing" in res.stdout, res.stdout[-300:])
    victim.write_bytes(saved)
    check("restoring the evidence unblocks (nothing else changed)",
          run("finalize", "--out", str(review_dir), cwd=tmp).returncode == 0)

    empty = tmp / "empty"
    res = run("record", "--slide", "1", "--verdict", "pass", "--summary", "x",
              "--out", str(empty), cwd=tmp)
    check("record without a render is refused with a hint",
          res.returncode == 1 and "no render state" in res.stderr, res.stderr[-200:])

    nod = tmp / "nodeck.html"
    nod.write_text(DECK_OK.replace('<div class="deck">', '<div class="nocanvas">'), encoding="utf-8")
    res = run("render", str(nod), "--out", str(tmp / "nod"), cwd=tmp)
    check("a deck without .deck fails the render instead of measuring garbage (H5)",
          res.returncode == 1 and ".deck" in res.stderr, res.stderr[-300:])

    res = run("finalize", "--after-export", "--out", str(review_dir), cwd=tmp)
    check("--after-export blocks until the export is reviewed",
          res.returncode == 1 and "export: unreviewed" in res.stdout, res.stdout[-400:])
    res = run("record", "--kind", "export", "--slide", "0", "--verdict", "pass",
              "--summary", "exported pptx checked", "--out", str(review_dir), cwd=tmp)
    check("an export review records", res.returncode == 0, res.stderr[-300:])
    res = run("finalize", "--after-export", "--out", str(review_dir), cwd=tmp)
    check("--after-export finalizes once both sides pass", res.returncode == 0, res.stdout[-400:])

    css_edit = fixed.replace("--bg: #101418", "--bg: #000000")
    deck.write_text(css_edit, encoding="utf-8")
    run("render", str(deck), "--out", str(review_dir), cwd=tmp)
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("a shared CSS edit invalidates every page review",
          res.returncode == 1 and "different shared CSS" in res.stdout, res.stdout[-600:])
    for n in (1, 2):
        run("record", "--slide", str(n), "--verdict", "pass", "--summary", "re-checked after css edit",
            "--out", str(review_dir), cwd=tmp)
    res = run("finalize", "--out", str(review_dir), cwd=tmp)
    check("re-recorded reviews finalize 0 again", res.returncode == 0, res.stdout[-400:])

    # R07 repair: decks that hide inactive pages with display:none must not measure blank.
    dispdeck = tmp / "deck_display.html"
    dispdeck.write_text(DECK_DISPLAY, encoding="utf-8")
    disp_review = tmp / ".review-display"
    res = run("render", str(dispdeck), "--out", str(disp_review), cwd=tmp)
    check("a display:none deck renders", res.returncode == 0, res.stderr[-400:])
    disp_state = json.loads((disp_review / "render.json").read_text(encoding="utf-8"))
    disp_pages = {p["page"]: p for p in disp_state["pages"]}
    check("display-hidden pages get a real slide rect",
          disp_pages[2]["slide"]["w"] > 0 and disp_pages[2]["slide"]["h"] > 0,
          str(disp_pages[2]["slide"]))
    check("display-hidden pages measure their blocks", len(disp_pages[2]["blocks"]) > 0,
          str(len(disp_pages[2]["blocks"])))
    check("three display-toggle pages produce three different PNGs",
          len({disp_pages[n]["png_sha1"] for n in (1, 2, 3)}) == 3,
          str([disp_pages[n]["png_sha1"][:8] for n in (1, 2, 3)]))
    check("the clipped page is detected even when pages are display-hidden",
          [f["kind"] for f in disp_pages[2]["findings"]] == ["clipped"],
          str(disp_pages[2]["findings"]))
    for n in (1, 2, 3):
        run("record", "--slide", str(n), "--verdict", "pass", "--summary", "display deck png checked",
            "--out", str(disp_review), cwd=tmp)
    res = run("finalize", "--out", str(disp_review), cwd=tmp)
    check("finalize still blocks the display-hidden overflow page",
          res.returncode == 1 and "page 2" in res.stdout and "clipped" in res.stdout,
          res.stdout[-600:])
    res = run("record", "--slide", "1", "--verdict", "fail", "--summary", "ghost anchor",
              "--issues", json.dumps([{"severity": "major", "slide": 5, "description": "ghost",
                                       "suggested_fix": "n/a"}]),
              "--out", str(disp_review), cwd=tmp)
    check("record refuses an issue slide the 3-page render does not have (verifier counterexample)",
          res.returncode == 1 and "slide 5" in res.stderr, res.stderr[-300:])

    # R07 repair: a skipped 0x0 wrapper between visible siblings must not swallow an overlap.
    wrapdeck = tmp / "deck_wrapper.html"
    wrapdeck.write_text(DECK_WRAPPER, encoding="utf-8")
    wrap_review = tmp / ".review-wrapper"
    res = run("render", str(wrapdeck), "--out", str(wrap_review), cwd=tmp)
    check("a deck with a skipped 0x0 wrapper renders", res.returncode == 0, res.stderr[-400:])
    wrap_page = json.loads((wrap_review / "render.json").read_text(encoding="utf-8"))["pages"][0]
    check("the real probe reports the overlap despite the skipped wrapper",
          [f["kind"] for f in wrap_page["findings"]] == ["overlap"],
          str([f["kind"] for f in wrap_page["findings"]]))

    # R07 repair: a live page the renderer cannot address must fail-closed at render, and
    # a stale render.json of such a deck must not ride an OK out of finalize either.
    nopage = tmp / "deck_nopage.html"
    nopage.write_text(DECK_DISPLAY.replace('<section data-page="3" class="slide">',
                                           '<section class="slide">'), encoding="utf-8")
    res = run("render", str(nopage), "--out", str(tmp / ".review-nopage"), cwd=tmp)
    check("render refuses a section without data-page",
          res.returncode == 1 and "section #3" in res.stderr, res.stderr[-400:])
    check("...and writes no render state", not (tmp / ".review-nopage" / "render.json").exists())
    bad_review = tmp / ".review-nopage-synthetic"
    bad_review.mkdir(parents=True, exist_ok=True)
    (bad_review / "render.json").write_text(json.dumps({
        "deck": str(nopage), "deck_sha": review.sha1_file(nopage),
        "shared_hash": review.shared_hash(nopage.read_text(encoding="utf-8")),
        "canvas": {"w": 1920, "h": 1080}, "pages": []}), encoding="utf-8")
    res = run("finalize", "--out", str(bad_review), cwd=tmp)
    check("finalize also refuses a stale render of such a deck",
          res.returncode == 1 and "data-page" in res.stdout, res.stdout[-400:])

    dupdeck = tmp / "deck_dup.html"
    dupdeck.write_text(DECK_DISPLAY.replace('<section data-page="3" class="slide">',
                                            '<section data-page="2" class="slide">'),
                       encoding="utf-8")
    res = run("render", str(dupdeck), "--out", str(tmp / ".review-dup"), cwd=tmp)
    check("render refuses a duplicated data-page",
          res.returncode == 1 and "twice" in res.stderr, res.stderr[-400:])

    # R07 repair (round 2): legal-but-unusual quoting must render every page, not just the
    # first one a `[^>]*` regex happens to parse.
    odd_deck = tmp / "deck_odd_quoting.html"
    odd_deck.write_text(DECK_ODD_QUOTING, encoding="utf-8")
    odd_review = tmp / ".review-odd"
    res = run("render", str(odd_deck), "--out", str(odd_review), cwd=tmp)
    check("render accepts class=slide / unquoted data-page / '>' in a quoted attribute",
          res.returncode == 0, res.stderr[-400:])
    odd_state = json.loads((odd_review / "render.json").read_text(encoding="utf-8"))
    odd_pages = {p["page"]: p for p in odd_state["pages"]}
    check("both oddly-quoted pages are measured (not just the first)",
          sorted(odd_pages) == [1, 2] and all(odd_pages[n]["blocks"] for n in (1, 2)),
          str(sorted(odd_pages)))
    check("the two oddly-quoted pages produce different PNGs",
          odd_pages[1]["png_sha1"] != odd_pages[2]["png_sha1"])
    for n in (1, 2):
        run("record", "--slide", str(n), "--verdict", "pass", "--summary", "odds checked",
            "--out", str(odd_review), cwd=tmp)
    check("the oddly-quoted deck finalizes 0",
          run("finalize", "--out", str(odd_review), cwd=tmp).returncode == 0)

    # A commented-out section is prose, not a page to render (fail-closed direction, but
    # rejecting a legal deck is still a verifier finding).
    comment_deck = tmp / "deck_comment.html"
    comment_deck.write_text(DECK_COMMENTED, encoding="utf-8")
    comment_review = tmp / ".review-comment"
    res = run("render", str(comment_deck), "--out", str(comment_review), cwd=tmp)
    check("a commented-out <section data-page=\"9\"> is not a page to render",
          res.returncode == 0, res.stderr[-400:])
    comment_state = json.loads((comment_review / "render.json").read_text(encoding="utf-8"))
    check("...only page 1 is rendered", [p["page"] for p in comment_state["pages"]] == [1])

    # R07 repair: recorded sibling leaves with a shared text prefix must still overlap.
    prefix_deck = tmp / "deck_prefix_overlap.html"
    prefix_deck.write_text(DECK_PREFIX_OVERLAP, encoding="utf-8")
    prefix_review = tmp / ".review-prefix"
    res = run("render", str(prefix_deck), "--out", str(prefix_review), cwd=tmp)
    check("a prefix-copy overlap deck renders", res.returncode == 0, res.stderr[-400:])
    prefix_page = json.loads((prefix_review / "render.json").read_text(encoding="utf-8"))["pages"][0]
    check("the real probe records parent=-1 and still reports the overlap",
          [f["kind"] for f in prefix_page["findings"]] == ["overlap"],
          str([f["kind"] for f in prefix_page["findings"]]))
    check("...with both text blocks recorded as unparented siblings",
          all(b.get("parent") == -1 for b in prefix_page["blocks"] if b.get("has_text")),
          str([(b["i"], b.get("parent")) for b in prefix_page["blocks"]]))

    # R07 repair: a box inside the canvas whose glyphs paint past the edge.
    spill_deck = tmp / "deck_spill.html"
    spill_deck.write_text(DECK_SPILL, encoding="utf-8")
    spill_review = tmp / ".review-spill"
    res = run("render", str(spill_deck), "--out", str(spill_review), cwd=tmp)
    check("a nowrap spill deck renders", res.returncode == 0, res.stderr[-400:])
    spill_page = json.loads((spill_review / "render.json").read_text(encoding="utf-8"))["pages"][0]
    spill_kinds = [f["kind"] for f in spill_page["findings"]]
    check("glyphs past the canvas edge are reported even though the box is inside",
          "content_overflow" in spill_kinds, str(spill_kinds))
    check("...and the box itself produced no out_of_canvas finding",
          "out_of_canvas" not in spill_kinds, str(spill_kinds))

    # Occupancy gate (L3): an empty card and a dead middle band are measured findings, and the
    # richness/occupancy numbers land in render.json + `render --json`.
    occ_deck = tmp / "deck_occupancy.html"
    occ_deck.write_text(
        '<!doctype html><html><head><style>'
        'html,body{margin:0;padding:0}'
        '.deck{position:relative;width:1920px;height:1080px;overflow:hidden;background:#101418}'
        '.slide{position:absolute;inset:0;overflow:hidden;padding:80px;box-sizing:border-box;color:#f5f7fa}'
        'h1{font-size:92px;line-height:1.15;margin:0}'
        '.card{background:#1b2130;border:1px solid #333;width:1400px;height:600px}'
        '</style></head><body><div class="deck">'
        '<section data-page="1" class="slide is-active"><h1>Empty card</h1>'
        '<div class="card"></div></section>'
        '</div></body></html>', encoding="utf-8")
    occ_review = tmp / ".review-occupancy"
    res = run("render", str(occ_deck), "--out", str(occ_review), cwd=tmp)
    check("a deck with an empty card renders", res.returncode == 0, res.stderr[-300:])
    occ_page = json.loads((occ_review / "render.json").read_text(encoding="utf-8"))["pages"][0]
    check("the empty card is a measured finding",
          "empty_card" in [f["kind"] for f in occ_page["findings"]], str(occ_page["findings"]))
    check("render.json carries richness + occupancy numbers",
          occ_page.get("occupancy", {}).get("richness", 0) >= 1
          and "max_blank_band_ratio" in occ_page.get("occupancy", {}),
          str(occ_page.get("occupancy")))
    res = run("render", str(occ_deck), "--out", str(occ_review), "--json", cwd=tmp)
    check("render --json prints the document with occupancy + findings",
          res.returncode == 0 and '"occupancy"' in res.stdout and '"findings"' in res.stdout,
          res.stdout[-200:])
    res = run("finalize", "--out", str(occ_review), cwd=tmp)
    check("finalize blocks on the measured empty card",
          res.returncode == 1 and "empty_card" in res.stdout, res.stdout[-300:])

    # R07 repair (round 2 + round 4): a non-slide <section data-page="2"> earlier in the
    # document used to shadow the real slide 2 (the probe selected any section[data-page])
    # and was measured/screenshotted as page 2 with no findings while the real slide, with
    # a deliberately clipped box, was never covered - the stray is now refused outright.
    stray_deck = tmp / "deck_stray_section.html"
    stray_deck.write_text(
        '<!doctype html><html><head><style>.deck{position:relative;width:1920px;height:1080px;'
        'overflow:hidden}.slide{position:absolute;inset:0;overflow:hidden;padding:80px;'
        'box-sizing:border-box}h1{font-size:92px;line-height:1.15;margin:0}</style></head>'
        '<body><div class="deck"><section data-page="2" style="display:none">'
        'Stray section with data-page 2 (no class slide)</section>'
        '<section data-page="1" class="slide is-active"><h1>Page one title</h1></section>'
        '<section data-page="2" class="slide"><h1>Page two title</h1>'
        '<div style="height:60px;overflow:hidden"><p style="font-size:24px;line-height:1.5">'
        'one<br>two<br>three<br>four<br>five<br>six</p></div></section>'
        '</div></body></html>', encoding="utf-8")
    stray_review = tmp / ".review-stray-section"
    res = run("render", str(stray_deck), "--out", str(stray_review), cwd=tmp)
    check("render refuses a stray non-slide <section data-page> and names it",
          res.returncode == 1 and "section #1" in res.stderr and 'data-page="2"' in res.stderr,
          res.stderr[-400:])
    check("...and writes no render state for the stray deck",
          not (stray_review / "render.json").exists())
    stray_stale = tmp / ".review-stray-stale"
    stray_stale.mkdir(parents=True, exist_ok=True)
    (stray_stale / "render.json").write_text(json.dumps({
        "deck": str(stray_deck), "deck_sha": review.sha1_file(stray_deck),
        "shared_hash": review.shared_hash(stray_deck.read_text(encoding="utf-8")),
        "canvas": {"w": 1920, "h": 1080}, "pages": []}), encoding="utf-8")
    res = run("finalize", "--out", str(stray_stale), cwd=tmp)
    check("finalize also refuses a stale render of the stray deck",
          res.returncode == 1 and "section #1" in res.stdout and "not a live slide" in res.stdout,
          res.stdout[-400:])

    # R07 repair (round 2): a re-render that fails on a later page must leave the previous
    # render's evidence byte-identical, not overwrite pages/*.png as the loop runs.
    atomic_deck = tmp / "deck_atomic.html"
    atomic_deck.write_text(DECK_OK, encoding="utf-8")
    atomic_review = tmp / ".review-atomic"
    res = run("render", str(atomic_deck), "--out", str(atomic_review), cwd=tmp)
    check("the first render of the atomic deck exits 0", res.returncode == 0, res.stderr[-300:])
    before_pngs = {p.name: p.read_bytes()
                   for p in sorted((atomic_review / "pages").glob("*.png"))}
    before_state = (atomic_review / "render.json").read_bytes()
    broken = DECK_OK.replace("Page one title", "Page one renamed").replace(
        '<section data-page="2" class="slide"><h1>Page two title</h1>'
        "<p>Second page body.</p></section>",
        '<template><section data-page="2" class="slide"><h1>Two</h1></section></template>')
    assert broken != DECK_OK
    atomic_deck.write_text(broken, encoding="utf-8")
    res = run("render", str(atomic_deck), "--out", str(atomic_review), cwd=tmp)
    check("a re-render that fails on page 2 exits 1", res.returncode == 1, res.stderr[-300:])
    after_pngs = {p.name: p.read_bytes()
                  for p in sorted((atomic_review / "pages").glob("*.png"))}
    check("...and the previous page screenshots are byte-identical",
          after_pngs == before_pngs, f"{sorted(after_pngs)} vs {sorted(before_pngs)}")
    check("...and render.json is byte-identical",
          (atomic_review / "render.json").read_bytes() == before_state)
    check("...and the staging directory is cleaned up", not (atomic_review / "tmp").exists())
    atomic_deck.write_text(DECK_OK.replace("Page one title", "Page one renamed"), encoding="utf-8")
    res = run("render", str(atomic_deck), "--out", str(atomic_review), cwd=tmp)
    check("a later clean render commits the new evidence",
          res.returncode == 0
          and json.loads((atomic_review / "render.json").read_text(encoding="utf-8"))["deck_sha"]
          == review.sha1_file(atomic_deck), res.stderr[-300:])

    # C-NEW2/C-NEW3 (round 4): a static scan promise is only worth the CSS Chrome really
    # applies. Prove with the real headless renderer that (a) the comment-hidden and the
    # CSS-escaped @import load a local sheet (so the scan must refuse them), (b) the
    # `url(/*c*/...)` spelling Chrome ignores is still refused (conservative fail-closed),
    # and (c) `filter="url(pic.svg#f)"` on an SVG rect resolves to a real file URL.
    probe_dir = tmp / "chrome-asset-probe"
    probe_dir.mkdir(parents=True, exist_ok=True)
    (probe_dir / "t.css").write_text("body { color: rgb(1, 2, 3); }", encoding="utf-8")
    (probe_dir / "pic.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg">'
        '<filter id="f"><feGaussianBlur stdDeviation="2"/></filter></svg>', encoding="utf-8")

    def _chrome_title(name: str, html_text: str) -> str:
        page = probe_dir / f"{name}.html"
        page.write_text(html_text, encoding="utf-8")
        dump, chrome_err = review._run_chrome_once(chrome, page, probe_dir / f"{name}.png",
                                                  (400, 300), 30)
        match = re.search(r"<title>([^<]*)</title>", dump)
        return match.group(1) if match else f"(no title: {chrome_err!r})"

    def _import_title(name: str, css: str) -> str:
        return _chrome_title(
            name, "<!doctype html><html><head><style>" + css + "</style></head><body><script>"
                  "setTimeout(function(){document.title=getComputedStyle(document.body).color;}"
                  ",300);</script></body></html>")

    comment_title = _import_title("import-comment", '@import/*c*/"t.css";')
    check("real Chrome applies @import/*c*/\"t.css\" (comment before the string)",
          comment_title == "rgb(1, 2, 3)", comment_title)
    check("...and the scan refuses that form",
          review.local_asset_problem(
              '<div class="deck"><section data-page="1" class="slide">'
              '<style>@import/*c*/"t.css";</style></section></div>') is not None)
    escaped_title = _import_title("import-escaped", '@\\69 mport "t.css";')
    check("real Chrome applies the CSS-escaped @\\69 mport \"t.css\"",
          escaped_title == "rgb(1, 2, 3)", escaped_title)
    check("...and the scan refuses that form",
          review.local_asset_problem(
              '<div class="deck"><section data-page="1" class="slide">'
              '<style>@\\69 mport "t.css";</style></section></div>') is not None)
    url_comment_title = _import_title("import-url-comment", '@import url(/*c*/"t.css");')
    check("real Chrome ignores @import url(/*c*/\"t.css\") (bad-url token)",
          url_comment_title != "rgb(1, 2, 3)", url_comment_title)
    check("...and the scan still refuses it (conservative fail-closed)",
          review.local_asset_problem(
              '<div class="deck"><section data-page="1" class="slide">'
              '<style>@import url(/*c*/"t.css");</style></section></div>') is not None)
    check("all three review @import spellings are refused by the scan",
          all(review.local_asset_problem(
                  '<div class="deck"><section data-page="1" class="slide">'
                  f"<style>{css}</style></section></div>") is not None
              for css in ('@import/*c*/"t.css";', '@import url(/*c*/"t.css");',
                         '@\\69 mport "t.css";')))
    svg_title = _chrome_title(
        "svg-filter-ref",
        '<!doctype html><html><body><svg width="200" height="200">'
        '<rect width="100" height="100" filter="url(pic.svg#f)"/></svg>'
        '<script>document.title = getComputedStyle(document.querySelector("rect")).filter;'
        "</script></body></html>")
    check("real Chrome resolves filter=\"url(pic.svg#f)\" to a real file URL",
          "pic.svg#f" in svg_title and "file:" in svg_title, svg_title)
    check("...and the scan refuses that presentation-attribute reference",
          review.local_asset_problem(
              '<div class="deck"><section data-page="1" class="slide">'
              '<svg><rect filter="url(pic.svg#f)"/></svg></section></div>') is not None)

    # C-NEW2/C-NEW3 (round 5): prove with the real renderer that Chrome fetches the file
    # behind a var()-routed image-set candidate and resolves a relative <img src> inside
    # `<iframe srcdoc>` against the deck - so "the scan cannot see it" must mean refuse.
    (probe_dir / "vbg.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    (probe_dir / "srcd.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    var_title = _chrome_title(
        "imageset-var",
        "<!doctype html><html><head><style>:root{--u:\"vbg.png\"}"
        ".s{background-image:image-set(var(--u) 1x)}</style></head><body><div class=\"s\"></div>"
        "<script>document.title ="
        "getComputedStyle(document.querySelector('.s')).backgroundImage;</script></body></html>")
    check("real Chrome resolves image-set(var(--u) 1x) to a local file URL",
          "vbg.png" in var_title and "file:" in var_title, var_title)
    # ...and why `url(var(--x))` is deliberately NOT refused: Chrome cannot substitute
    # into a url-token, so the whole declaration computes to `none` (no fetch).
    urlvar_title = _chrome_title(
        "url-var",
        "<!doctype html><html><head><style>:root{--u:\"vbg.png\"}"
        ".s{background-image:url(var(--u))}</style></head><body><div class=\"s\"></div>"
        "<script>document.title ="
        "getComputedStyle(document.querySelector('.s')).backgroundImage;</script></body></html>")
    check("real Chrome computes url(var(--u)) to none (inert, not a reference)",
          urlvar_title == "none", urlvar_title)
    srcdoc_title = _chrome_title(
        "srcdoc-ref",
        '<!doctype html><html><body><iframe id="f" srcdoc="<img id=\'j\' src=\'srcd.png\'>">'
        "</iframe><script>setTimeout(function(){var d=document.getElementById('f').contentDocument;"
        "var i=d&&d.getElementById('j');"
        "document.title=i?(i.currentSrc||i.src):'no-img';},200);</script></body></html>")
    check("real Chrome resolves the <img> inside srcdoc against the deck",
          "srcd.png" in srcdoc_title and "file:" in srcdoc_title, srcdoc_title)

    # ...and the refusal is actually wired into `render` (a scan alone is not a gate).
    # Local-asset refusal happens before Chromium discovery, so this never launches one.
    import_probe_deck = tmp / "deck_import_forms.html"
    for idx, css in enumerate(('@import/*c*/"t.css";', '@import url(/*c*/"t.css");',
                               '@\\69 mport "t.css";'), 1):
        import_probe_deck.write_text(
            "<!doctype html><html><head><style>" + css + "</style></head><body>"
            '<div class="deck"><section class="slide" data-page="1">x</section></div>'
            "</body></html>", encoding="utf-8")
        res = run("render", str(import_probe_deck),
                  "--out", str(tmp / f".review-import-{idx}"), cwd=tmp)
        check(f"render refuses the unchanged deck with @import form {idx}",
              res.returncode == 1 and "not inlined" in res.stderr, res.stderr[-300:])
    svg_probe_deck = tmp / "deck_svg_url_ref.html"
    svg_probe_deck.write_text(
        '<!doctype html><html><body><div class="deck">'
        '<section class="slide" data-page="1">'
        '<svg><rect filter="url(pic.svg#f)"/></svg></section></div></body></html>',
        encoding="utf-8")
    res = run("render", str(svg_probe_deck), "--out", str(tmp / ".review-svg-ref"), cwd=tmp)
    check('render refuses a deck with filter="url(pic.svg#f)" unchanged',
          res.returncode == 1 and "url('pic.svg#f')" in res.stderr, res.stderr[-300:])

    check("the 2-page render loop stays in seconds (no install, no 600MB deps)",
          render_seconds < 30, f"{render_seconds:.1f}s")
    print(f"# render took {render_seconds:.1f}s for 2 pages")
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{len(skips)} skipped, {failures} failure(s)")
raise SystemExit(1 if failures else 0)
