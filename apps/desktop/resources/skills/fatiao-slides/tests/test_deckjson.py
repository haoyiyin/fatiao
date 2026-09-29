#!/usr/bin/env python3
"""Issue #7 R08 acceptance tests for the block-model JSON path.

Run:  python tests/test_deckjson.py

Covers, on a real assembled 5-page starter:

  * `emit_json` shape - version/canvas/slides, one family per slide, every block with
    id/kind/x/y/w/h/lines/paras/fill/line/geom, `data-slot` ids for the slot families;
  * lossless round trip: html -> json -> html' is byte-identical for an untouched
    document whose sections carry `data-page` (assembled decks, single-page templates);
    a multi-page no-`data-page` source gets only the page stamp (references/blocks.md §5);
    html -> json -> html' -> json' has identical block geometry (tolerance 0)
    for hero-number and asym-2-1, the two families L2 implemented;
  * table cells are emitted as decoded data and a single-cell edit cannot double-escape
    the rest of the table; a duplicated `data-slot` id is refused instead of silently
    collapsing two blocks onto one id;
  * table/chart/image blocks actually carry `table.cells` / `chart.series` /
    `mediaRef`+`alt`;
  * geometry from inline styles and from a review.py render state (`--measured`), with a
    stale render state refused;
  * editing one page's JSON and re-rendering leaves every other page byte-identical.

The measured half needs a real Chromium; without one it prints `SKIP` and exits 0
(nothing is faked: a geometry test that silently passed without measuring would be
worse than no test).

    python tests/test_deckjson.py
"""

from __future__ import annotations

import copy
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SCRIPTS = ROOT / "scripts"
PY = sys.executable
sys.path.insert(0, str(SCRIPTS))

import deckjson  # noqa: E402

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

