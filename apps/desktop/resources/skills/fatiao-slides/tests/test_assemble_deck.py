#!/usr/bin/env python3
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "scripts" / "assemble_deck.py"

failures = 0

def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")

_top_tmp = tempfile.mkdtemp(prefix="fatiao-assemble-top-")
out = subprocess.run(
    [sys.executable, str(SCRIPT), "--theme", "tokyo-night"],
    capture_output=True,
    text=True,
    encoding="utf-8",
    errors="strict",
    check=True,
    cwd=_top_tmp,
)
html = out.stdout
check("has data-page", 'data-page="1"' in html and 'data-page="2"' in html)
check("has script (runtime)", "<script" in html.lower(), "no <script> found")
check("inline style", "<style>" in html)
check("1920 canvas", "1920px" in html)
check("1080 canvas", "1080px" in html)
check("theme token", "--bg:" in html and "#1a1b26" in html)
check("has fonts.googleapis OR @import", "fonts.googleapis" in html or "@import" in html)
check("class slide kept", 'class="slide' in html)
# NOT 1280-forced slide box: old override had width:1280px;height:720px on .slide
check("NOT 1280-forced slide box", "width:1280px" not in html and "1280px" not in html or "1920px" in html and "width:1280px" not in html, "found 1280px slide override")
# stricter: ensure no FATIAO 1280 override remains
import re
has_old_override = bool(re.search(r"\.slide[^{]*\{[^}]*1280px", html))
check("NOT 1280-forced (regex)", not has_old_override, "old .slide 1280px override still present")

# Inlining guard: a literal `</script>` inside the vendor runtime used to end the script element
# early, so the rest of runtime.js was parsed as MARKUP (no slide became .is-active).
import re as _re
stripped = _re.sub(r"<script[\s\S]*?</script>", "", html, flags=_re.I)
check("runtime stayed inside the script", "html-ppt :: runtime" in html and "initCanvasFit" not in stripped,
      "runtime text leaked out of <script> (unescaped </script>?)")
check("runtime carries no key handling",
      "keydown" not in html.split("<script", 1)[-1] and "notes-overlay" not in html.split("<script", 1)[-1],
      "key-driven runtime code found in the inlined script")
check("exactly one real script block", html.lower().count("</script") == 1, f"expected 1 (runtime only), got {html.lower().count('</script')}")
# runtime no longer contains a literal </script to escape; vacuously true when neither source had it
_runtime_has_close = False
for _p in [HERE.parent / "assets" / "runtime.js"]:
    try:
        _runtime_has_close = _runtime_has_close or ("</script" in _p.read_text(encoding="utf-8", errors="ignore"))
    except FileNotFoundError:
        pass
check("inline </script> escaped", ("<\\/script" in html) or (not _runtime_has_close), "runtime.js was inlined without escaping </script")
check("runtime completes", "fromHash" in html and html.rstrip().endswith("</html>"), "runtime tail missing - script was truncated")

# H5: the pages must live in a .deck canvas. Without it the measure basis falls back to document.body, so a
# scroll-flow deck (min-height:100vh pages) emits blocks at 1/N height and the PPTX prints text on itself.
import subprocess as _sp, tempfile as _tf, os as _os
LINT = HERE.parent / "scripts" / "lint-deck.py"
with _tf.TemporaryDirectory() as _td:
    _ok = Path(_td) / "with-canvas.html"
    _ok.write_text('<html><body><div class="deck"><section class="slide" style="color:var(--text-1)">ok</section></div></body></html>', encoding="utf-8")
    _bad = Path(_td) / "flow.html"
    _bad.write_text('<html><body><section class="slide" style="min-height:100vh">no canvas</section></body></html>', encoding="utf-8")
    _a = _sp.run([sys.executable, str(LINT), str(_ok)], capture_output=True, text=True,
                 encoding="utf-8", errors="replace")
    _b = _sp.run([sys.executable, str(LINT), str(_bad)], capture_output=True, text=True,
                 encoding="utf-8", errors="replace")
    check("H5 passes a .deck deck", _a.returncode == 0 and "H5: 0" in _a.stdout, _a.stdout[-160:])
    check("H5 fails a canvas-less flow deck", _b.returncode == 1 and "H5" in _b.stdout and "no .deck canvas" in _b.stdout,
          _b.stdout[-200:])

# (L1) The style-picker previews are retired: no `--style-slots`, no `cover-*.html`. The
# theme choice is now one uniform random draw, stateless: consecutive scaffolds in one folder
# must draw from the catalog and must not remember a theme. That is asserted here.
sys.path.insert(0, str(HERE.parent / "scripts"))
import assemble_deck as _asm  # noqa: E402

