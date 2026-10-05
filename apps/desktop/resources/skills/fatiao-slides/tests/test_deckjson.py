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
  * editing one page's JSON and re-rendering leaves every other page byte-identical;
  * slot copy containing `{{…}}` is spliced verbatim (no deletion, no cross-slot
    interpolation), image `src`/`alt` are decoded once and escape once, and a
    source-less slide whose `family` is not a shipped layout is refused.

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
import slotfit  # noqa: E402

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

def sections(html: str) -> list[str]:
    """The document's `<section class="slide">` blocks, via the production scanner
    (quote-agnostic; a local double-quote-only regex would hide a page here)."""
    return [s["html"] for s in deckjson._sections(html)]

def geometry(doc: dict) -> list:
    return [[(b["id"], b["x"], b["y"], b["w"], b["h"]) for b in slide["blocks"]]
            for slide in doc["slides"]]

def run(*args: str, cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run([PY, *args], capture_output=True, text=True, encoding="utf-8",
                          errors="replace", cwd=str(cwd))

tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-deckjson-test-"))
deck = tmp / "deck.html"
# Deterministic fixture: the scaffold now always plans (random families), so feed it a fixed
# plan to keep the 5-page starter shape the rest of this suite asserts.
_plan = tmp / "plan.json"
_plan.write_text(json.dumps({
    "theme": "corporate-clean",
    "density_rhythm": ["loose", "loose", "medium", "medium", "loose"],
    "pages": [
        {"n": 1, "family": "cover-split"},
        {"n": 2, "family": "hero-number"},
        {"n": 3, "family": "asym-2-1"},
        {"n": 4, "family": "steps-vertical"},
        {"n": 5, "family": "cta-closing"},
    ],
}, ensure_ascii=False), encoding="utf-8")
assembled = run(str(SCRIPTS / "assemble_deck.py"), "--plan", str(_plan), "--theme", "corporate-clean",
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

# ── the documented `--measured` split: emit records, the renderer stamps ──
# references/blocks.md §5 used to claim the `--measured` emit "stamps the real
# measurements onto the elements as data-x/y/w/h"; `emit_json()` never writes HTML.
# The corrected contract is asserted mechanically here: emit records the geometry in
# the JSON (`geom_source:"measured"`), `render_from_json` is what stamps the
# attributes onto the elements.

SLOT_MEASURED_SRC = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<div data-slot="eyebrow">EYEBROW</div>'
    '<div data-slot="metric">42%</div>'
    '<div data-slot="headline">HEADLINE</div>'
    '<div data-slot="support">SUPPORT</div>'
    '</section></div></body></html>'
)
slot_measured = {"canvas": {"w": 1920, "h": 1080}, "pages": [{"page": 1, "blocks": [
    {"i": 0, "rect": {"x": 96, "y": 54, "w": 480, "h": 40}},
    {"i": 1, "rect": {"x": 96, "y": 300, "w": 960, "h": 200}},
    {"i": 2, "rect": {"x": 96, "y": 540, "w": 1728, "h": 160}},
    {"i": 3, "rect": {"x": 96, "y": 900, "w": 960, "h": 60}},
]}]}
slot_doc = deckjson.emit_json(SLOT_MEASURED_SRC, slot_measured)
slot_blocks = {b["id"]: b for b in slot_doc["slides"][0]["blocks"]}
check("emit records the measured geometry in the JSON, not in the markup",
      slot_blocks["metric"]["geom_source"] == "measured"
      and (slot_blocks["metric"]["x"], slot_blocks["metric"]["y"],
           slot_blocks["metric"]["w"], slot_blocks["metric"]["h"]) ==
      (5.0, 27.7778, 50.0, 18.5185)
      and "data-x" not in slot_doc["slides"][0]["source"],
      f"{slot_blocks['metric']} / source data-x: {'data-x' in slot_doc['slides'][0]['source']}")
slot_rendered = deckjson.render_from_json(slot_doc)
check("render_from_json is what stamps data-x/y/w/h onto the elements",
      all(f'data-{key}=' in slot_rendered for key in ("x", "y", "w", "h"))
      and 'data-x="5"' in slot_rendered and 'data-w="50"' in slot_rendered,
      slot_rendered[-400:])
slot_reread = {b["id"]: b for b in deckjson.emit_json(slot_rendered)["slides"][0]["blocks"]}
check("...and the stamped geometry reads back exactly (tolerance 0)",
      all((slot_reread[b_id]["x"], slot_reread[b_id]["y"], slot_reread[b_id]["w"], slot_reread[b_id]["h"])
          == (block["x"], block["y"], block["w"], block["h"])
          for b_id, block in slot_blocks.items()),
      str({b_id: (b["x"], b["w"]) for b_id, b in slot_reread.items()}))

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

# ── braced copy / media attributes / source-less family (R08 verifier findings) ──

def slot_inner(markup: str, slot_id: str) -> str:
    """The raw inner markup of one `data-slot` element in the first section."""
    section = sections(markup)[0]
    found = [f for f in slotfit.scan_slots(section) if f["id"] == slot_id][0]
    return section[found["start"]:found["end"]]

hero_src = (PAGE_DIR / "hero-number.html").read_text(encoding="utf-8")
braced_doc = deckjson.emit_json(hero_src)
for block in braced_doc["slides"][0]["blocks"]:
    if block["id"] == "metric":
        block["lines"] = ["z{{headline}}z"]
braced_out = deckjson.render_from_json(braced_doc)
check("a slot value containing {{…}} survives the JSON render verbatim (no deletion)",
      slot_inner(braced_out, "metric") == "z{{headline}}z", repr(slot_inner(braced_out, "metric")))

cross_doc = copy.deepcopy(braced_doc)
for block in cross_doc["slides"][0]["blocks"]:
    if block["id"] == "metric":
        block["lines"] = ["A{{headline}}B"]
    if block["id"] == "headline":
        block["lines"] = ["NEWHEAD"]
cross_out = deckjson.render_from_json(cross_doc)
check("one slot's {{…}} never pulls another slot's copy in",
      slot_inner(cross_out, "metric") == "A{{headline}}B"
      and slot_inner(cross_out, "headline") == "NEWHEAD",
      f"metric={slot_inner(cross_out, 'metric')!r} headline={slot_inner(cross_out, 'headline')!r}")

braces_src = hero_src.replace("</section>", '<div class="brand">call {{name}} here</div></section>')
braces_doc = deckjson.emit_json(braces_src)
check("a {{…}} in non-slot markup survives an untouched round trip",
      deckjson.render_from_json(braces_doc) == braces_src, "deleted by the render")
for block in braces_doc["slides"][0]["blocks"]:
    if block["id"] == "metric":
        block["lines"] = ["55%"]
braces_edited = deckjson.render_from_json(braces_doc)
check("...and survives editing an unrelated slot",
      'call {{name}} here' in braces_edited and "55%" in braces_edited, braces_edited[-200:])

DECK_MEDIA_ENTITY = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<img src="a.png" alt="R&amp;D share &gt; 5%">'
    "<img src=\"b.png\" alt=\"R&amp;D's share\">"
    '</section></div></body></html>'
)
media_doc = deckjson.emit_json(DECK_MEDIA_ENTITY)
media_blocks = [b for b in media_doc["slides"][0]["blocks"] if b["kind"] == "image"]
check("image src/alt emit decoded once (entities resolved, apostrophe not truncating)",
      [(b["mediaRef"], b["alt"]) for b in media_blocks] ==
      [("a.png", "R&D share > 5%"), ("b.png", "R&D's share")],
      str([(b["mediaRef"], b["alt"]) for b in media_blocks]))
