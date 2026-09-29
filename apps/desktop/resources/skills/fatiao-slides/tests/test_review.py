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
  * the whole 2-page loop runs in a few seconds, with no install of any kind.
"""

from __future__ import annotations

import base64
import importlib.util
import json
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
                          text=True, cwd=str(cwd))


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
      review.deck_pages('<section data-page="{}"></section><section data-page="3"></section>') == [3])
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

    check("the 2-page render loop stays in seconds (no install, no 600MB deps)",
          render_seconds < 30, f"{render_seconds:.1f}s")
    print(f"# render took {render_seconds:.1f}s for 2 pages")
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{len(skips)} skipped, {failures} failure(s)")
raise SystemExit(1 if failures else 0)