_names = set(_asm.theme_names())
_REMOVED_FLAG = "--" + "audi" + "ence"
check("the removed selector flag is rejected (argparse)",
      _sp.run([sys.executable, str(SCRIPT), _REMOVED_FLAG, "exec",
               "--out", str(Path(_tf.gettempdir()) / "rejected.html")],
              capture_output=True, text=True, encoding="utf-8", errors="replace").returncode != 0)

with _tf.TemporaryDirectory() as _td3:
    _picked = []
    for _i in (1, 2, 3):
        _r = _sp.run([sys.executable, str(SCRIPT),
                      "--out", str(Path(_td3) / f"deck{_i}.html")],
                     capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=_td3)
        _m = re.search(r"theme=([a-z0-9-]+)", _r.stderr)
        check(f"scaffold run {_i} exits 0 and names a theme", _r.returncode == 0 and _m is not None, _r.stderr[-200:])
        _picked.append(_m.group(1) if _m else "")
    check("every picked theme is in theme_names()",
          all(t in _names for t in _picked), f"{_picked} not all in catalog")
    check(".deck-style.json was written in the cwd", (Path(_td3) / ".deck-style.json").is_file())
    _state = json.loads((Path(_td3) / ".deck-style.json").read_text(encoding="utf-8"))
    check(".deck-style.json carries no 'recent' key", "recent" not in _state, json.dumps(_state)[:160])
    check("no user-level theme memory file is written",
          not (Path(_td3) / "agent" / ("deck-style-" + "memory.json")).exists())

    # A corrupt state file must not break a build (read failure -> no history).
    (Path(_td3) / ".deck-style.json").write_text("{not json", encoding="utf-8")
    _corrupt = _sp.run([sys.executable, str(SCRIPT),
                        "--out", str(Path(_td3) / "corrupt.html")],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=_td3)
    check("a corrupt .deck-style.json still scaffolds (exit 0)",
          _corrupt.returncode == 0 and Path(_td3, "corrupt.html").is_file(), _corrupt.stderr[-200:])

    # An unwritable state file (a directory where the file goes) must not break a build either.
    (Path(_td3) / ".deck-style.json").unlink()
    (Path(_td3) / ".deck-style.json").mkdir()
    _unwritable = _sp.run([sys.executable, str(SCRIPT),
                           "--out", str(Path(_td3) / "dir.html")],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=_td3)
    check("an unwritable .deck-style.json still scaffolds (exit 0)",
          _unwritable.returncode == 0 and Path(_td3, "dir.html").is_file(), _unwritable.stderr[-200:])

# --layout is the single-page path and must not plan (no `.deck-style.json`).
with _tf.TemporaryDirectory() as _td4:
    _lay = _sp.run([sys.executable, str(SCRIPT), "--layout", "hero-number",
                    "--out", str(Path(_td4) / "one.html")],
                   capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=_td4)
    check("--layout writes a single page",
          _lay.returncode == 0 and (Path(_td4) / "one.html").is_file(), _lay.stderr[-200:])
    check("--layout does not plan (no .deck-style.json written)",
          not (Path(_td4) / ".deck-style.json").exists())



# Motion is deliberately absent: animation CSS cannot be exported (the PDF is one screenshot per page,
# the PPTX is a static picture per figure), so the assembler inlines neither animations.css nor the
# canvas FX runtime, and no template may carry animation markup.
check("no animations.css in output", "animations.css" not in html, "animations.css was inlined")
check("no fx-runtime in output", "fx-runtime" not in html, "the canvas FX runtime was inlined")
# Markup-scoped: the inlined runtime keeps inert handling for a class of markup that no longer ships
# (without animation CSS nothing can move), but the deck BODY must carry no animation attributes or
# classes - that is what the author would see animate in the editor.
_body = html.split("<script", 1)[0]
check("no animation markup in the deck body", "data-anim" not in _body and "anim-" not in _body,
      "animation attributes or classes found in the deck body")
_anim_offenders = []
for _p in sorted((HERE.parent / "templates").rglob("*.html")):
    _src = _p.read_text(encoding="utf-8", errors="ignore")
    _markup = _src.split("<script", 1)[0]
    if "data-anim" in _markup or "animations.css" in _src or "fx-runtime" in _src:
        _anim_offenders.append(_p.name)
check("no template carries animation markup", not _anim_offenders, f"offenders: {_anim_offenders[:6]}")
check("animation assets are gone", not (HERE.parent / "assets" / "animations").exists()
      and not (HERE.parent / "references" / "animations.md").exists(),
      "assets/animations or references/animations.md still present")