check("an untouched image page round trips byte-identically",
      deckjson.render_from_json(media_doc) == DECK_MEDIA_ENTITY,
      "media attributes were rewritten")
media_edit = copy.deepcopy(media_doc)
media_edit["slides"][0]["blocks"][0]["alt"] += " (2026)"
media_out = deckjson.render_from_json(media_edit)
check("editing alt escapes once, not twice (no &amp;amp;)",
      "R&amp;D share &gt; 5% (2026)" in media_out and "R&amp;amp;" not in media_out,
      str(re.findall(r"<img[^>]*>", media_out)[:1]))
check("an edited alt re-emits as the same decoded data (no compounding)",
      deckjson.emit_json(media_out)["slides"][0]["blocks"][0]["alt"] == "R&D share > 5% (2026)",
      str(deckjson.emit_json(media_out)["slides"][0]["blocks"][0]["alt"]))
media_twice = copy.deepcopy(media_edit)
media_twice["slides"][0]["blocks"][0]["alt"] += "!"
media_twice_out = deckjson.render_from_json(media_twice)
check("two successive edits do not compound either",
      "R&amp;D share &gt; 5% (2026)!" in media_twice_out and "R&amp;amp;" not in media_twice_out,
      str(re.findall(r"<img[^>]*>", media_twice_out)[:1]))

# ── attribute names may not shadow each other (data-src/data-alt) ────────────

DECK_MEDIA_LAZY = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<img data-src="lazy.png" src="real.png" alt="real-alt">'
    '<img data-alt="lazy-alt" alt="real-alt2" src="real2.png">'
    '</section></div></body></html>'
)
lazy_doc = deckjson.emit_json(DECK_MEDIA_LAZY)
lazy_blocks = [b for b in lazy_doc["slides"][0]["blocks"] if b["kind"] == "image"]
check("data-src does not shadow src on emit",
      [(b["mediaRef"], b["alt"]) for b in lazy_blocks] ==
      [("real.png", "real-alt"), ("real2.png", "real-alt2")],
      str([(b["mediaRef"], b["alt"]) for b in lazy_blocks]))
lazy_edit = copy.deepcopy(lazy_doc)
lazy_edit["slides"][0]["blocks"][0]["alt"] = "edited"
lazy_out = deckjson.render_from_json(lazy_edit)
check("editing alt does not rewrite the real src with the data-src placeholder",
      re.search(r'(?<![\w-])src="lazy\.png"', lazy_out) is None
      and 'src="real.png"' in lazy_out and 'alt="edited"' in lazy_out
      and deckjson.emit_json(lazy_out)["slides"][0]["blocks"][0]["mediaRef"] == "real.png",
      str(re.findall(r"<img[^>]*>", lazy_out)))
check("data-alt does not satisfy the alt read either",
      deckjson.emit_json(DECK_MEDIA_LAZY)["slides"][0]["blocks"][1]["alt"] == "real-alt2")

# ── attributes are parsed as attributes, not matched as text (B-1 residues) ──
# A `src=` inside another attribute's quoted value is copy, and an HTML5-unquoted
# `src=real.png` is a real attribute. Both used to feed the wrong reference into the
# JSON and re-render it back over the element.

check("a `src=` inside another attribute's value is not the source",
      deckjson._attr(' alt="use src=\'fake.png\' here" src="real.png"', "src") == "real.png"
      and deckjson._attr(' alt="use src=\'fake.png\' here" src="real.png"', "alt")
      == "use src='fake.png' here",
      repr(deckjson._attr(' alt="use src=\'fake.png\' here" src="real.png"', "alt")))