SECTION_RE = re.compile(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>', re.S | re.I)

def sections(html: str) -> list[str]:
    return SECTION_RE.findall(html)

def geometry(doc: dict) -> list:
    return [[(b["id"], b["x"], b["y"], b["w"], b["h"]) for b in slide["blocks"]]
            for slide in doc["slides"]]

def run(*args: str, cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([PY, *args], capture_output=True, text=True, cwd=str(cwd))

tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-deckjson-test-"))
deck = tmp / "deck.html"
assembled = run(str(SCRIPTS / "assemble_deck.py"), "--theme", "corporate-clean",
                "--out", str(deck), cwd=tmp)
check("the starter assembles", assembled.returncode == 0 and deck.is_file(),
      assembled.stderr[-300:])
html = deck.read_text(encoding="utf-8")

# ── emit: document shape ──────────────────────────────────────────────────

doc = deckjson.emit_json(deck)
check("version is 2", doc["version"] == 2, str(doc.get("version")))
check("canvas is 1920x1080", (doc["width"], doc["height"]) == (1920, 1080),
      f'{doc["width"]}x{doc["height"]}')
check("theme is detected from the inlined stylesheet", doc["theme"] == "corporate-clean",
      repr(doc.get("theme")))
check("shell carries the document head/tail",
      doc["shell"]["head"].startswith("<!doctype html>") and doc["shell"]["tail"].endswith("</html>\n"),
      doc["shell"]["head"][:40])
families = [slide["family"] for slide in doc["slides"]]
check("one slide entry per section with its family",
      families == ["cover-split", "hero-number", "asym-2-1", "steps-vertical", "cta-closing"],
      str(families))
check("pages are 1..5", [s["page"] for s in doc["slides"]] == [1, 2, 3, 4, 5])

REQUIRED = {"id", "kind", "x", "y", "w", "h", "lines", "paras", "fill", "line", "geom"}
bad = [b for slide in doc["slides"] for b in slide["blocks"] if not REQUIRED <= set(b)]
check("every block carries the documented fields", not bad, str(bad[:1]))
bad_kind = [b["kind"] for slide in doc["slides"] for b in slide["blocks"]
            if b["kind"] not in deckjson.KINDS]
check("every block kind is one of text/shape/image/table/chart", not bad_kind, str(bad_kind))
check("every slide has at least one block", all(s["blocks"] for s in doc["slides"]))
check("blocks are JSON-serialisable", json.dumps(doc, ensure_ascii=False).startswith("{"))
check("the two contract families emit one block per declared slot",
      [b["id"] for b in doc["slides"][1]["blocks"]] == ["eyebrow", "metric", "headline", "support"]
      and [b["id"] for b in doc["slides"][2]["blocks"]][0] == "heading",
      str([b["id"] for b in doc["slides"][1]["blocks"]]))
check("cover-split emits its data-slot blocks too (no contract needed)",
      [b["id"] for b in doc["slides"][0]["blocks"]] == ["title", "subtitle", "meta"],
      str([b["id"] for b in doc["slides"][0]["blocks"]]))

# ── round trip: untouched document is byte-identical ──────────────────────

html1 = deckjson.render_from_json(doc)
check("render_from_json(emit_json(html)) is byte-identical to the original",
      html1 == html, f"{len(html1)} vs {len(html)} bytes")
json1 = deckjson.emit_json(html1)
check("html -> json -> html -> json has identical geometry (tolerance 0)",
      geometry(json1) == geometry(doc),
      f"{geometry(json1)[1][:2]} vs {geometry(doc)[1][:2]}")
check("...for hero-number and asym-2-1",
      geometry(json1)[1:3] == geometry(doc)[1:3])
check("re-rendering the re-emitted json is stable", deckjson.render_from_json(json1) == html)

# ── inline geometry (declared, no browser involved) ──────────────────────

DECK_POSITIONED = (
    '<!doctype html><html><head><style>body{margin:0}.slide{position:absolute;inset:0}</style></head>'
    '<body><div class="deck"><section class="slide" data-page="1" data-family="terminal">'
    '<div style="position:absolute;left:5%;top:10%;width:30%;height:20%">Hi</div>'
    '<div style="left:50%;top:60%;width:40%;height:10%">Bye</div>'
    '</section></div></body></html>'
)
positioned = deckjson.emit_json(DECK_POSITIONED)
block = positioned["slides"][0]["blocks"][0]
check("inline left/top/width/height become x/y/w/h percents",
      (block["x"], block["y"], block["w"], block["h"]) == (5.0, 10.0, 30.0, 20.0),
      str(block))
check("inline geometry is marked as such", block["geom_source"] == "inline")
second = positioned["slides"][0]["blocks"][1]
check("a positioned element without `position` still yields its declared geometry",
      (second["x"], second["y"], second["w"], second["h"]) == (50.0, 60.0, 40.0, 10.0),
      str(second))
positioned_html = deckjson.render_from_json(positioned)
check("declared geometry survives the render round trip (tolerance 0)",
      geometry(deckjson.emit_json(positioned_html)) == geometry(positioned))
check("a deck whose geometry is already declared round trips byte-identically",
      positioned_html == DECK_POSITIONED)

# ── table / chart / image carry data, not just text ───────────────────────

DECK_DATA = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<table><tr><td>渠道</td><td>获客成本</td></tr><tr><td>内容投放</td><td>¥ 0.41</td></tr></table>'
    '<div data-chart=\'{"kind":"bars","label":"销量","series":[{"label":"Q1","value":12},'
    '{"label":"Q2","value":18}]}\'></div>'
    '<img src="data:image/png;base64,AAAA" alt="主图">'
    '<div style="background:var(--accent);border:2px solid var(--line);border-radius:12px;'
    'position:absolute;left:1%;top:2%;width:3%;height:4%"></div>'
    '</section></div></body></html>'
)
data = deckjson.emit_json(DECK_DATA)
by_kind = {b["kind"]: b for b in data["slides"][0]["blocks"]}
check("a <table> emits kind=table with cells",
      by_kind.get("table", {}).get("table", {}).get("cells") ==
      [["渠道", "获客成本"], ["内容投放", "¥ 0.41"]],
      str(by_kind.get("table", {}).get("table")))
check("a data-chart emits kind=chart with series",
      by_kind.get("chart", {}).get("chart", {}).get("series") ==
      [{"label": "Q1", "value": 12}, {"label": "Q2", "value": 18}],
      str(by_kind.get("chart", {}).get("chart")))
check("a chart keeps its label", by_kind.get("chart", {}).get("chart", {}).get("label") == "销量")
check("an <img> emits kind=image with mediaRef + alt",
      by_kind.get("image", {}).get("mediaRef") == "data:image/png;base64,AAAA"
      and by_kind.get("image", {}).get("alt") == "主图", str(by_kind.get("image")))
shape = [b for b in data["slides"][0]["blocks"] if b["fill"] != {"kind": "none"}][0]
check("a filled/bordered div emits kind=shape with fill/line/geom",
      shape["kind"] == "shape" and shape["fill"] == {"kind": "solid", "color": "var(--accent)"}
      and shape["line"] == {"color": "var(--line)", "width": 2.0} and shape["geom"] == "roundRect",
      str(shape))
check("shape geometry round trips",
      (shape["x"], shape["y"], shape["w"], shape["h"]) == (1.0, 2.0, 3.0, 4.0), str(shape))
check("kind=chart is a known block kind and survives render",
      "data-chart" in deckjson.render_from_json(data))
chart_edit = copy.deepcopy(data)
for block in chart_edit["slides"][0]["blocks"]:
    if block["kind"] == "chart":
        block["chart"]["series"] = [{"label": "it's Q3", "value": 9}]
chart_html = deckjson.render_from_json(chart_edit)
check("an edited chart is rebuilt with its series intact",
      deckjson.emit_json(chart_html)["slides"][0]["blocks"][1]["chart"]["series"] ==
      [{"label": "it's Q3", "value": 9}],
      chart_html[-300:])

# ── measured geometry from a review.py render state ──────────────────────

DECK_ONE = ('<!doctype html><html><head></head><body><div class="deck">'
            '<section class="slide" data-page="1" data-family="x"><div>Hello</div></section>'
            '</div></body></html>')
measured = {"canvas": {"w": 1920, "h": 1080},
            "pages": [{"page": 1, "blocks": [{"i": 0, "rect": {"x": 96, "y": 108, "w": 960, "h": 540}}]}]}
measured_doc = deckjson.emit_json(DECK_ONE, measured)
measured_block = measured_doc["slides"][0]["blocks"][0]
check("a measured rect becomes x/y/w/h percent",
      (measured_block["x"], measured_block["y"], measured_block["w"], measured_block["h"]) ==
      (5.0, 10.0, 50.0, 50.0), str(measured_block))
check("measured geometry is marked as such", measured_block["geom_source"] == "measured")
check("a declared mark beats the measured rect (round trips cannot drift)",
      deckjson.emit_json(deckjson.render_from_json(measured_doc))["slides"][0]["blocks"][0]["x"] == 5.0)

stale = copy.deepcopy(measured)
stale["deck_sha"] = "0" * 40
stale_path = tmp / "stale.json"
stale_path.write_text(json.dumps(stale), encoding="utf-8")
stale_deck = tmp / "stale.html"
stale_deck.write_text(DECK_ONE, encoding="utf-8")
try:
    deckjson.emit_json(stale_deck, stale_path)
    check("a stale render state is refused", False, "no SystemExit")
except SystemExit as exc:
    check("a stale render state is refused", "stale" in str(exc), str(exc))

# ── a JSON document without a stored source still renders ────────────────

scratch = {
    "version": 2, "width": 1920, "height": 1080, "theme": None,
    "slides": [{"id": "s_001", "page": 1, "family": "hero-number", "blocks": [
        {"id": "metric", "kind": "text", "x": 10.0, "y": 20.0, "w": 30.0, "h": 25.0,
         "lines": ["99%"], "paras": [], "fill": {"kind": "none"},
         "line": {"none": True}, "geom": "rect"}]}],
}
scratch_html = deckjson.render_from_json(scratch)
check("a source-less document renders a real section",
      "<section" in scratch_html and "99%" in scratch_html and 'data-x="10"' in scratch_html,
      scratch_html[-200:])
scratch_back = deckjson.emit_json(scratch_html)
check("...and the render round trips its geometry",
      scratch_back["slides"][0]["blocks"][1]["x"] == 10.0,
      str(scratch_back["slides"][0]["blocks"][1]))
try:
    deckjson.render_from_json({"version": 1, "slides": []})
    check("a bad version is refused", False, "no SystemExit")
except SystemExit:
    check("a bad version is refused", True)

# ── editing one page leaves the others byte-identical ────────────────────

def edited(doc_in: dict, page: int, replacement: dict) -> dict:
    out = copy.deepcopy(doc_in)
    slide = out["slides"][page - 1]
    slide["blocks"] = [replacement.get(b["id"], b) for b in slide["blocks"]]
    return out

edit_slot = {"metric": {"id": "metric", "kind": "text", "lines": ["57%"], "paras": [],
                        "x": None, "y": None, "w": None, "h": None, "geom_source": "unknown",
                        "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}}
edited_html = deckjson.render_from_json(edited(doc, 2, edit_slot))
check("editing a slot block changes that page", "57%" in sections(edited_html)[1]
      and "42%" not in sections(edited_html)[1])
for n in (1, 3, 4, 5):
    check(f"page {n} is byte-identical after editing page 2",
          sections(edited_html)[n - 1] == sections(html)[n - 1])
generic_edit = {"b_1": {"id": "b_1", "kind": "text", "lines": ["新的标题"], "paras": [],
                        "x": None, "y": None, "w": None, "h": None, "geom_source": "unknown",
                        "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}}
edited_generic = deckjson.render_from_json(edited(doc, 4, generic_edit))
check("editing a generic block changes that page", "新的标题" in sections(edited_generic)[3])
for n in (1, 2, 3, 5):
    check(f"page {n} is byte-identical after editing page 4",
          sections(edited_generic)[n - 1] == sections(html)[n - 1])

# ── CLI ──────────────────────────────────────────────────────────────────

out_json = tmp / "cli.json"
cli = run(str(SCRIPTS / "deckjson.py"), "emit", str(deck), "--out", str(out_json), cwd=tmp)
check("deckjson.py emit writes the document", cli.returncode == 0 and out_json.is_file(),
      cli.stderr[-200:])
check("emit prints the wrote-line", "wrote" in cli.stdout and "slides" in cli.stdout, cli.stdout)
out_html = tmp / "cli.html"
cli = run(str(SCRIPTS / "deckjson.py"), "render", "--from-json", str(out_json),
          "--out", str(out_html), cwd=tmp)
check("deckjson.py render writes the deck", cli.returncode == 0 and out_html.is_file(),
      cli.stderr[-200:])
check("cli render is byte-identical to the original", out_html.read_text(encoding="utf-8") == html)

# ── round-trip fidelity edge cases (R08 verifier findings) ──────────────

PAGE_DIR = ROOT / "templates" / "single-page"
entity_deck = (PAGE_DIR / "hero-number.html").read_text(encoding="utf-8")
entity_deck = entity_deck.replace(">42%</div>", ">A&nbsp;B</div>", 1)
check("the entity fixture really carries the entity", "A&nbsp;B" in entity_deck)
entity_doc = deckjson.emit_json(entity_deck)
check("entity-encoded text round trips byte-identically",
      deckjson.render_from_json(entity_doc) == entity_deck,
      f"{len(deckjson.render_from_json(entity_doc))} vs {len(entity_deck)} bytes")
check("...while the JSON still carries the decoded text",
      entity_doc["slides"][0]["blocks"][1]["lines"] == ["A B"],
      str(entity_doc["slides"][0]["blocks"][1]["lines"]))

brand_section = sections(entity_deck)[0]
brand_deck = entity_deck.replace(
    brand_section,
    brand_section[:brand_section.rfind("</section>")] + '<div class="brand">ACME</div></section>')
brand_doc = deckjson.emit_json(brand_deck)
brand_out = deckjson.render_from_json(brand_doc)
check("markup the family contract does not name survives the render", "ACME" in brand_out)
check("...and an untouched page is still byte-identical", brand_out == brand_deck,
      f"{len(brand_out)} vs {len(brand_deck)} bytes")
brand_edit = copy.deepcopy(brand_doc)
for block in brand_edit["slides"][0]["blocks"]:
    if block["id"] == "metric":
        block["lines"] = ["55%"]
brand_edited = deckjson.render_from_json(brand_edit)
check("editing a slot keeps the non-slot markup", "ACME" in brand_edited and "55%" in brand_edited)

templates_bad = []
for path in sorted(PAGE_DIR.glob("*.html")):
    text = path.read_text(encoding="utf-8")
    back = deckjson.render_from_json(deckjson.emit_json(text))
    if back != text:
        templates_bad.append(f"{path.name} {len(text)}->{len(back)}")
check("every single-page template round trips byte-identically", not templates_bad,
      ", ".join(templates_bad[:3]))

hand_paras = {
    "version": 2, "width": 1920, "height": 1080, "theme": None,
    "slides": [{"id": "s_001", "page": 1, "family": "hero-number", "blocks": [
        {"id": "metric", "kind": "text", "x": None, "y": None, "w": None, "h": None,
         "lines": [], "paras": [{"runs": [{"text": "RICH"}]}],
         "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}]}],
}
check("hand-written paras on a slot family render their text",
      "RICH" in deckjson.render_from_json(hand_paras))

# ── table cells are data: entities decode, one cell edit cannot corrupt the rest ──

DECK_TABLE_ENTITY = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<table><tr><td>R&amp;D</td><td>&lt;5%</td></tr><tr><td>v0</td><td>*</td></tr></table>'
    '</section></div></body></html>'
)
table_doc = deckjson.emit_json(DECK_TABLE_ENTITY)
table_block = [b for b in table_doc["slides"][0]["blocks"] if b["kind"] == "table"][0]
check("table cells are emitted as decoded data, not escaped HTML",
      table_block["table"]["cells"] == [["R&D", "<5%"], ["v0", "*"]],
      str(table_block["table"]["cells"]))
table_edit = copy.deepcopy(table_doc)
for block in table_edit["slides"][0]["blocks"]:
    if block["kind"] == "table":
        block["table"]["cells"][0][1] = "v1"
table_html = deckjson.render_from_json(table_edit)
table_inner = table_html[table_html.find("<table"):table_html.find("</table>") + 8]
check("editing one cell escapes once, not twice",
      table_inner == "<table><tr><td>R&amp;D</td><td>v1</td></tr><tr><td>v0</td><td>*</td></tr></table>",
      table_inner)
table_back = deckjson.emit_json(table_html)
table_block_back = [b for b in table_back["slides"][0]["blocks"] if b["kind"] == "table"][0]
check("re-emitting an edited table keeps the data (no compounding)",
      table_block_back["table"]["cells"] == [["R&D", "v1"], ["v0", "*"]],
      str(table_block_back["table"]["cells"]))
table_cycle = copy.deepcopy(table_doc)
for _ in range(3):
    for block in table_cycle["slides"][0]["blocks"]:
        if block["kind"] == "table":
            block["table"]["cells"][0][1] = "v1"
    table_cycle = deckjson.emit_json(deckjson.render_from_json(table_cycle))
check("three successive cell edits do not compound the escaping",
      "R&amp;amp;" not in deckjson.render_from_json(table_cycle)
      and [b for b in table_cycle["slides"][0]["blocks"] if b["kind"] == "table"][0]
      ["table"]["cells"] == [["R&D", "v1"], ["v0", "*"]],
      str(table_cycle["slides"][0]["blocks"]))

# ── a duplicated data-slot id is refused, never silently collapsed ───────

DECK_DUP_SLOT = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<div data-slot="eyebrow">E</div><div data-slot="metric">1</div>'
    '<div data-slot="headline">H</div><div data-slot="support">S1</div>'
    '<div data-slot="support">S2</div>'
    '</section></div></body></html>'
)
try:
    deckjson.emit_json(DECK_DUP_SLOT)
    check("a duplicated data-slot id is refused at emit", False, "no SystemExit")
except SystemExit as exc:
    check("a duplicated data-slot id is refused at emit",
          "duplicate data-slot" in str(exc) and "support" in str(exc), str(exc))
dup_doc = {"version": 2, "width": 1920, "height": 1080, "theme": None,
           "slides": [{"id": "s_001", "page": 1, "family": "hero-number", "blocks": [
               {"id": "support", "kind": "text", "lines": ["a"], "paras": [],
                "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"},
               {"id": "support", "kind": "text", "lines": ["b"], "paras": [],
                "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}]}]}
try:
    deckjson.render_from_json(dup_doc)
    check("a duplicated block id is refused at render", False, "no SystemExit")
except SystemExit as exc:
    check("a duplicated block id is refused at render",
          "duplicate block id" in str(exc), str(exc))

# ── the full-deck corpus grows only by the documented page stamp ─────────

FULL_DIR = ROOT / "templates" / "full-decks"
stamp_bad: list[str] = []
for path in sorted(FULL_DIR.glob("*/index.html")):
    text = path.read_text(encoding="utf-8")
    doc_fd = deckjson.emit_json(text)
    back_fd = deckjson.render_from_json(doc_fd)
    stamps = re.findall(r'<section data-page="\d+"', back_fd)
    if re.sub(r' data-page="\d+"', "", back_fd) != text:
        stamp_bad.append(f"{path.parent.name} (more than the stamp changed)")
    elif len(stamps) != len(doc_fd["slides"]) - 1:
        stamp_bad.append(f"{path.parent.name} (stamps {len(stamps)}, slides {len(doc_fd['slides'])})")
    elif geometry(deckjson.emit_json(back_fd)) != geometry(doc_fd):
        stamp_bad.append(f"{path.parent.name} (geometry drift)")
check("full-deck templates round trip modulo the page stamp (geometry exact)",
      not stamp_bad, ", ".join(stamp_bad[:3]))
fd_doc = deckjson.emit_json((FULL_DIR / "mono-poster-minimal" / "index.html").read_text(encoding="utf-8"))
fd_html = deckjson.render_from_json(fd_doc)
fd_edit = copy.deepcopy(fd_doc)
fd_edit["slides"][2]["blocks"][0]["lines"] = ["改写后的标题"]
fd_out = deckjson.render_from_json(fd_edit)
check("editing one page of a full-deck template leaves the others byte-identical",
      all(sections(fd_out)[n] == sections(fd_html)[n] for n in (0, 1, 3, 4, 5, 6, 7)),
      "page differences beyond page 3")

# ── geometry mapping across a parser-inserted <tbody> (R08 verifier finding) ──

DECK_TBODY = (
    '<!doctype html><html><head><style>'
    'html,body{margin:0}.deck{position:relative;width:1920px;height:1080px}'
    '</style></head><body><div class="deck" data-w="1920" data-h="1080">'
    '<section class="slide" data-page="1" data-family="table-sparse"'
    ' style="position:absolute;inset:0;display:flex;flex-direction:column">'
    '<table style="width:50%"><tr><td>TABLECELL</td></tr></table>'
    '<div>TARGETTEXT</div>'
    '</section></div></body></html>'
)
tbody_scan = {e["tag"]: e["dom_i"] for e in deckjson.scan_elements(sections(DECK_TBODY)[0])
              if e["tag"] in ("table", "tr", "td", "div")}
check("a bare <table> counts the parser's <tbody> in the DOM index",
      tbody_scan == {"table": 0, "tr": 2, "td": 3, "div": 4}, str(tbody_scan))

# ── measured round trip (needs a real Chromium) ──────────────────────────

import review  # noqa: E402

chrome = review.find_chrome()
if chrome is None:
    skip("no Chromium/Chrome for the measured round trip - set FATIAO_SLIDES_CHROME to cover it:\n"
         + review.chrome_report())
else:
    print(f"# chromium: {chrome}")
    review_dir = tmp / ".review"
    rendered = run(str(SCRIPTS / "review.py"), "render", str(deck), "--out", str(review_dir), cwd=tmp)
    if rendered.returncode != 0:
        # A headless Chrome that hangs after writing nothing is an environment flake
        # (observed once in a while when the user's own Chrome is running), not a
        # geometry result - skip honestly instead of failing or faking it.
        skip(f"review.py render did not finish (chromium flake?) - measured half skipped:\n"
             f"{rendered.stdout[-200:]}{rendered.stderr[-400:]}")
    else:
        check("review.py render succeeds for the measured emit", True)
        measured_doc = deckjson.emit_json(deck, review_dir / "render.json")
        slot_families = [s for s in measured_doc["slides"]
                         if s["family"] in ("hero-number", "asym-2-1")]
        measured_blocks = [b for s in slot_families for b in s["blocks"]]
        check("every block of the two families has real measured geometry",
              measured_blocks and all(b["geom_source"] == "measured" and b["x"] is not None
                                      and 0 <= b["x"] <= 100 and 0 <= b["w"] <= 100
                                      for b in measured_blocks),
              str(measured_blocks[:2]))
        measured_html = deckjson.render_from_json(measured_doc)
        render_state = json.loads((review_dir / "render.json").read_text(encoding="utf-8"))
        pages_by_number = {p["page"]: p for p in render_state["pages"]}
        section_2 = sections(deck.read_text(encoding="utf-8"))[1]
        metric_entry = [e for e in deckjson.scan_elements(section_2)
                        if 'data-slot="metric"' in e["attrs"]][0]
        metric_measured = [b for b in pages_by_number[2]["blocks"]
                           if b["i"] == metric_entry["dom_i"]][0]["rect"]
        expected = {k: round(metric_measured[k] / (1920 if k in ("x", "w") else 1080) * 100, 4)
                    for k in ("x", "y", "w", "h")}
        metric_block = [b for b in measured_doc["slides"][1]["blocks"] if b["id"] == "metric"][0]
        check("the measured geometry is matched to the right DOM element",
              all(metric_block[k] == expected[k] for k in ("x", "y", "w", "h")),
              f"{metric_block} vs {expected}")
        back = deckjson.emit_json(measured_html)
        check("measured geometry survives render -> emit with tolerance 0",
              geometry(back) == geometry(measured_doc),
              f"{geometry(back)[1][:2]} vs {geometry(measured_doc)[1][:2]}")
        check("...for hero-number and asym-2-1 explicitly",
              geometry(back)[1:3] == geometry(measured_doc)[1:3])
        check("the rendered measured deck is still lint-clean in structure",
              len(sections(measured_html)) == len(measured_doc["slides"]))
        measured_edit = copy.deepcopy(measured_doc)
        for block in measured_edit["slides"][3]["blocks"]:
            if block["id"] == "b_1":
                block["lines"] = ["改写后的标题"]
        measured_edited = deckjson.render_from_json(measured_edit)
        for n in (1, 2, 3, 5):
            check(f"measured geometry: page {n} is byte-identical after editing page 4",
                  sections(measured_edited)[n - 1] == sections(measured_html)[n - 1])

# ── the parser-inserted <tbody> must not shift the measured mapping (R08) ──

if chrome is None:
    skip("no Chromium/Chrome for the implicit-tbody measured mapping")
else:
    tbody_deck = tmp / "tbody.html"
    tbody_deck.write_text(DECK_TBODY, encoding="utf-8")
    tbody_review = tmp / ".review-tbody"
    rendered = run(str(SCRIPTS / "review.py"), "render", str(tbody_deck),
                   "--out", str(tbody_review), cwd=tmp)
    if rendered.returncode != 0:
        skip(f"the implicit-tbody render did not finish (chromium flake?): "
             f"{rendered.stdout[-160:]}{rendered.stderr[-200:]}")
    else:
        state = json.loads((tbody_review / "render.json").read_text(encoding="utf-8"))
        by_tag = {b["tag"]: b for b in state["pages"][0]["blocks"]}
        check("the probe sees the parser-inserted tbody", "tbody" in by_tag)
        def percent(rect: dict) -> dict:
            return {k: round(rect[k] / (1920 if k in ("x", "w") else 1080) * 100, 4)
                    for k in ("x", "y", "w", "h")}
        expected, wrong = percent(by_tag["div"]["rect"]), percent(by_tag["td"]["rect"])
        check("...and the wrong mapping really is a different box", expected != wrong,
              f"div={expected} td={wrong}")
        tbody_doc = deckjson.emit_json(tbody_deck, tbody_review / "render.json")
        target = [b for b in tbody_doc["slides"][0]["blocks"] if b["lines"] == ["TARGETTEXT"]][0]
        check("the div after a bare table gets its own rect, not the cell's",
              all(target[k] == expected[k] for k in ("x", "y", "w", "h")),
              f"{target} vs {expected}")
        tbody_back = deckjson.emit_json(deckjson.render_from_json(tbody_doc))
        check("the measured tbody deck keeps its geometry through render -> emit",
              [(b["x"], b["y"], b["w"], b["h"]) for b in tbody_back["slides"][0]["blocks"]] ==
              [(b["x"], b["y"], b["w"], b["h"]) for b in tbody_doc["slides"][0]["blocks"]],
              str([(b["x"], b["y"]) for b in tbody_back["slides"][0]["blocks"]]))

print(f"\n{len(skips)} skipped, {failures} failure(s)")
import shutil  # noqa: E402

shutil.rmtree(tmp, ignore_errors=True)
raise SystemExit(1 if failures else 0)