themes = subprocess.run(
    [sys.executable, str(SCRIPT), "--list-themes"],
    capture_output=True,
    text=True,
    encoding="utf-8",
    errors="replace",
    check=True,
).stdout.split()
check("at least 50 themes (L2 catalog expansion)", len(themes) >= 50, str(len(themes)))
check("tokyo-night listed", "tokyo-night" in themes)
for _t in ("poster-acid", "grotesk-bone", "noir-brass"):
    check(f"bold theme {_t} listed", _t in themes, str(themes[:6]))

# Negative checks: FATIAO_OVERRIDE must not break runtime .slide layout
# base.css legitimately has @media print and body.single overrides;
# exclude any @media print block from the check.
def _strip_media_print(s: str) -> str:
    out = []
    i = 0
    while True:
        idx = s.find("@media print", i)
        if idx == -1:
            out.append(s[i:])
            break
        out.append(s[i:idx])
        brace = s.find("{", idx)
        if brace == -1:
            break
        depth = 1
        j = brace + 1
        while j < len(s) and depth > 0:
            if s[j] == "{":
                depth += 1
            elif s[j] == "}":
                depth -= 1
            j += 1
        i = j
    return "".join(out)
html_no_print = _strip_media_print(html)
html_core = re.sub(r"body\.single[^{]*\{[^}]*\}", "", html_no_print)
has_pos_relative_slide = bool(re.search(r"(?:section\[data-page\]|\.slide)\s*\{[^}]*position\s*:\s*relative", html_core))
check("NOT position:relative on .slide/section[data-page]", not has_pos_relative_slide, "found position:relative override on .slide or section[data-page]")
has_transform_none_slide = bool(re.search(r"\.slide\s*\{[^}]*transform\s*:\s*none", html_core))
check("NOT transform:none on .slide", not has_transform_none_slide, "found transform:none on .slide")
has_40px_margin_slide = bool(re.search(r"(?:\.slide|section\[data-page\])\s*\{[^}]*margin[^;]*40px", html_core))
check("NOT 40px bottom margin on .slide", not has_40px_margin_slide, "found 40px margin override on .slide/section[data-page]")

# --layout / --list-layouts (37 families)
import tempfile
with tempfile.TemporaryDirectory() as _tmpdir:
    _out = Path(_tmpdir) / "one.html"
    one = subprocess.run([sys.executable, str(SCRIPT), "--layout", "hero-number", "--theme", "tokyo-night", "--out", str(_out)], capture_output=True, text=True, encoding="utf-8", errors="replace", check=True)
    check("--layout hero-number writes file", _out.is_file(), _out.stat if hasattr(_out, 'stat') else "")
    one_html = _out.read_text(encoding="utf-8")
    import re as _re2
    # Count real section elements, not the CSS comment that mentions '<section class="slide'
    _clean = _re2.sub(r"<style[\s\S]*?</style>", "", one_html, flags=_re2.I)
    _clean = _re2.sub(r"<script[\s\S]*?</script>", "", _clean, flags=_re2.I)
    _clean = _re2.sub(r"<!--[\s\S]*?-->", "", _clean)
    _sections = len(_re2.findall(r'<section\b[^>]*\bclass="[^"]*\bslide\b', _clean))
    check("--layout has single slide data-page=1", 'data-page="1"' in one_html and _sections == 1, f"sections={_sections}")
    check("--layout hero-number markup", "42%" in one_html or "CORE METRIC" in one_html, "hero-number body missing")
    # starter two-page must still be byte-identical to default (no layout flag): compare structure markers, not exact bytes after this patch (pool check done externally)
    default_html = html
    check("--layout produces deck wrapper", '<div class="deck">' in one_html, "no deck wrapper")