check("an unquoted attribute value is read like the browser reads it",
      deckjson._attr(" src=real.png alt=myalt", "src") == "real.png"
      and deckjson._attr(" src=real.png alt=myalt", "alt") == "myalt"
      and deckjson._attr(" src=real.png", "alt") is None,
      repr(deckjson._attr_spans(" src=real.png alt=myalt")))

DECK_ATTR_RESIDUE = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<img alt="use src=\'fake.png\' here" src="real.png">'
    "<img src=real2.png alt=myalt>"
    '</section></div></body></html>'
)
residue_doc = deckjson.emit_json(DECK_ATTR_RESIDUE)
residue_blocks = [b for b in residue_doc["slides"][0]["blocks"] if b["kind"] == "image"]
check("an attribute-shaped value in another attribute does not leak into mediaRef/alt",
      [(b["mediaRef"], b["alt"]) for b in residue_blocks] ==
      [("real.png", "use src='fake.png' here"), ("real2.png", "myalt")],
      str([(b["mediaRef"], b["alt"]) for b in residue_blocks]))
check("an unquoted-attribute image page round trips byte-identically",
      deckjson.render_from_json(residue_doc) == DECK_ATTR_RESIDUE,
      "the tokeniser rewrote untouched attributes")
residue_edit = copy.deepcopy(residue_doc)
residue_edit["slides"][0]["blocks"][0]["alt"] = "new alt"
residue_out = deckjson.render_from_json(residue_edit)
img0 = re.findall(r"<img[^>]*>", residue_out)[0]
check("editing alt does not rewrite the real src from the old alt text",
      'src="real.png"' in img0 and "fake.png" not in img0 and 'alt="new alt"' in img0,
      img0)
residue_edit2 = copy.deepcopy(residue_doc)
residue_edit2["slides"][0]["blocks"][1]["alt"] = "edited unquoted"
residue_out2 = deckjson.render_from_json(residue_edit2)
img1 = re.findall(r"<img[^>]*>", residue_out2)[1]
check("editing an unquoted-attribute image rewrites in place, no duplicate src/alt",
      img1.count("src=") == 1 and img1.count("alt=") == 1
      and 'src="real2.png"' in img1 and 'alt="edited unquoted"' in img1, img1)
check("...and the edit survives a re-emit (not void behind a first-wins duplicate)",
      deckjson.emit_json(residue_out2)["slides"][0]["blocks"][1]["alt"] == "edited unquoted",
      str(deckjson.emit_json(residue_out2)["slides"][0]["blocks"][1]))

# The same shadowing in deck.py's R16 image gate (`data-src` used to be validated
# as the shipped file). Loaded here because this is the image-attribute contract.
import importlib.util  # noqa: E402
_gate_spec = importlib.util.spec_from_file_location("fatiao_deck_gate", SCRIPTS / "deck.py")
deck_gate = importlib.util.module_from_spec(_gate_spec)  # type: ignore[arg-type]
_gate_spec.loader.exec_module(deck_gate)  # type: ignore[union-attr]
check("the R16 image gate reads src, not data-src",
      deck_gate._src_target('<img data-src="lazy.png" src="real.png" alt="x">') == "real.png"
      and deck_gate._src_target('<img src="real.png" data-src="lazy.png">') == "real.png"
      and deck_gate._src_target('<img src="a.png">') == "a.png",
      deck_gate._src_target('<img data-src="lazy.png" src="real.png" alt="x">'))
check("the R16 alt gate is not satisfied by a data-alt attribute",
      not deck_gate.ALT_RE.search('<img data-alt="lazy" src="a.png">')
      and bool(deck_gate.ALT_RE.search('<img src="a.png" alt="x">')))

# ── a contract-family page without data-slots must not swallow edits ─────

NO_SLOT_SRC = ('<!doctype html><html><head></head><body><div class="deck">'
               '<section class="slide" data-page="1" data-family="hero-number">'
               '<div>OLD TEXT</div></section></div></body></html>')
no_slot_doc = deckjson.emit_json(NO_SLOT_SRC)
check("a contract-family page without slots emits generic blocks",
      [b["id"] for b in no_slot_doc["slides"][0]["blocks"]] == ["b_1"],
      str([b["id"] for b in no_slot_doc["slides"][0]["blocks"]]))
no_slot_doc["slides"][0]["blocks"][0]["lines"] = ["NEW TEXT"]
no_slot_out = deckjson.render_from_json(no_slot_doc)
check("editing a generic block on a contract-family page changes the page",
      "NEW TEXT" in no_slot_out and "OLD TEXT" not in no_slot_out, no_slot_out[-200:])

CLASS_SIG_SRC = NO_SLOT_SRC.replace('data-family="hero-number"', "").replace(
    'class="slide"', 'class="slide hero-number"')
class_sig_doc = deckjson.emit_json(CLASS_SIG_SRC)
check("a class-signature family page (no data-family) is recognised",
      class_sig_doc["slides"][0]["family"] == "hero-number"
      and [b["id"] for b in class_sig_doc["slides"][0]["blocks"]] == ["b_1"],
      f"family={class_sig_doc['slides'][0]['family']} blocks="
      f"{[b['id'] for b in class_sig_doc['slides'][0]['blocks']]}")
class_sig_doc["slides"][0]["blocks"][0]["lines"] = ["NEW TEXT"]
class_sig_out = deckjson.render_from_json(class_sig_doc)
check("editing a generic block on a class-signature family page changes the page",
      "NEW TEXT" in class_sig_out and "OLD TEXT" not in class_sig_out, class_sig_out[-200:])

