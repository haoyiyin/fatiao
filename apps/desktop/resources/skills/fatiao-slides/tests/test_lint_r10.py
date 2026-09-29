#!/usr/bin/env python3
"""Issue #7 R10 acceptance: lint anti-evasion, the font whitelist and the chart rule.

Covers:
  1. the evasion fixture from the issue (violations declared in `<style>` classes)
  2. every shipped single-page template still passes (no regression)
  3. the H6 font whitelist + its metric-compatible suggestion
  4. the H7 hand-drawn chart rule
  5. the inline-style behaviour is unchanged (messages stay byte-identical)

    python tests/test_lint_r10.py
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LINT = ROOT / "scripts" / "lint-deck.py"
CONSTRAINTS = ROOT / "references" / "constraints.md"

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def run(*files: Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(LINT), *[str(f) for f in files]],
                          capture_output=True, text=True)


def screenshot(body: str) -> str:
    return ('<!doctype html><html><head><meta charset="utf-8"></head><body>'
            '<div class="deck">' + body + "</div></body></html>")


tmp = Path(tempfile.mkdtemp(prefix="fatiao-lint-r10-"))

# ── 1. the evasion fixture from issue #7 F08 / R10 ───────────────────────
evasion = tmp / "evasion.html"
evasion.write_text(
    '<!doctype html><html><head><style>\n'
    ".big{font-size:96px;line-height:1.0;min-width:300px}\n"
    ".brand{color:#7aa2f7}\n"
    "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1">'
    '<h1 class="big brand">96px title</h1>'
    "</section></div></body></html>",
    encoding="utf-8",
)
evasion_run = run(evasion)
check("evasion fixture FAILs", evasion_run.returncode == 1, evasion_run.stdout[-200:])
check("evasion fixture reports H3a + H3c + H4",
      all(f"[{rule}]" in evasion_run.stdout for rule in ("H3a", "H3c", "H4")),
      evasion_run.stdout)

json_run = subprocess.run([sys.executable, str(LINT), str(evasion), "--json"],
                          capture_output=True, text=True)
try:
    payload = json.loads(json_run.stdout)
    parsed = True
except Exception as exc:  # noqa: BLE001
    payload = {}
    parsed = False
    print("json parse error:", exc)
check("--json still parses", parsed)
issues = payload.get("files", [{}])[0].get("issues", []) if parsed else []
check("--json reports >=3 issues for the evasion fixture", len(issues) >= 3, str(len(issues)))
check("--json issues keep the documented shape",
      bool(issues) and all(
          {"rule", "severity", "slide", "anchor", "description", "suggested_fix", "fix_class"} <= set(i)
          and {"offset", "excerpt"} <= set(i["anchor"]) for i in issues),
      str(issues[:2]))
check("H3a/H3c/H4 are major",
      all(i["severity"] == "major" for i in issues if i["rule"] in {"H3a", "H3c", "H4"}),
      str(sorted({(i["rule"], i["severity"]) for i in issues})))
check("--json totals still have files/issues/blocker/major/minor",
      {"files", "issues", "blocker", "major", "minor"} <= set(payload.get("totals", {})),
      str(payload.get("totals")))

fix_plan = run(evasion)
check("--fix-plan path is exercised by the plain run too", fix_plan.returncode == 1)

# ── 2. the shipped single-page templates all still pass ──────────────────
templates = sorted((ROOT / "templates" / "single-page").glob("*.html"))
check("the single-page corpus is still 54 templates", len(templates) >= 54, str(len(templates)))
templates_run = run(*templates)
failing = [line for line in templates_run.stdout.split("\n") if line.startswith("FAIL")]
check("all single-page templates pass lint", templates_run.returncode == 0 and not failing,
      "; ".join(failing[:5]))
check("the templates keep the H1-H5 summary untouched", "H6:" not in templates_run.stdout
      and "H7:" not in templates_run.stdout and "(H1-H5 are the only failures" in templates_run.stdout,
      templates_run.stdout[-200:])

# ── 3. H6: font whitelist + suggestion ───────────────────────────────────
font_bad = tmp / "font-bad.html"
font_bad.write_text(
    '<!doctype html><html><head><style>.hero{font-family:\'Lobster\',cursive}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1"><h1 class="hero">x</h1></section></div>'
    "</body></html>",
    encoding="utf-8",
)
font_run = run(font_bad)
check("non-whitelisted font FAILs with rule H6",
      font_run.returncode == 1 and "[H6]" in font_run.stdout, font_run.stdout)
check("H6 names the fix suggestion", '"Lobster"' in font_run.stdout and 'use "' in font_run.stdout,
      font_run.stdout)

font_ok = tmp / "font-ok.html"
font_ok.write_text(
    '<!doctype html><html><head><style>'
    ":root{--font-sans:'Inter','Noto Sans SC',sans-serif}"
    ".hero{font-family:var(--font-sans);font-family:'Playfair Display',serif}"
    "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1"><h1 class="hero">x</h1></section></div>'
    "</body></html>",
    encoding="utf-8",
)
check("shipped families + resolvable var() pass H6", run(font_ok).returncode == 0,
      run(font_ok).stdout[-200:])

font_import = tmp / "font-import.html"
font_import.write_text(
    "<!doctype html><html><head><style>"
    "@import url('https://fonts.googleapis.com/css2?family=Poppins:wght@400&display=swap');"
    "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1"><h1>x</h1></section></div>'
    "</body></html>",
    encoding="utf-8",
)
check("a non-shipped @import is caught too", run(font_import).returncode == 1,
      run(font_import).stdout[-200:])

# ── 4. H7: hand-drawn charts ─────────────────────────────────────────────
chart_bad = tmp / "chart-bad.html"
chart_bad.write_text(
    screenshot(
        '<section class="slide" data-page="1">'
        '<h2 style="font-size:40px;line-height:1.2">Revenue</h2>'
        '<div style="display:flex;align-items:flex-end;gap:12px;height:320px">'
        '<div style="width:40px;height:40px;background:var(--accent)"></div>'
        '<div style="width:40px;height:90px;background:var(--accent)"></div>'
        '<div style="width:40px;height:140px;background:var(--accent)"></div>'
        "</div></section>"),
    encoding="utf-8",
)
chart_run = run(chart_bad)
check("hand-drawn bars FAIL with H7",
      chart_run.returncode == 1 and "[H7]" in chart_run.stdout, chart_run.stdout)

chart_svg = tmp / "chart-svg.html"
chart_svg.write_text(
    screenshot(
        '<section class="slide" data-page="1">'
        '<svg viewBox="0 0 400 200" width="400" height="200" role="img" aria-label="bars">'
        '<rect x="0" y="120" width="40" height="80" fill="var(--accent)"/>'
        '<rect x="60" y="60" width="40" height="140" fill="var(--accent)"/>'
        '<rect x="120" y="20" width="40" height="180" fill="var(--accent)"/>'
        "</svg></section>"),
    encoding="utf-8",
)
check("an inline SVG chart passes H7", run(chart_svg).returncode == 0, run(chart_svg).stdout[-200:])

chart_marked = tmp / "chart-marked.html"
chart_marked.write_text(
    screenshot(
        '<section class="slide" data-page="1">'
        '<div data-chart="bars" style="display:flex;align-items:flex-end">'
        '<div style="height:40px"></div><div style="height:90px"></div><div style="height:140px"></div>'
        "</div></section>"),
    encoding="utf-8",
)
check("an explicit data-chart marker is respected", run(chart_marked).returncode == 0,
      run(chart_marked).stdout[-200:])

chart_table = tmp / "chart-table.html"
chart_table.write_text(
    screenshot(
        '<section class="slide" data-page="1">'
        "<table><tr><td>Q1</td><td>42</td></tr><tr><td>Q2</td><td>58</td></tr></table>"
        '<div style="display:flex;align-items:flex-end">'
        '<div style="height:40px"></div><div style="height:90px"></div><div style="height:140px"></div>'
        "</div></section>"),
    encoding="utf-8",
)
check("bars beside a data table are illustration, not a violation", run(chart_table).returncode == 0,
      run(chart_table).stdout[-200:])
check("the legacy chart-line template still passes (table + illustration bars)",
      run(ROOT / "templates" / "single-page" / "chart-line.html").returncode == 0)

# ── 5. inline-style behaviour is unchanged ───────────────────────────────
inline = tmp / "inline.html"
inline_body = ('<section class="slide" style="position:relative">'
               '<h1 style="font-size:96px;line-height:1.0">x</h1>'
               '<p style="min-width:140px">y</p>'
               '<p style="font-size:60px;letter-spacing:-0.05em">z</p>'
               "</section>")
inline.write_text(screenshot(inline_body), encoding="utf-8")
inline_run = run(inline)
check("inline violations still fail", inline_run.returncode == 1, inline_run.stdout)
check("inline H3a message is byte-identical",
      'font-size:96.0px with line-height:1.0 < 1.15 (style="font-size:96px;line-height:1.0")'
      in inline_run.stdout, inline_run.stdout)
check("inline H3c message is byte-identical",
      'min-width in style="min-width:140px"' in inline_run.stdout, inline_run.stdout)
check("inline H3b message is byte-identical",
      "letter-spacing:-0.05em tighter than -0.04em" in inline_run.stdout, inline_run.stdout)

# a class rule may not override what an inline style already fixed
inline_ok = tmp / "inline-ok.html"
inline_ok.write_text(
    '<!doctype html><html><head><style>.big{font-size:96px;line-height:1.0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1">'
    '<h1 class="big" style="font-size:96px;line-height:1.3">x</h1>'
    "</section></div></body></html>",
    encoding="utf-8",
)
check("inline override beats the class rule (no false H3a)", run(inline_ok).returncode == 0,
      run(inline_ok).stdout[-200:])

# the inlined design system (html-ppt :: banner) is exempt, as before
design_ok = tmp / "design-system.html"
design_ok.write_text(
    '<!doctype html><html><head><style>/* html-ppt :: base.css — reset + shared tokens */'
    ".h2{font-size:54px;line-height:1.1}.h1{font-size:72px;line-height:1.05}"
    "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1"><h2 class="h2">x</h2><h1 class="h1">y</h1>'
    "</section></div></body></html>",
    encoding="utf-8",
)
check("the inlined design system stays exempt", run(design_ok).returncode == 0,
      run(design_ok).stdout[-200:])
design_bad = tmp / "design-system-bad.html"
design_bad.write_text(design_ok.read_text(encoding="utf-8").replace(
    "/* html-ppt :: base.css — reset + shared tokens */", "/* authored css */"), encoding="utf-8")
check("the same rules fail once they are the author's own", run(design_bad).returncode == 1,
      run(design_bad).stdout[-200:])

# ── 6. anti-evasion review (issue #7 R10 re-audit) ───────────────────────

# 6a. H7 must read class-declared sizes, not only inline styles.
chart_class = tmp / "chart-class.html"
chart_class.write_text(
    '<!doctype html><html><head><style>'
    ".bar{width:40px}.b1{height:40px}.b2{height:90px}.b3{height:140px}"
    "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1">'
    '<div id="bars"><div class="bar b1"></div><div class="bar b2"></div><div class="bar b3"></div></div>'
    "</section></div></body></html>",
    encoding="utf-8",
)
chart_class_run = run(chart_class)
check("class-declared bar sizes still FAIL with H7",
      chart_class_run.returncode == 1 and "[H7]" in chart_class_run.stdout, chart_class_run.stdout)

# 6b. H3/H4 must read class attributes in any case and either quote style (HTML rules).
evasion_attrs = ('<!doctype html><html><head><style>'
                 ".big{font-size:96px;line-height:1.0;min-width:300px}.brand{color:#7aa2f7}"
                 '</style></head><body><div class="deck"><section class="slide" data-page="1">'
                 '{tag}>x</h1></section></div></body></html>')
for name, tag in (("single-quoted class", "<h1 class='big brand'"),
                  ("upper-case CLASS", '<h1 CLASS="big brand"')):
    f = tmp / f"evasion-{name.split()[0]}.html"
    f.write_text(evasion_attrs.replace("{tag}", tag), encoding="utf-8")
    r = run(f)
    check(f"{name} still FAILs H3a+H3c+H4",
          r.returncode == 1 and all(f"[{rule}]" in r.stdout for rule in ("H3a", "H3c", "H4")),
          r.stdout)

# 6c. H6 must not read visible slide text as a declaration.
code_sample = tmp / "font-text.html"
code_sample.write_text(
    screenshot(
        '<section class="slide" data-page="1">'
        "<p>In CSS write font-family: Roboto for body text</p>"
        "</section>"),
    encoding="utf-8",
)
check("a `font-family:` code sample in visible text is not an H6 violation",
      run(code_sample).returncode == 0, run(code_sample).stdout[-200:])

# 6d. the `font:` shorthand carries size, line-height and family.
shorthand = tmp / "font-shorthand.html"
shorthand.write_text(
    screenshot('<section class="slide" data-page="1">'
               '<h1 style="font:700 48px/1.0 Lobster">x</h1></section>'),
    encoding="utf-8",
)
shorthand_run = run(shorthand)
check("the font shorthand FAILs H3a and H6",
      shorthand_run.returncode == 1 and "[H3a]" in shorthand_run.stdout
      and "[H6]" in shorthand_run.stdout, shorthand_run.stdout)

# 6e. compound class selectors worn by the element are attributed to it.
compound = tmp / "compound.html"
compound.write_text(
    '<!doctype html><html><head><style>'
    ".big.a{font-size:96px;line-height:1.0;min-width:300px}.brand{color:#7aa2f7}"
    "</style></head><body><div class=\"deck\"><section class=\"slide\" data-page=\"1\">"
    '<h1 class="big a brand">x</h1></section></div></body></html>',
    encoding="utf-8",
)
compound_run = run(compound)
check("a compound selector (.big.a) still FAILs H3a+H3c",
      compound_run.returncode == 1 and all(f"[{rule}]" in compound_run.stdout for rule in ("H3a", "H3c")),
      compound_run.stdout)
check("the compound hit names the selector honestly", '.big.a' in compound_run.stdout,
      compound_run.stdout)

# 6f. inline style attributes are still read (the declaration face of a tag).
svg_font = tmp / "svg-font.html"
svg_font.write_text(
    screenshot('<section class="slide" data-page="1">'
               '<span style="font-family:Lobster">x</span></section>'),
    encoding="utf-8",
)
svg_font_run = run(svg_font)
check("an inline style font-family is still read by H6",
      svg_font_run.returncode == 1 and "[H6]" in svg_font_run.stdout, svg_font_run.stdout)


# ── 7. anti-evasion re-audit (issue #7 R10 verifier findings) ────────────

# 7a. H6 must read only declaration contexts. An attribute value that merely CONTAINS the text
#     `family=…` / `font-family: …` is not a declaration (fixtures from the verifier report).
h6_noise = {
    "anchor-url": '<a href="https://fonts.google.com/specimen/Roboto?family=Roboto">x</a>',
    "meta-content": '<meta name="description" content="Install family=Roboto for the body">x',
    "data-note": '<p data-note="font-family: Lobster is banned">x</p>',
}
for name, body in h6_noise.items():
    f = tmp / f"h6-noise-{name}.html"
    f.write_text(screenshot(f'<section class="slide" data-page="1">{body}</section>'), encoding="utf-8")
    r = run(f)
    check(f"H6 ignores `{name}` (no declaration there)", r.returncode == 0, r.stdout[-200:])

h6_link = tmp / "h6-link.html"
h6_link.write_text(
    '<!doctype html><html><head><link rel="stylesheet" '
    'href="https://fonts.googleapis.com/css2?family=Lobster&display=swap"></head><body>'
    '<div class="deck"><section class="slide" data-page="1">x</section></div></body></html>',
    encoding="utf-8")
check("a stylesheet <link> import is still an H6 source", run(h6_link).returncode == 1,
      run(h6_link).stdout[-200:])

h6_svg = tmp / "h6-svg.html"
h6_svg.write_text(
    screenshot('<section class="slide" data-page="1">'
               '<svg><text font-family="Lobster">x</text></svg></section>'),
    encoding="utf-8")
check("the SVG font-family presentation attribute is read", run(h6_svg).returncode == 1,
      run(h6_svg).stdout[-200:])

# 7b. H3 must not be evadable via id / attribute / pseudo-class selectors.
def class_route(body: str, css: str) -> Path:
    f = tmp / f"route-{abs(hash((body, css))) % 100000}.html"
    f.write_text('<!doctype html><html><head><style>' + css + "</style></head><body>"
                 '<div class="deck">' + body + "</div></body></html>", encoding="utf-8")
    return f

route_fixtures = {
    "id selector": ('<section class="slide" data-page="1"><h1 id="big">x</h1></section>',
                    "#big{font-size:96px;line-height:1.0;min-width:300px}"),
    "attribute selector": ('<section class="slide" data-page="1"><h1 data-big>x</h1></section>',
                           "[data-big]{font-size:96px;line-height:1.0;min-width:300px}"),
    "pseudo-class selector": ('<section class="slide" data-page="1"><h1 class="big">x</h1></section>',
                              ".big:hover{font-size:96px;line-height:1.0;min-width:300px}"),
    "attribute=value selector": ('<section class="slide" data-page="1"><h1 data-big="yes">x</h1></section>',
                                 '[data-big="yes"]{font-size:96px;line-height:1.0;min-width:300px}'),
}
for name, (body, css) in route_fixtures.items():
    r = run(class_route(body, css))
    check(f"H3/H4 catch the {name}",
          r.returncode == 1 and all(f"[{rule}]" in r.stdout for rule in ("H3a", "H3c")), r.stdout)

# 7c. `var(--…)` values and `!important` precedence are resolved, as CSS does.
var_run = run(class_route(
    '<section class="slide" data-page="1"><h1 class="big">x</h1></section>',
    ":root{--fs:96px;--lh:1.0}.big{font-size:var(--fs);line-height:var(--lh)}"))
check("H3a resolves var(--…) declarations", var_run.returncode == 1 and "[H3a]" in var_run.stdout,
      var_run.stdout)

important_run = run(class_route(
    '<section class="slide" data-page="1"><h1 class="big small">x</h1></section>',
    ".big{font-size:96px!important;line-height:1.0}.small{font-size:24px}"))
check("H3a honours !important over later source order",
      important_run.returncode == 1 and "[H3a]" in important_run.stdout, important_run.stdout)

# 7d. H7 also reads spans, min-height bars and bars whose colour/margin differ per bar.
h7_fixtures = {
    "span bars": "".join(f'<span style="height:{h}px"></span>' for h in (40, 90, 140)),
    "min-height bars": "".join(f'<div style="min-height:{h}px"></div>' for h in (40, 90, 140)),
    "per-bar colour": "".join(f'<div style="height:{h}px;background:{c}"></div>'
                              for h, c in ((40, "red"), (90, "green"), (140, "blue"))),
    "per-bar margin": "".join(f'<div style="height:{h}px;margin-left:{m}px"></div>'
                              for h, m in ((40, 1), (90, 2), (140, 3))),
}
for name, bars in h7_fixtures.items():
    f = tmp / f"h7-{name.replace(' ', '-')}.html"
    f.write_text(screenshot(
        f'<section class="slide" data-page="1"><div class="bars">{bars}</div></section>'),
        encoding="utf-8")
    rr = run(f)
    check(f"H7 catches {name}", rr.returncode == 1 and "[H7]" in rr.stdout, rr.stdout)

# ── module-level contract: tables, severities and the docs mirror ────────
spec = importlib.util.spec_from_file_location("lint_deck_r10", LINT)
lint = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(lint)  # type: ignore[union-attr]

check("a compound selector parses to tag+classes",
      lint._simple_class_selector(".big.a") == (None, frozenset({"big", "a"})),
      str(lint._simple_class_selector(".big.a")))
check("descendant / element-only selectors stay out of scope (documented ceiling)",
      lint._simple_class_selector(".hero .caption") is None
      and lint._simple_class_selector("h1") is None
      and lint._simple_class_selector("h1.big") == ("h1", frozenset({"big"})),
      "")
check("the re-audit parser reads id / attribute / pseudo selectors",
      lint._simple_selector("#big") == {"tag": None, "classes": frozenset(),
                                        "ids": frozenset({"big"}), "attrs": ()}
      and lint._simple_selector(".big:hover") == {"tag": None, "classes": frozenset({"big"}),
                                                  "ids": frozenset(), "attrs": ()}
      and lint._simple_selector('[data-big="yes"]') == {"tag": None, "classes": frozenset(),
                                                        "ids": frozenset(),
                                                        "attrs": (("data-big", "=", "yes"),)},
      "")
check("functional pseudo-classes stay a declared ceiling",
      lint._simple_selector(":not(.x)") is None and lint._simple_selector(":root") is None,
      "")
check("!important beats later source order in the merge",
      lint._merged_declarations(["big", "small"], "h1",
                                [{"tag": None, "classes": frozenset({"big"}),
                                  "ids": frozenset(), "attrs": (),
                                  "decls": {"font-size": "96px!important", "line-height": "1.0"},
                                  "order": 1, "selector": ".big"},
                                 {"tag": None, "classes": frozenset({"small"}),
                                  "ids": frozenset(), "attrs": (),
                                  "decls": {"font-size": "24px"}, "order": 2, "selector": ".small"}],
                                {})["font-size"] == ("96px", "class"),
      "")
check("var() resolves against the document's custom properties",
      lint._merged_declarations(["big"], "h1",
                                [{"tag": None, "classes": frozenset({"big"}),
                                  "ids": frozenset(), "attrs": (),
                                  "decls": {"font-size": "var(--fs)", "line-height": "var(--lh)"},
                                  "order": 1, "selector": ".big"}],
                                {}, None, {"--fs": "96px", "--lh": "1.0"})
      == {"font-size": ("96px", "class"), "line-height": ("1.0", "class")},
      "")

check("H6 is a blocker, H7 is major",
      lint.SEVERITY_OF.get("H6") == "blocker" and lint.SEVERITY_OF.get("H7") == "major",
      f"{lint.SEVERITY_OF.get('H6')}/{lint.SEVERITY_OF.get('H7')}")
check("H6/H7 have fix hints and fix classes",
      all(lint.FIX_HINTS.get(r) and lint.FIX_CLASS_OF.get(r) for r in ("H6", "H7")))
check("every family imported by assets/fonts.css is whitelisted",
      all(f in lint.FONT_WHITELIST for f in ("inter", "noto sans sc", "noto serif sc", "jetbrains mono",
                                             "playfair display", "space grotesk", "ibm plex mono",
                                             "archivo black")),
      str(sorted(lint.FONT_WHITELIST)))
check("the theme families shipped by the skill are whitelisted",
      "latin modern roman" in lint.FONT_WHITELIST and "oswald" in lint.FONT_WHITELIST,
      str(sorted(lint.FONT_WHITELIST)))

doc = CONSTRAINTS.read_text(encoding="utf-8").lower()
missing_docs = [name for name in sorted({n for n, kind in lint.FONT_WHITELIST.items()
                                         if kind.startswith("shipped")}) if name not in doc]
check("constraints.md mirrors the shipped font whitelist", not missing_docs, str(missing_docs))
check("constraints.md documents H6 and H7", "h6" in doc and "h7" in doc, "")
check("constraints.md lists the suggestion table entries",
      all(name in doc for name in ("roboto", "oswald", "lobster", "fira code")), "")
check("constraints.md documents the declared selector ceiling",
      all(term in doc for term in ("compound", "element-only", "descendant")), "")

print()
if failures:
    print(f"test_lint_r10: {failures} failure(s)")
    sys.exit(1)
print("test_lint_r10: OK")