layouts = subprocess.run([sys.executable, str(SCRIPT), "--list-layouts"], capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout.split()
for _need in ["cover-split", "hero-number", "dual-compare", "asym-2-1", "bleed-image", "quote-large", "steps-vertical", "timeline-h", "compare-weighted", "terminal", "table-sparse", "mosaic", "roadmap", "cta-closing", "flow-pipeline", "section-break",
              "chart-bars", "chart-trend", "matrix-2x2", "stack-layers"]:
    check(f"layout listed {_need}", _need in layouts, str(layouts[:5]))

# L5 narrative families: each ships a single-page template (and a slot contract, checked in
# tests/test_slotfit.py). `deck.py layouts` lists composition families first and the rest
# after, so presence in the full list is the seam that matters here.
L5_FAMILIES = ["agenda", "kpi-row", "funnel", "pyramid", "quote-portrait",
               "timeline-vertical", "code-diff"]
for _need in L5_FAMILIES:
    check(f"L5 layout listed {_need}", _need in layouts, str(layouts[-8:])
          if len(layouts) >= 8 else str(layouts))
    check(f"L5 layout {_need} has a single-page template",
          (HERE.parent / "templates" / "single-page" / f"{_need}.html").is_file())
    check(f"L5 layout {_need} has a slot contract",
          (HERE.parent / "templates" / "slots" / f"{_need}.json").is_file())

# ── Composition contract: the starter must already be a VARIED deck ──
# History: the starter opened cover + a 3-equal-card grid, and agents cloned that grid onto every
# remaining page, so decks came out monotonous even though the family catalog was right there.
# These assertions pin the fix. The provenance check also means editing a family template can never
# silently desync the starter from it.
FAMILIES = ["cover-split", "hero-number", "dual-compare", "asym-2-1", "bleed-image", "quote-large",
               "steps-vertical", "timeline-h", "compare-weighted", "terminal", "table-sparse", "mosaic",
               "roadmap", "cta-closing", "flow-pipeline", "section-break",
               "chart-bars", "chart-trend", "matrix-2x2", "stack-layers",
               "agenda", "kpi-row", "funnel", "pyramid", "quote-portrait", "timeline-vertical", "code-diff"]

def _strip_blocks(src: str) -> str:
    src = re.sub(r"<style[\s\S]*?</style>", "", src, flags=re.I)
    src = re.sub(r"<script[\s\S]*?</script>", "", src, flags=re.I)
    return re.sub(r"<!--[\s\S]*?-->", "", src)

def _pages(src: str) -> list:
    return re.findall(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>',
                      _strip_blocks(src), re.S | re.I)

def _inner(src: str) -> str:
    m = re.search(r"<section\b[^>]*>(.*?)</section>", src, re.S | re.I)
    return m.group(1) if m else src

def _text(s: str) -> str:
    return re.sub(r"\s+", "", re.sub(r"<[^>]+>", "", s))

def _family_text(slug: str) -> str:
    tpl = HERE.parent / "templates" / "single-page" / f"{slug}.html"
    return _text(_inner(tpl.read_text(encoding="utf-8")))

_pages_list = _pages(html)
check("starter ships a multi-page deck (>=5)", len(_pages_list) >= 5, f"{len(_pages_list)} pages")
check("starter: only page 1 is .is-active pre-runtime",
      sum("is-active" in p.split(">")[0] for p in _pages_list) == 1,
      f"{sum('is-active' in p.split('>')[0] for p in _pages_list)} active pages")
check("starter: data-page runs 1..N in order",
      [int(x) for x in re.findall(r'data-page="(\d+)"', _strip_blocks(html))[:len(_pages_list)]]
      == list(range(1, len(_pages_list) + 1)))
check("starter: page 2 is not an equal-card grid",
      'class="grid g' not in _pages_list[1], "page 2 regressed to the equal-card grid")

_seen = re.findall(r'data-family="([a-z0-9-]+)"', _strip_blocks(html))
check("starter: every page names exactly one family",
      len(_seen) == len(_pages_list), f"{len(_seen)} families vs {len(_pages_list)} pages")
_mismatched = [s for s, p in zip(_seen, _pages_list) if _text(_inner(p)) not in _family_text(s)]
check("starter: every page's text matches its data-family template",
      not _mismatched, str(_mismatched[:4]))
check("starter: every planned family is in the catalog",
      all(s in _asm.FAMILIES for s in _seen), str([s for s in _seen if s not in _asm.FAMILIES]))
check("starter: no family repeated", len(_seen) == len(set(_seen)), str(_seen))
check("starter: spans >= 5 distinct families", len(set(_seen)) >= 5, str(_seen))


# B2: a graphic family is only useful if the figure can travel. Inline SVG + aria-label is the
# contract (the label becomes the picture's alt text in the PPTX); <canvas> cannot travel at all.
for _slug in ["chart-bars", "chart-trend", "matrix-2x2", "stack-layers"]:
  _src = (HERE.parent / "templates" / "single-page" / f"{_slug}.html").read_text(encoding="utf-8")
  _body = _src[_src.index('<section'):_src.index('</section>')]
  _body = re.sub(r"<!--[\s\S]*?-->", "", _body)   # a comment is not markup
  check(f"{_slug} draws with inline svg", "<svg" in _body, "a graphic family with no <svg>")
  check(f"{_slug} has a viewBox", "viewBox=" in _body, "no viewBox: the figure cannot scale")
  check(f"{_slug} declares width and height", 'width="' in _body and 'height="' in _body, "measured box would be wrong")
  check(f"{_slug} labels the figure for alt text", 'role="img"' in _body and 'aria-label="' in _body, "no aria-label")
  check(f"{_slug} uses no canvas", "<canvas" not in _body, "canvas cannot travel into the pptx")
  check(f"{_slug} uses tokens instead of raw hex", not re.search(r'#[0-9a-fA-F]{3,8}\b', _body), "raw hex in slide markup")

print("OK — assemble_deck" if failures == 0 else f"FAILED {failures}")
sys.exit(1 if failures else 0)