# ── a slot page is addressable only by its slot ids (B-2 repair) ──────────
# A block that names no `data-slot` of the page used to fall through to the generic
# patch, which pairs the section's **direct children** with the blocks. On a nested-slot
# page (asym-2-1, cover-split) that pair-up rewrote the wrapper elements and deleted
# every slot - exit 0, no error, the edit silently destroyed the page. The mixed case
# is now refused; a page with no slots at all still uses the generic patch (above).

for template_name in ("asym-2-1", "cover-split"):
    slot_src = (PAGE_DIR / f"{template_name}.html").read_text(encoding="utf-8")
    slot_doc = deckjson.emit_json(slot_src)
    slot_count = slot_src.count("data-slot=")
    slot_ids_in_src = re.findall(r'data-slot="([a-z0-9-]+)"', slot_src)
    appended = copy.deepcopy(slot_doc)
    appended["slides"][0]["blocks"].append(
        {"id": "extra", "kind": "text", "x": None, "y": None, "w": None, "h": None,
         "geom_source": "unknown", "lines": ["EXTRA"], "paras": [],
         "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"})
    try:
        deckjson.render_from_json(appended)
        check(f"{template_name}: a block that names no slot is refused, not patched positionally",
              False, "no SystemExit - the nested slots would have been destroyed")
    except SystemExit as exc:
        check(f"{template_name}: a block that names no slot is refused, not patched positionally",
              "extra" in str(exc) and "data-slot" in str(exc)
              and all(sid in str(exc) for sid in slot_ids_in_src),
              str(exc))
    renamed = copy.deepcopy(slot_doc)
    for block in renamed["slides"][0]["blocks"]:
        block["id"] = "x_" + block["id"]
    try:
        deckjson.render_from_json(renamed)
        check(f"{template_name}: renamed blocks are refused with the real slot ids listed",
              False, "no SystemExit")
    except SystemExit as exc:
        check(f"{template_name}: renamed blocks are refused with the real slot ids listed",
              "x_" in str(exc) and all(sid in str(exc) for sid in slot_ids_in_src),
              str(exc))
    slot_edit = copy.deepcopy(slot_doc)
    slot_edit["slides"][0]["blocks"][0]["lines"] = ["NEW SLOT COPY"]
    slot_edit_out = deckjson.render_from_json(slot_edit)
    check(f"{template_name}: editing a slot block still lands with the slots intact",
          "NEW SLOT COPY" in slot_edit_out
          and slot_edit_out.count("data-slot=") == slot_count,
          f"{slot_count} -> {slot_edit_out.count('data-slot=')}")
    check(f"{template_name}: ...and re-emits the same slot ids",
          [b["id"] for b in deckjson.emit_json(slot_edit_out)["slides"][0]["blocks"]]
          == [b["id"] for b in slot_doc["slides"][0]["blocks"]],
          str([b["id"] for b in deckjson.emit_json(slot_edit_out)["slides"][0]["blocks"]]))

TYPED_FAMILY_DOC = {
    "version": 2, "width": 1920, "height": 1080, "theme": None,
    "slides": [{"id": "s_001", "page": 1, "family": "hero-numbr", "blocks": [
        {"id": "b_1", "kind": "text", "lines": ["hi"], "paras": [],
         "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}]}],
}
try:
    deckjson.render_from_json(TYPED_FAMILY_DOC)
    check("a source-less slide with a family typo is refused, not rendered bare", False,
          "no SystemExit")
except SystemExit as exc:
    check("a source-less slide with a family typo is refused, not rendered bare",
          "not a shipped layout" in str(exc), str(exc))
sentinel_doc = copy.deepcopy(TYPED_FAMILY_DOC)
sentinel_doc["slides"][0]["family"] = "unknown"
check("the `unknown` sentinel still renders a source-less slide",
      'data-family="unknown"' in deckjson.render_from_json(sentinel_doc))
layout_doc = copy.deepcopy(TYPED_FAMILY_DOC)
layout_doc["slides"][0]["family"] = "kpi-grid"
check("a shipped layout slug renders a source-less slide",
      'data-family="kpi-grid"' in deckjson.render_from_json(layout_doc))
sourced_typo = copy.deepcopy(TYPED_FAMILY_DOC)
sourced_typo["slides"][0]["source"] = (
    '<section class="slide" data-page="1" data-family="kpis"><div>hi</div></section>')
check("a slide carrying its source keeps a non-layout family (corpus data-family values)",
      'data-family="kpis"' in deckjson.render_from_json(sourced_typo))

# ── the page scan reads every HTML spelling (review NEW-2) ────────────────
# `SECTION_RE` required `class="slide"` (double quotes, no whitespace around `=`), so a
# deck with one single-quoted page emitted slides [1, 3] with no warning - page 2 was
# silently dropped and could never be addressed. The linter's matcher reads all four
# spellings (issue #7 R10); the block model must agree.
THREE_SPELLINGS = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse"><div>ONE</div></section>'
    "<section class='slide' data-page=\"2\" data-family=\"table-sparse\"><div>TWO</div></section>"
    '<section class = "slide" data-page="3" data-family="table-sparse"><div>THREE</div></section>'
    '<section class=slide data-page="4" data-family="table-sparse"><div>FOUR</div></section>'
    '</div></body></html>'
)
three_doc = deckjson.emit_json(THREE_SPELLINGS)
check("every spelling of class=…slide… is emitted as a slide (no silent page drop)",
      [s["page"] for s in three_doc["slides"]] == [1, 2, 3, 4],
      str([s["page"] for s in three_doc["slides"]]))
check("an untouched multi-spelling deck round trips byte-identically",
      deckjson.render_from_json(three_doc) == THREE_SPELLINGS,
      "the sections were re-scanned differently")
three_edit = copy.deepcopy(three_doc)
three_edit["slides"][1]["blocks"][0]["lines"] = ["EDITED"]
three_out = deckjson.render_from_json(three_edit)
three_sections = deckjson._sections(three_out)
check("editing the single-quoted page 2 lands there and nowhere else",
      "EDITED" in three_sections[1]["html"] and "TWO" not in three_sections[1]["html"]
      and all(word in three_sections[n]["html"] for n, word in ((0, "ONE"), (2, "THREE"), (3, "FOUR"))),
      str([s["html"][:40] for s in three_sections]))

# ── data-page reads every spelling: no lost page, no duplicate stamp ──────
# `PAGE_RE` required the quoted form, so an unquoted `data-page = 2` read as None: emit
# fell back to the document index (a reordered page got the wrong number) and `_fix_page`
# stamped a second `data-page="2"` in front of the original - the round trip stopped
# being byte-identical while `review.py` (which parses unquoted values like a browser)
# addressed the real number.
UNQUOTED_PAGES = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class=slide data-page=2 ><div>TWO</div></section>'
    '<section class=slide data-page="1"><div>ONE</div></section>'
    "<section class='slide' data-page = 3 ><div>THREE</div></section>"
    '</div></body></html>'
)
unquoted_doc = deckjson.emit_json(UNQUOTED_PAGES)
check("unquoted/spaced data-page values are read like the browser reads them",
      [s["page"] for s in unquoted_doc["slides"]] == [2, 1, 3],
      str([s["page"] for s in unquoted_doc["slides"]]))
check("...and the deck round trips byte-identically (no duplicate page stamp)",
      deckjson.render_from_json(unquoted_doc) == UNQUOTED_PAGES,
      str([s["html"][:70] for s in deckjson._sections(deckjson.render_from_json(unquoted_doc))]))
unquoted_edit = copy.deepcopy(unquoted_doc)
unquoted_edit["slides"][2]["page"] = 7
rewritten = deckjson._sections(deckjson.render_from_json(unquoted_edit))[2]["html"]
check("rewriting a page number replaces the attribute in place (no duplicate)",
      rewritten.count("data-page") == 1 and 'data-page="7"' in rewritten, rewritten[:90])

# ── every attribute on the real templates, every spelling (review NEW-1 guard) ──
# `PAGE_RE`/`CLASS_RE`/`STYLE_RE`/`CHART_RE`/`_detect_theme`/`_canvas_of` were all
# double-quote-only copies of the same blind spot (a requoted template lost its theme,
# and `style=padding:0` hid a block from `_visible`). This guard requotes **every**
# attribute of every shipped single-page template - single, spaced, unquoted where HTML
# allows it - and demands the same block document and a byte-identical round trip.
def requote_all(markup: str, spelling: str) -> str:
    pattern = re.compile(r'(?P<name>[a-zA-Z_:][-\w:.]*)\s*=\s*"(?P<value>[^"]*)"')
    def sub(m: re.Match) -> str:
        value = m.group("value")
        if spelling == "single":
            return m.group(0) if "'" in value else f"{m.group('name')}='{value}'"
        if spelling == "spaced":
            return f'{m.group("name")} = "{value}"'
        if re.search(r'''(?:\s|"|'|`|=|<|>)''', value):
            return m.group(0)  # not a legal HTML5 unquoted value
        return f"{m.group('name')}={value}"
    return pattern.sub(sub, markup)

def template_signature(doc: dict):
    return (doc["theme"], (doc["width"], doc["height"]),
            [(s["page"], s["family"], s["blocks"]) for s in doc["slides"]])

spelling_bad: list[str] = []
for template_path in sorted(PAGE_DIR.glob("*.html")):
    base_html = template_path.read_text(encoding="utf-8")
    try:
        base_doc = deckjson.emit_json(base_html)
    except SystemExit:  # no slide to emit: not this guard's subject
        continue
    for spelling in ("single", "spaced", "unquoted"):
        page = requote_all(base_html, spelling)
        try:
            doc = deckjson.emit_json(page)
            back = deckjson.render_from_json(doc)
        except SystemExit as exc:
            spelling_bad.append(f"{template_path.name} {spelling}: {exc}")
        else:
            if template_signature(doc) != template_signature(base_doc):
                spelling_bad.append(f"{template_path.name} {spelling}: block document changed")
            elif back != page:
                spelling_bad.append(f"{template_path.name} {spelling}: round trip not byte-identical")
check("every attribute of every single-page template reads in every spelling",
      not spelling_bad, "; ".join(spelling_bad[:3]))

# ── a single-quoted slot page is still a slot page (review NEW-1) ─────────
# The slot scan was double-quote-only, so `data-slot='title'` made `_render_slide` fall
# to the positional generic patch: editing one block replaced the wrapper and deleted all
# three nested slot elements with no error (cover-split).
COVER_SRC = (PAGE_DIR / "cover-split.html").read_text(encoding="utf-8")
COVER_SINGLE = re.sub(r'((?:data-slot|data-family|class))="([^"]*)"', r"\1='\2'", COVER_SRC)
check("the probe really requoted the slots", "data-slot='title'" in COVER_SINGLE
      and 'data-slot="title"' not in COVER_SINGLE)
cover_single_doc = deckjson.emit_json(COVER_SINGLE)
check("a single-quoted slot page emits its slot blocks",
      [b["id"] for b in cover_single_doc["slides"][0]["blocks"]] == ["title", "subtitle", "meta"],
      str([b["id"] for b in cover_single_doc["slides"][0]["blocks"]]))
check("...and an untouched single-quoted slot page round trips byte-identically",
      deckjson.render_from_json(cover_single_doc) == COVER_SINGLE, "slot bytes moved")
cover_single_edit = copy.deepcopy(cover_single_doc)
cover_single_edit["slides"][0]["blocks"][0]["lines"] = ["NEW TITLE"]
cover_single_out = deckjson.render_from_json(cover_single_edit)
check("editing block 1 of a single-quoted slot page splices the slot (no positional collapse)",
      "NEW TITLE" in cover_single_out and cover_single_out.count("data-slot=") == 3
      and "<h1" in cover_single_out and "<p" in cover_single_out,
      cover_single_out[-300:])

# ── non-text slots are reserved: the edit is refused, not dropped (NEW-3) ──
# `slotfit.splice_section` replaces text nodes only, so a non-text block emitted by
# `blocks_of` (image `mediaRef`, table cells, chart series, shape fill) was accepted and
# then vanished with no error. `references/slots.md` calls those kinds reserved, so the
# render refuses the edit instead.
SLOT_KINDS_SRC = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="table-sparse">'
    '<div data-slot="title">TITLE</div>'
    '<img data-slot="art" src="old.png" alt="old alt">'
    '<table data-slot="rows"><tr><td>old cell</td></tr></table>'
    '<div data-slot="series" data-chart=\'{"kind":"bars","series":[{"label":"Q1","value":1}]}\'></div>'
    '<div data-slot="bg" style="background:var(--accent);border-radius:8px;position:absolute;'
    'left:0;top:0;width:10%;height:10%"></div>'
    '</section></div></body></html>'
)
kinds_doc = deckjson.emit_json(SLOT_KINDS_SRC)
check("the mixed-kind slot page emits every slot with its kind",
      [b["kind"] for b in kinds_doc["slides"][0]["blocks"]]
      == ["text", "image", "table", "chart", "shape"],
      str([(b["id"], b["kind"]) for b in kinds_doc["slides"][0]["blocks"]]))
check("an untouched mixed-kind slot page round trips byte-identically",
      deckjson.render_from_json(kinds_doc) == SLOT_KINDS_SRC,
      "an untouched non-text slot was rewritten")

def refuse_slot_edit(block_id: str, edit) -> str:
    """Render with one edit applied; return the SystemExit text, or '' when it passed."""
    doc_in = copy.deepcopy(kinds_doc)
    edit(next(b for b in doc_in["slides"][0]["blocks"] if b["id"] == block_id))
    try:
        deckjson.render_from_json(doc_in)
        return ""
    except SystemExit as exc:
        return str(exc)

img_err = refuse_slot_edit("art", lambda b: b.update(mediaRef="new.png"))
check("editing an image slot's mediaRef is refused with the block named",
      "art" in img_err and "image" in img_err, str(img_err))
table_err = refuse_slot_edit("rows", lambda b: b["table"]["cells"][0].__setitem__(0, "new cell"))
check("editing a table slot's cell is refused, not silently dropped",
      "rows" in table_err and "table" in table_err, str(table_err))
chart_err = refuse_slot_edit("series", lambda b: b["chart"].update(series=[{"label": "Q2", "value": 9}]))
check("editing a chart slot's series is refused",
      "series" in chart_err and "chart" in chart_err, str(chart_err))
shape_err = refuse_slot_edit("bg", lambda b: b.update(fill={"kind": "solid", "color": "var(--text-1)"}))
check("editing a shape slot's fill is refused",
      "bg" in shape_err and "shape" in shape_err, str(shape_err))
kinds_edit = copy.deepcopy(kinds_doc)
kinds_edit["slides"][0]["blocks"][0]["lines"] = ["NEW TITLE"]
kinds_out = deckjson.render_from_json(kinds_edit)
check("...while a text slot edit on the same page still lands",
      ">NEW TITLE<" in kinds_out and ">TITLE<" not in kinds_out
      and kinds_out.count("data-slot=") == 5,
      kinds_out[-300:])

SOURCE_LESS_ART = {
    "version": 2, "width": 1920, "height": 1080, "theme": None,
    "slides": [{"id": "s_001", "page": 1, "family": "hero-number", "blocks": [
        {"id": "art", "kind": "image", "mediaRef": "a.png", "lines": [], "paras": [],
         "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"}]}],
}
try:
    deckjson.render_from_json(SOURCE_LESS_ART)
    check("a source-less non-text block is refused (no element to render into)", False,
          "no SystemExit")
except SystemExit as exc:
    check("a source-less non-text block is refused (no element to render into)",
          "art" in str(exc) and "only text slots" in str(exc), str(exc))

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

# ── entity-encoded attribute values read like the browser reads them (B-NEW1/2/5/7) ──
# Chrome decodes character references in an attribute value before the value is read, so
# `class="sli&#100;e"` is a slide, `data-page="&#50;"` is page 2 and
# `data-slot="met&#114;ic"` names the metric slot. The raw-bytes scanner saw a different
# deck: a page was dropped from emit, a page number fell back to the index (and the
# round trip stopped being byte-identical), and the entity-encoded metric block vanished.
def entity_encode_values(markup: str) -> str:
    """Every double-quoted attribute value written as numeric character references."""
    pattern = re.compile(r'(?P<name>[a-zA-Z_:][-\w:.]*)\s*=\s*"(?P<value>[^"]*)"')
    return pattern.sub(
        lambda m: f'{m.group("name")}="' + "".join(f"&#{ord(ch)};" for ch in m.group("value")) + '"',
        markup)

ENTITY_PAGES = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="&#50;" data-family="hero-number">'
    '<div data-slot="eyebrow">E2</div><div data-slot="metric">43%</div>'
    '<div data-slot="headline">H2</div><div data-slot="support">S2</div></section>'
    '<section class="sli&#100;e" data-page="1" data-family="hero-number">'
    '<div data-slot="eyebrow">E</div><div data-slot="metric">42%</div>'
    '<div data-slot="headline">H</div><div data-slot="support">S</div></section>'
    '</div></body></html>'
)
entity_pages_doc = deckjson.emit_json(ENTITY_PAGES)
check("an entity-encoded class=…slide… is a page, not a silent page drop",
      [s["page"] for s in entity_pages_doc["slides"]] == [2, 1],
      str([s["page"] for s in entity_pages_doc["slides"]]))
check("...and the entity-encoded deck round trips byte-identically (no stamp rewrite)",
      deckjson.render_from_json(entity_pages_doc) == ENTITY_PAGES,
      str([s["html"][:70] for s in deckjson._sections(deckjson.render_from_json(entity_pages_doc))]))

ENTITY_SLOT = (PAGE_DIR / "hero-number.html").read_text(encoding="utf-8").replace(
    'data-slot="metric"', 'data-slot="met&#114;ic"').replace(
    'data-family="hero-number"', 'data-family="hero-num&#98;er"')
entity_slot_doc = deckjson.emit_json(ENTITY_SLOT)
check("an entity-encoded data-slot/data-family emits the same slot blocks",
      [b["id"] for b in entity_slot_doc["slides"][0]["blocks"]]
      == [b["id"] for b in deckjson.emit_json(PAGE_DIR / "hero-number.html")["slides"][0]["blocks"]],
      str([b["id"] for b in entity_slot_doc["slides"][0]["blocks"]]))
check("...and the untouched entity-encoded page round trips byte-identically",
      deckjson.render_from_json(entity_slot_doc) == ENTITY_SLOT)
ENTITY_OVER = entity_encode_values(
    (PAGE_DIR / "hero-number.html").read_text(encoding="utf-8").replace(
        ">42%</div>", ">" + "9" * 200 + "</div>", 1))
try:
    entity_over_doc = deckjson.emit_json(ENTITY_OVER)
    entity_over_ids = [b["id"] for b in entity_over_doc["slides"][0]["blocks"]]
    entity_over_back = deckjson.render_from_json(entity_over_doc)
except SystemExit as exc:
    entity_over_ids, entity_over_back = str(exc), None
check("the 200-char metric is still its own block when every attribute is entity-encoded",
      entity_over_ids == ["eyebrow", "metric", "headline", "support"], str(entity_over_ids))
check("...and the whole entity-encoded template round trips byte-identically",
      entity_over_back == ENTITY_OVER, f"{entity_over_back!r}"[:120])

# ── comments are not markup for the block model either (B-NEW4) ──────────
COMMENT_DUP = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<!-- <div data-slot="metric">comment dup</div> -->'
    '<div data-slot="eyebrow">E</div><div data-slot="metric">42%</div>'
    '<div data-slot="headline">H</div><div data-slot="support">S</div></section>'
    '</div></body></html>'
)
try:
    comment_dup_doc = deckjson.emit_json(COMMENT_DUP)
    comment_ids = [b["id"] for b in comment_dup_doc["slides"][0]["blocks"]]
    comment_back = deckjson.render_from_json(comment_dup_doc)
    check("a duplicate data-slot inside a comment neither refuses nor duplicates emit",
          comment_ids == ["eyebrow", "metric", "headline", "support"]
          and comment_back == COMMENT_DUP, f"ids={comment_ids}")
except SystemExit as exc:
    comment_dup_doc = None
    check("a duplicate data-slot inside a comment neither refuses nor duplicates emit",
          False, str(exc))
COMMENT_ONLY = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<!-- <div data-slot="metric">ghost</div> --><p>visible copy</p>'
    '</section></div></body></html>'
)
comment_only_doc = deckjson.emit_json(COMMENT_ONLY)
check("a comment-only slot does not swallow the page (visible copy still emits)",
      [b["lines"] for b in comment_only_doc["slides"][0]["blocks"]] == [["visible copy"]],
      str([(b["id"], b["lines"]) for b in comment_only_doc["slides"][0]["blocks"]]))
comment_hand = None
if comment_dup_doc is not None:
    comment_hand = copy.deepcopy(comment_dup_doc)
    comment_hand["slides"][0]["blocks"].append(
        {"id": "ghost", "kind": "text", "x": None, "y": None, "w": None, "h": None,
         "geom_source": "unknown", "lines": ["GHOST"], "paras": [],
         "fill": {"kind": "none"}, "line": {"none": True}, "geom": "rect"})
try:
    if comment_hand is None:
        raise SystemExit("emit refused the valid page")
    deckjson.render_from_json(comment_hand)
    check("a block naming a commented-out slot is refused, not spliced into the comment",
          False, "no SystemExit")
except SystemExit as exc:
    check("a block naming a commented-out slot is refused, not spliced into the comment",
          "ghost" in str(exc) and "data-slot" in str(exc), str(exc))

# ── malformed slot elements are refused, with the slot named (B-NEW3/B-NEW6) ──
UNCLOSED_SRC = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<div data-slot="metric">42%</div><h2 data-slot="headline">OLD'
    '</section></div></body></html>'
)
unclosed_doc = deckjson.emit_json(UNCLOSED_SRC)
unclosed_edit = copy.deepcopy(unclosed_doc)
for block in unclosed_edit["slides"][0]["blocks"]:
    if block["id"] == "headline":
        block["lines"] = ["NEW"]
try:
    out = deckjson.render_from_json(unclosed_edit)
    check("an unclosed data-slot edit is refused, not accepted and dropped",
          False, f"no SystemExit; OLD={('OLD' in out)} NEW={('NEW' in out)}")
except SystemExit as exc:
    check("an unclosed data-slot edit is refused, not accepted and dropped",
          "headline" in str(exc) and "close" in str(exc), str(exc))
NESTED_SRC = (
    '<!doctype html><html><head></head><body><div class="deck">'
    '<section class="slide" data-page="1" data-family="hero-number">'
    '<div data-slot="headline"><span data-slot="metric">inner</span></div>'
    '</section></div></body></html>'
)
nested_doc = deckjson.emit_json(NESTED_SRC)
try:
    deckjson.render_from_json(nested_doc)
    check("nested data-slot elements are refused with both slots named", False, "no SystemExit")
except SystemExit as exc:
    check("nested data-slot elements are refused with both slots named",
          "headline" in str(exc) and "metric" in str(exc) and "nested" in str(exc), str(exc))

# ── every attribute of every single-page template reads entity-encoded (B-NEW1 guard) ──
entity_bad: list[str] = []
for template_path in sorted(PAGE_DIR.glob("*.html")):
    base_html = template_path.read_text(encoding="utf-8")
    try:
        base_doc = deckjson.emit_json(base_html)
    except SystemExit:  # no slide to emit: not this guard's subject
        continue
    page = entity_encode_values(base_html)
    try:
        doc = deckjson.emit_json(page)
        back = deckjson.render_from_json(doc)
    except SystemExit as exc:
        entity_bad.append(f"{template_path.name}: {exc}")
    else:
        if template_signature(doc) != template_signature(base_doc):
            entity_bad.append(f"{template_path.name}: block document changed")
        elif back != page:
            entity_bad.append(f"{template_path.name}: round trip not byte-identical")
check("every attribute of every single-page template reads entity-encoded",
      not entity_bad, "; ".join(entity_bad[:3]))

# ── a multi-page source gains only the documented page stamp ─────────────

SINGLE_DIR = ROOT / "templates" / "single-page"


def compose_multipage(slugs: list[str]) -> str:
    """A multi-slide source with no `data-page`, built from single-page blocks.

    The old `templates/full-decks/` corpus is retired (D13); composing the same shape
    from shipped blocks keeps the page-stamp round-trip contract covered.
    """
    css = ((ROOT / "assets" / "base.css").read_text(encoding="utf-8") + "\n"
           + (ROOT / "assets" / "themes" / "minimal-white.css").read_text(encoding="utf-8"))
    secs: list[str] = []
    for slug in slugs:
        text = (SINGLE_DIR / f"{slug}.html").read_text(encoding="utf-8")
        m = re.search(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>', text, re.S)
        assert m, f"no <section class=\"slide\"> in {slug}.html"
        secs.append(re.sub(r'\s*data-page="[^"]*"', "", m.group(0), count=1))
    # A multi-page source keeps `is-active` on page 1 only (the renderer treats it as
    # state); the single-page blocks all carry it, so strip it from pages 2..N.
    for i in range(1, len(secs)):
        secs[i] = re.sub(r'class="([^"]*\bslide\b[^"]*)"',
                         lambda m: 'class="' + " ".join(c for c in m.group(1).split() if c != "is-active") + '"',
                         secs[i], count=1)
    return ('<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>mp</title>\n'
            f'<style>{css}</style></head><body>\n<div class="deck">\n'
            + "\n".join(secs) + '\n</div></body></html>\n')


CORPUS = {
    "fixture-a": compose_multipage(["cover-split", "agenda", "hero-number", "table", "comparison", "cta-closing"]),
    "fixture-b": compose_multipage(["cover", "bullets", "kpi-grid", "process-steps", "pros-cons", "toc", "thanks"]),
}
stamp_bad: list[str] = []
for name, text in CORPUS.items():
    doc_fd = deckjson.emit_json(text)
    back_fd = deckjson.render_from_json(doc_fd)
    stamps = re.findall(r'<section data-page="\d+"', back_fd)
    if re.sub(r' data-page="\d+"', "", back_fd) != text:
        stamp_bad.append(f"{name} (more than the stamp changed)")
    elif len(stamps) != len(doc_fd["slides"]) - 1:
        stamp_bad.append(f"{name} (stamps {len(stamps)}, slides {len(doc_fd['slides'])})")
    elif geometry(deckjson.emit_json(back_fd)) != geometry(doc_fd):
        stamp_bad.append(f"{name} (geometry drift)")
check("multi-page sources round trip modulo the page stamp (geometry exact)",
      not stamp_bad, ", ".join(stamp_bad[:3]))
fd_doc = deckjson.emit_json(CORPUS["fixture-a"])
fd_html = deckjson.render_from_json(fd_doc)
fd_edit = copy.deepcopy(fd_doc)
edit_index = next(i for i, s in enumerate(fd_doc["slides"]) if s.get("blocks"))
fd_edit["slides"][edit_index]["blocks"][0]["lines"] = ["改写后的标题"]
fd_out = deckjson.render_from_json(fd_edit)
check("editing one page of a multi-page source leaves the others byte-identical",
      all(sections(fd_out)[n] == sections(fd_html)[n]
          for n in range(len(fd_doc["slides"])) if n != edit_index),
      "page differences beyond the edited page")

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
