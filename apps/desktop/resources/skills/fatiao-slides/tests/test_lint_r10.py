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

import atexit
import importlib.util
import json
import shutil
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
                          capture_output=True, text=True, encoding="utf-8", errors="replace")


def screenshot(body: str) -> str:
    return ('<!doctype html><html><head><meta charset="utf-8"></head><body>'
            '<div class="deck">' + body + "</div></body></html>")


# Deliberately NOT the `fatiao-` prefix: `scripts/run-selfchecks.mjs` deletes every `fatiao-*`
# dir in TMPDIR that appeared during its own run, so a sibling selfcheck run wipes this fixture
# dir mid-test (observed flakiness) even though nothing here is stale. Clean up ourselves instead.
tmp = Path(tempfile.mkdtemp(prefix="lint-r10-"))
atexit.register(shutil.rmtree, tmp, True)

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
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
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

# ── 8. R10 verifier counter-examples (specificity, functionals, units, H6/H7 FPs) ──

def deck_html(body: str, css: str = "", head: str = "") -> str:
    return (f'<!doctype html><html><head>{head}<style>{css}</style></head><body>'
            f'<div class="deck">{body}</div></body></html>')


def deck(body: str, css: str = "", head: str = "") -> Path:
    f = tmp / f"v-{abs(hash((body, css, head))) % 100000}.html"
    f.write_text(deck_html(body, css, head), encoding="utf-8")
    return f


S8 = '<section class="slide" data-page="1">'

# 8a. specificity: an id / compound rule beats a later class rule, not the other way round.
specificity_cases = {
    "id beats a later class":
        '#big{font-size:96px;line-height:1.0;min-width:300px}.big{font-size:24px;line-height:1.4;min-width:0}',
    "compound beats a later class":
        '.a.b{font-size:96px;line-height:1.0;min-width:300px}.c{font-size:24px;line-height:1.4;min-width:0}',
    "the violation declared later":
        '.big{font-size:24px;line-height:1.4;min-width:0}#big{font-size:96px;line-height:1.0;min-width:300px}',
}
for name, css in specificity_cases.items():
    r = run(deck(S8 + '<h1 id="big" class="a b c big">x</h1></section>', css))
    check(f"H3a/H3c catch {name}", r.returncode == 1
          and "[H3a]" in r.stdout and "[H3c]" in r.stdout, r.stdout)
id_ls = run(deck(S8 + '<h1 id="big" class="big">x</h1></section>',
                 '#big{letter-spacing:-0.2em;font-size:96px}.big{letter-spacing:0;font-size:24px}'))
check("H3b honours id specificity over a later class rule",
      id_ls.returncode == 1 and "[H3b]" in id_ls.stdout, id_ls.stdout)

# 8b. functional pseudo-classes that are statically equivalent to the plain class.
for name, css in (
    (":is(.big)", ":is(.big){font-size:96px;line-height:1.0;min-width:300px}"),
    (":where(.big)", ":where(.big){font-size:96px;line-height:1.0;min-width:300px}"),
    (":not(.nope).big", ":not(.nope).big{font-size:96px;line-height:1.0;min-width:300px}"),
    (".big::before", ".big::before{font-size:96px;line-height:1.0;min-width:300px}"),
):
    r = run(deck(S8 + '<h1 class="big">x</h1></section>', css))
    check(f"H3/H4 catch the functional pseudo-class {name}",
          r.returncode == 1 and "[H3a]" in r.stdout and "[H3c]" in r.stdout, r.stdout)

# 8c. font sizes written in rem / pt (and the font shorthand with rem).
for name, body_markup, css in (
    ("4rem inline", '<h1 style="font-size:4rem;line-height:1.0">x</h1>', ""),
    ("4rem class", '<h1 class="big">x</h1>', ".big{font-size:4rem;line-height:1.0}"),
    ("48pt class", '<h1 class="big">x</h1>', ".big{font-size:48pt;line-height:1.0}"),
    ("font shorthand 3rem", '<h1 style="font:700 3rem/1.0 Inter">x</h1>', ""),
):
    r = run(deck(S8 + body_markup + "</section>", css))
    check(f"H3a converts {name}", r.returncode == 1 and "[H3a]" in r.stdout, r.stdout)
rem_ls = run(deck(S8 + '<h1 class="big">x</h1></section>',
                  ".big{font-size:3rem;letter-spacing:-0.2em}"))
check("H3b reads a tight letter-spacing beside a rem size",
      rem_ls.returncode == 1 and "[H3b]" in rem_ls.stdout, rem_ls.stdout)

# 8d. element-only rules match the element they apply to (no class/id needed to hide).
element_only = run(deck(S8 + "<h1>x</h1></section>",
                        "h1{font-size:96px;line-height:1.0;min-width:300px;color:#7aa2f7}"))
check("an element-only rule is attributed to the element it matches",
      element_only.returncode == 1
      and all(f"[{rule}]" in element_only.stdout for rule in ("H3a", "H3c", "H4")),
      element_only.stdout)

# 8e. H7 reads heights declared through selector shapes the class reader used to skip.
h7_shapes = {
    "nth-child bars": (
        '.bar:nth-child(1){height:40px}.bar:nth-child(2){height:90px}.bar:nth-child(3){height:140px}',
        '<div class="bars"><div class="bar"></div><div class="bar"></div><div class="bar"></div></div>'),
    "child-combinator bars": (
        '.bars > .bar:nth-child(1){height:40px}.bars > .bar:nth-child(2){height:90px}'
        '.bars > .bar:nth-child(3){height:140px}',
        '<div class="bars"><div class="bar"></div><div class="bar"></div><div class="bar"></div></div>'),
    "nth-of-type bars": (
        '.bars div:nth-of-type(1){height:40px}.bars div:nth-of-type(2){height:90px}'
        '.bars div:nth-of-type(3){height:140px}',
        '<div class="bars"><div class="bar"></div><div class="bar"></div><div class="bar"></div></div>'),
    "wrapped bars": (
        "",
        '<div class="bars"><div class="w"><div class="bar" style="height:40px"></div></div>'
        '<div class="w"><div class="bar" style="height:90px"></div></div>'
        '<div class="w"><div class="bar" style="height:140px"></div></div></div>'),
    "wrapper-carried bars": (
        "",
        '<div class="bars"><div class="w" style="height:40px"><div class="bar"></div></div>'
        '<div class="w" style="height:90px"><div class="bar"></div></div>'
        '<div class="w" style="height:140px"><div class="bar"></div></div></div>'),
}
for name, (css, markup) in h7_shapes.items():
    r = run(deck(S8 + markup + "</section>", css))
    check(f"H7 catches {name}", r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

# 8f. H6 false positives: non-stylesheet <link>s and HTML-entity escaped style attributes.
favicon = run(deck(S8 + "x</section>", "",
                   head='<link rel="icon" href="https://example.com/favicon.ico?family=Roboto">'))
check("a rel=icon link is not a stylesheet import", favicon.returncode == 0, favicon.stdout)
preload = run(deck(S8 + "x</section>", "",
                   head='<link rel="preload" as="image" href="https://example.com/i.png?family=Roboto">'))
check("a rel=preload link is not a stylesheet import", preload.returncode == 0, preload.stdout)
entity_ok = run(deck(S8 + '<h1 style="font-family:&quot;Inter&quot;">x</h1></section>'))
check("an HTML-entity escaped shipped family passes H6", entity_ok.returncode == 0, entity_ok.stdout)
entity_bad = run(deck(S8 + '<h1 style="font-family:&quot;Lobster&quot;">x</h1></section>'))
check("an HTML-entity escaped unshipped family fails H6 with the real name",
      entity_bad.returncode == 1 and '\"Lobster\"' in entity_bad.stdout, entity_bad.stdout)

# 8g. H7 false positive: a 3-card row with a taller featured card is not a chart.
cards = run(deck(
    S8 + '<div style="display:flex"><div class="card feat" style="min-height:280px">a</div>'
         '<div class="card" style="min-height:200px">b</div>'
         '<div class="card" style="min-height:200px">c</div></div></section>'))
check("a 3-card row with a taller featured card is not an H7 chart", cards.returncode == 0,
      cards.stdout)

# 8h. declared ceilings stay ceilings: H3/H4 do not attribute descendant/child chains
# (the shipped templates style covers/captions through them), H7 does resolve its chains (8e).
chain = run(deck(S8 + '<div class="hero"><h1>x</h1></div></section>',
                 ".hero h1{font-size:84px;line-height:1.0}"))
check("H3 leaves descendant/child chains to the author (documented ceiling)",
      chain.returncode == 0, chain.stdout)
em_size = run(deck(S8 + '<h1 style="font-size:3em;line-height:1.0">x</h1></section>'))
check("H3 leaves em/%/vw font sizes to the author (documented ceiling)",
      em_size.returncode == 0, em_size.stdout)

# ── 9. R10 second re-audit counter-examples (repair round 2) ─────────────

def write_html(markup: str) -> Path:
    f = tmp / f"raw-{abs(hash(markup)) % 100000}.html"
    f.write_text(markup, encoding="utf-8")
    return f

# 9a. H7: a non-bar sibling must not suppress the rule.
for name, extra in (
    ("an axis label", '<span class="axis">Q1</span>'),
    ("a caption paragraph", "<p>Revenue</p>"),
    ("a heading and a legend", '<h3>Rev</h3><div class="legend">x</div>'),
):
    r = run(deck(S8 + '<div class="chart"><div style="height:40px"></div>'
                       '<div style="height:90px"></div><div style="height:140px"></div>'
                 + extra + "</div></section>"))
    check(f"H7 fires although the figure has {name}",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

# 9b. H7: per-bar decoration is not a shape difference (each bar used to become its own group).
for spec in ("opacity:1|opacity:.8|opacity:.6",
             "border-radius:2px|border-radius:6px|border-radius:10px",
             "animation-delay:0s|animation-delay:.1s|animation-delay:.2s",
             "transition:all .1s|transition:all .2s|transition:all .3s",
             "border-top:1px solid red|border-top:2px solid red|border-top:3px solid red",
             "transform:scaleY(1)|transform:scaleY(.5)|transform:scaleY(.8)",
             "--i:1|--i:2|--i:3"):
    values = spec.split("|")
    bars = "".join(f'<div style="height:{h}px;{v}"></div>'
                    for h, v in zip((40, 90, 140), values))
    r = run(deck(S8 + f'<div class="chart">{bars}</div></section>'))
    check(f"H7 is not split by per-bar {spec.split(':', 1)[0]}",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

# 9c. H7 chains may name the enclosing canvas / body: the ancestors live outside the <section>.
def chain_deck(css: str) -> Path:
    f = tmp / f"chain-{abs(hash(css)) % 100000}.html"
    f.write_text(
        "<!doctype html><html><head><style>" + css + "</style></head><body>"
        '<div class="deck"><section class="slide" data-page="1">'
        '<div class="chart"><div class="b1"></div><div class="b2"></div>'
        '<div class="b3"></div></div></section></div></body></html>',
        encoding="utf-8")
    return f

for name, css in (
    (".deck .b1/.b2/.b3",
     ".deck .b1{height:40px}.deck .b2{height:90px}.deck .b3{height:140px}"),
    ("body .chart > .b1/.b2/.b3",
     "body .chart > .b1{height:40px}body .chart > .b2{height:90px}body .chart > .b3{height:140px}"),
):
    r = run(chain_deck(css))
    check(f"H7 resolves a chain through the enclosing canvas ({name})",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

nth_chain = "body .chart > .bar:nth-child(1){height:40px}body .chart > .bar:nth-child(2){height:90px}" \
            "body .chart > .bar:nth-child(3){height:140px}"
nth_file = tmp / f"chain-nth-{abs(hash(nth_chain)) % 100000}.html"
nth_file.write_text(
    "<!doctype html><html><head><style>" + nth_chain + "</style></head><body>"
    '<div class="deck"><section class="slide" data-page="1">'
    '<div class="chart"><div class="bar"></div><div class="bar"></div>'
    '<div class="bar"></div></div></section></div></body></html>',
    encoding="utf-8")
r = run(nth_file)
check("H7 resolves a chain through the enclosing canvas (body .chart > .bar:nth-child(n))",
      r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

# 9c-bis. A meter list interleaves each bar with its legend row: no adjacent run, no H7.
meter = deck(S8 + '<div class="col">'
                  '<div class="leg">A</div><div style="height:14px">'
                  '<div style="width:55%;height:100%"></div></div>'
                  '<div class="leg">B</div><div style="height:14px">'
                  '<div style="width:18%;height:100%"></div></div>'
                  '<div class="leg">C</div><div style="height:14px">'
                  '<div style="width:8%;height:100%"></div></div></div></section>')
check("a meter list whose bars are interleaved with label rows is not an H7 chart",
      run(meter).returncode == 0, run(meter).stdout)

# 9d. The slide section itself is read in every HTML spelling; the canvas check follows.
for name, attrs in (
    ("double quoted", 'class="slide"'),
    ("single quoted", "class='slide'"),
    ("spaced equals", 'class = "slide"'),
    ("unquoted", "class=slide"),
):
    r = run(write_html('<!doctype html><html><head></head><body><div class="deck"><section '
                       + attrs + '>'
                       '<div style="font-size:96px;line-height:1.0">x</div></section></div>'
                       '</body></html>'))
    check(f"H3a fires with a {name} slide section",
          r.returncode == 1 and "[H3a]" in r.stdout, r.stdout)
quoted_ok = run(write_html("<!doctype html><html><head></head><body><div class='deck'>"
                          "<section class='slide'><p>x</p></section></div></body></html>"))
check("H5 does not fire when canvas and section use single quotes",
      quoted_ok.returncode == 0, quoted_ok.stdout)
quoted_h5 = run(write_html("<!doctype html><html><head></head><body>"
                          "<section class='slide'><p>x</p></section></body></html>"))
check("H5 still fires for a quoted slide with no canvas",
      quoted_h5.returncode == 1 and "[H5]" in quoted_h5.stdout, quoted_h5.stdout)

# 9e. A var() fallback literal counts even when the document declares no custom properties.
var_fallback = run(deck(S8 + '<h1 style="font-size:var(--x, 96px);line-height:1.0">x</h1></section>'))
check("H3a resolves the var() fallback literal with no custom properties declared",
      var_fallback.returncode == 1 and "[H3a]" in var_fallback.stdout, var_fallback.stdout)
var_none = run(deck(S8 + '<h1 style="font-size:var(--x);line-height:1.0">x</h1></section>'))
check("an unresolvable var() without a fallback is still not guessed",
      var_none.returncode == 0, var_none.stdout)
mw_var = run(deck(S8 + '<h1 style="min-width:var(--w, 300px)">x</h1></section>'))
check("H3c resolves the var() fallback literal in min-width with no custom properties",
      mw_var.returncode == 1 and "[H3c]" in mw_var.stdout, mw_var.stdout)
mw_var_zero = run(deck(S8 + '<h1 style="min-width:var(--w, 0)">x</h1></section>'))
check("a zero var() fallback is the allowed min-width",
      mw_var_zero.returncode == 0, mw_var_zero.stdout)
mw_var_class = run(deck(S8 + '<h1 class="mw">x</h1></section>',
                        ".mw{min-width:var(--w, 300px)}"))
check("H3c resolves the var() fallback in a class rule without custom properties",
      mw_var_class.returncode == 1 and "[H3c]" in mw_var_class.stdout, mw_var_class.stdout)

# 9f. H6: only a stylesheet import may carry `family=`; the presentation attribute needs no quotes.
url_decl = run(deck(S8 + '<div style="background:url(\'https://cdn.example/f.png?family=Roboto\')">'
                        "x</div></section>"))
check("a family= inside a background url() is not a font import",
      url_decl.returncode == 0, url_decl.stdout)
url_css = run(deck(S8 + "x</section>", '.x{background:url("https://cdn.example/f.png?family=Roboto")}'))
check("a family= inside a stylesheet url() is not a font import",
      url_css.returncode == 0, url_css.stdout)
for name, css in (("a content string", '.x{content:"…family=Roboto"}'),
                  ("an image-set()", '.x{background-image:image-set("https://c/f.png?family=Roboto")}')):
    r = run(deck(S8 + "x</section>", css))
    check(f"a family= inside {name} is not a font import", r.returncode == 0, r.stdout)
import_ok = run(deck(S8 + "x</section>",
                     "@import url('https://fonts.example/css2?family=Lobster');"))
check("an @import url() family= is still a font import",
      import_ok.returncode == 1 and "[H6]" in import_ok.stdout, import_ok.stdout)
unquoted_font = run(deck(S8 + '<svg><text font-family=Lobster>x</text></svg></section>'))
check("an unquoted font-family presentation attribute is read",
      unquoted_font.returncode == 1 and "[H6]" in unquoted_font.stdout, unquoted_font.stdout)

# 9g. H3c: every literal-zero spelling is the allowed value.
for value in ("0", "0px", "0.0px", "0.00px", "+0px", "-0px", "0%", "0rem"):
    r = run(deck(S8 + f'<h1 style="min-width:{value}">x</h1></section>'))
    check(f"min-width:{value} is the allowed zero", r.returncode == 0, r.stdout)
nonzero_mw = run(deck(S8 + '<h1 style="min-width:0.5px">x</h1></section>'))
check("min-width:0.5px is still reported",
      nonzero_mw.returncode == 1 and "[H3c]" in nonzero_mw.stdout, nonzero_mw.stdout)

# ── 10. R10 verifier counter-examples: no tag/attribute spelling may hide a rule ─────────

# 10a. H2 is a blocker: the remote `src` is read in every HTML spelling of the attribute.
for name, img in (
    ("double quoted", '<img src="https://evil.example/x.png" alt="x">'),
    ("single quoted", "<img src='https://evil.example/x.png' alt='x'>"),
    ("unquoted", "<img src=https://evil.example/x.png alt=x>"),
):
    r = run(deck(S8 + img + "</section>"))
    check(f"H2 fires for a {name} http(s) img src",
          r.returncode == 1 and "[H2]" in r.stdout, r.stdout)
for name, img in (
    ("a data URL", "<img src='data:image/png;base64,AAAA'>"),
    ("a lazy attribute", '<img data-src="https://evil.example/x.png" src="real.png">'),
    ("an attribute value quoting src=",
     '<img alt="see src=\'https://evil.example/x.png\'" src="real.png">'),
):
    r = run(deck(S8 + img + "</section>"))
    check(f"H2 does not fire for {name}", r.returncode == 0, r.stdout)

# 10b. A quoted attribute value may contain `>`; the tag scan must not truncate there (a
# truncated section made extract_slides() return [] and skip every slide-scoped rule).
h3a_gt = run(deck('<section data-note="a>b" class="slide">'
                  '<h1 style="font-size:96px;line-height:1.0">x</h1></section>'))
check("H3a fires when a quoted attribute before class= contains '>'",
      h3a_gt.returncode == 1 and "[H3a]" in h3a_gt.stdout, h3a_gt.stdout)
h3d_gt = run(deck('<section data-note="a>b" class="slide" style="position:relative">'
                  "<p>x</p></section>"))
check("H3d fires when a quoted attribute before style= contains '>'",
      h3d_gt.returncode == 1 and "[H3d]" in h3d_gt.stdout, h3d_gt.stdout)
h4_gt = run(deck('<section data-note="a>b" class="slide">'
                 '<div style="color:#7aa2f7">x</div></section>'))
check("H4 fires when the slide's own tag carries a quoted '>'",
      h4_gt.returncode == 1 and "[H4]" in h4_gt.stdout, h4_gt.stdout)
h7_gt = run(deck('<section data-note="a>b" class="slide"><div class="chart">'
                 '<div style="height:40px"></div><div style="height:90px"></div>'
                 '<div style="height:140px"></div></div></section>'))
check("H7 fires when a quoted attribute before class= contains '>'",
      h7_gt.returncode == 1 and "[H7]" in h7_gt.stdout, h7_gt.stdout)
h5_gt = run(write_html('<!doctype html><html><head></head><body>'
                       '<div data-note="a>b" class="deck">'
                       '<section class="slide"><p>x</p></section>'
                       "</div></body></html>"))
check("H5 does not fire when the canvas class follows a quoted '>'",
      h5_gt.returncode == 0, h5_gt.stdout)

# 10c. `style=…` in the unquoted HTML spelling is read like the quoted one.
for rule, body in (
    ("H3a", "<h1 style=font-size:96px;line-height:1.0>x</h1>"),
    ("H3c", "<h1 style=min-width:300px>x</h1>"),
    ("H6", "<h1 style=font-family:Lobster>x</h1>"),
):
    r = run(deck(S8 + body + "</section>"))
    check(f"[{rule}] fires for an unquoted style attribute",
          r.returncode == 1 and f"[{rule}]" in r.stdout, r.stdout)
h3d_unquoted = run(deck("<section class=slide style=position:relative><p>x</p></section>"))
check("H3d fires for an unquoted style on the section itself",
      h3d_unquoted.returncode == 1 and "[H3d]" in h3d_unquoted.stdout, h3d_unquoted.stdout)
h7_unquoted = run(deck(S8.replace('class="slide"', "class=slide")
                       + '<div class="chart"><div style=height:40px></div>'
                         "<div style=height:90px></div><div style=height:140px></div>"
                         "</div></section>"))
check("H7 reads unquoted bar heights",
      h7_unquoted.returncode == 1 and "[H7]" in h7_unquoted.stdout, h7_unquoted.stdout)
unquoted_ok = run(deck(S8 + "<h1 style=font-family:Inter>x</h1></section>"))
check("a shipped family in an unquoted style passes",
      unquoted_ok.returncode == 0, unquoted_ok.stdout)
data_style = run(deck(S8 + '<h1 data-style="font-size:96px;line-height:1.0">x</h1></section>'))
check("`data-style=` is not read as a style attribute",
      data_style.returncode == 0, data_style.stdout)
link_unquoted = run(deck(S8 + "x</section>",
                         head="<link rel=stylesheet href=https://f.example/css2?family=Lobster>"))
check("an unquoted stylesheet link is read as a font import",
      link_unquoted.returncode == 1 and "[H6]" in link_unquoted.stdout, link_unquoted.stdout)
link_icon = run(deck(S8 + "x</section>",
                     head='<link rel=icon href="https://f.example/i.ico?family=Roboto">'))
check("an icon link is still not a font import", link_icon.returncode == 0, link_icon.stdout)

# ── 11. R10 third re-audit counter-examples (repair round 2) ─────────────

# 11a. A card carrying text OR child elements is not a bar; a 3-card row whose cards hold only
#      markup (no text) used to be an H7 false positive.
for name, card in (
    ("an svg plus a label span",
     '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg><span class="ui"></span>'),
    ("an img plus an overlay div", '<img src="icon.png" alt=""><div class="ov"></div>'),
):
    r = run(deck(S8 + '<div style="display:flex">'
                 + "".join(f'<div class="card" style="min-height:{h}px">{card}</div>'
                           for h in (280, 200, 200))
                 + "</div></section>"))
    check(f"a 3-card row whose cards carry {name} is not an H7 chart",
          r.returncode == 0, r.stdout)

# 11b. The <table> exemption needs a table that ships values: a commented-out or empty one is not
#      the exemption (the old test was a raw substring match run before comment stripping).
bars_markup = ('<div class="chart"><div style="height:40px"></div>'
               '<div style="height:90px"></div><div style="height:140px"></div></div>')
for name, table in (("commented out", "<!-- <table></table> -->"),
                    ("a commented-out one naming values",
                     "<!-- <table><tr><td>42</td></tr></table> -->"),
                    ("empty", "<table></table>"),
                    ("value-less cells", "<table><tr><td></td></tr></table>"),
                    ("a string inside a <script>",
                     '<script>var t = "<table><tr><td>1</td></tr></table>";</script>')):
    r = run(deck(S8 + bars_markup + table + "</section>"))
    check(f"H7 still fires when the only table is {name}",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)
table_ok = run(deck(S8 + '<table><tr><td>Q1</td><td>42</td></tr></table>' + bars_markup + "</section>"))
check("a table with cell text still exempts the illustration bars", table_ok.returncode == 0,
      table_ok.stdout)

# 11c. Only the offset properties separate bars: every other per-bar declaration is decoration.
for prop, values in (("padding-top", "1px|2px|3px"), ("order", "1|2|3"),
                     ("display", "block|inline-block|flex"),
                     ("overflow", "hidden|visible|auto"), ("flex-grow", "0|1|2"),
                     ("align-self", "flex-start|center|flex-end"), ("aspect-ratio", "1|2|3")):
    bars = "".join(f'<div style="height:{h}px;{prop}:{v}"></div>'
                    for h, v in zip((40, 90, 140), values.split("|")))
    r = run(deck(S8 + f'<div class="chart">{bars}</div></section>'))
    check(f"H7 is not split by per-bar {prop}",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)

# 11d. HTML-entity encoded class values are read (Chromium's className decodes them); so are
#      entity-encoded id and attribute-selector values (the selector matcher must see the decoded
#      value or an encoded element skips every H3/H4 rule it matches).
entity_slide = run(write_html(
    '<!doctype html><html><head><style>.big{font-size:96px;line-height:1.0}</style></head>'
    '<body><div class="deck"><section class="&#115;lide">'
    '<h1 class="&#98;ig">x</h1></section></div></body></html>'))
check("an entity-encoded slide class is found and H3a fires",
      entity_slide.returncode == 1 and "[H3a]" in entity_slide.stdout, entity_slide.stdout)
entity_canvas = run(write_html("<!doctype html><html><body><div class=\"dec&#107;\">"
                              '<section class="slide"><p>x</p></section></div></body></html>'))
check("an entity-encoded .deck canvas is not a false H5",
      entity_canvas.returncode == 0, entity_canvas.stdout)
entity_h5 = run(write_html("<!doctype html><html><body><section class=\"&#115;lide\">"
                           "<p>x</p></section></body></html>"))
check("an entity-encoded slide with no canvas still fails H5",
      entity_h5.returncode == 1 and "[H5]" in entity_h5.stdout, entity_h5.stdout)
entity_id = run(write_html(
    '<!doctype html><html><head><style>#big{font-size:96px;line-height:1.0}</style></head>'
    '<body><div class="deck"><section class="slide">'
    '<h1 id="b&#105;g">x</h1></section></div></body></html>'))
check("an entity-encoded id still matches its #id rule and H3a fires",
      entity_id.returncode == 1 and "[H3a]" in entity_id.stdout, entity_id.stdout)
entity_attr = run(write_html(
    '<!doctype html><html><head><style>[data-big="yes"]{font-size:96px;line-height:1.0}</style></head>'
    '<body><div class="deck"><section class="slide">'
    '<h1 data-big="&#121;es">x</h1></section></div></body></html>'))
check("an entity-encoded attribute value still matches its [attr=…] rule and H3a fires",
      entity_attr.returncode == 1 and "[H3a]" in entity_attr.stdout, entity_attr.stdout)

# 11d-bis. A numeric character reference is slide text, not a hex colour literal (an em dash used
#          to be reported as raw hex `#8212`).
entity_text = run(deck(S8 + "<p>&#8212; dash and &#10003; check</p></section>"))
check("numeric character references are not hex literals (no H4)",
      entity_text.returncode == 0, entity_text.stdout)
hex_still = run(deck(S8 + '<p style="color:#7aa2f7">x</p></section>'))
check("a real hex literal still fails H4",
      hex_still.returncode == 1 and "[H4]" in hex_still.stdout, hex_still.stdout)

# 11e. The `font:` shorthand's size may be a var(): resolve it like the longhands.
shorthand_var = run(deck(S8 + '<h1 style="font:700 var(--fz, 48px)/1.0 Lobster">x</h1></section>'))
check("the font shorthand resolves a var() fallback size (H3a + H6)",
      shorthand_var.returncode == 1 and "[H3a]" in shorthand_var.stdout
      and "[H6]" in shorthand_var.stdout, shorthand_var.stdout)
shorthand_nested = run(deck(S8 + '<h1 style="font:700 var(--fz, var(--x, 48px))/1.0 Lobster">x</h1></section>'))
check("the font shorthand resolves a one-level nested var() fallback (H3a + H6)",
      shorthand_nested.returncode == 1 and "[H3a]" in shorthand_nested.stdout
      and "[H6]" in shorthand_nested.stdout, shorthand_nested.stdout)
shorthand_nested_fit = run(deck(S8 + '<h1 style="font:700 var(--fz, var(--x, 16px))/1.3 Inter">x</h1></section>'))
check("a nested var() shorthand that fits the rules passes",
      shorthand_nested_fit.returncode == 0, shorthand_nested_fit.stdout)
shorthand_declared = run(deck(S8 + '<h1 style="font:700 var(--fz)/1.0 Inter">x</h1></section>',
                              ":root{--fz:64px}"))
check("the font shorthand reads the declared custom property",
      shorthand_declared.returncode == 1 and "[H3a]" in shorthand_declared.stdout,
      shorthand_declared.stdout)
shorthand_fit = run(deck(S8 + '<h1 style="font:700 var(--fz, 48px)/1.3 Inter">x</h1></section>'))
check("a var() shorthand that fits the rules passes", shorthand_fit.returncode == 0,
      shorthand_fit.stdout)
shorthand_unresolved = run(deck(S8 + '<h1 style="font:700 var(--fz)/1.0 Inter">x</h1></section>'))
check("an undeclared var() size is not guessed (documented ceiling)",
      shorthand_unresolved.returncode == 0, shorthand_unresolved.stdout)

# 11f. The card test still folds content-free single-child wrappers: a wrapped empty bar is a bar.
wrapped = "".join(f'<div style="height:{h}px"><span class="fill"></span></div>'
                  for h in (40, 90, 140))
wrapped_run = run(deck(S8 + f'<div class="chart">{wrapped}</div></section>'))
check("a bar wrapped around one empty child is still read as a bar",
      wrapped_run.returncode == 1 and "[H7]" in wrapped_run.stdout, wrapped_run.stdout)

# ── module-level contract: tables, severities and the docs mirror ────────
spec = importlib.util.spec_from_file_location("lint_deck_r10", LINT)
lint = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(lint)  # type: ignore[union-attr]

def _node(markup: str) -> dict:
    return lint._element_nodes(markup)["children"][0]


check("a compound selector parses to tag+classes",
      [(comb, compound) for comb, compound in lint._parse_selector(".big.a")]
      == [(None, {"tag": None, "classes": frozenset({"big", "a"}), "ids": frozenset(),
                  "attrs": (), "pseudos": ()})],
      str(lint._parse_selector(".big.a")))
check("element-only selectors parse: a plain h1{} matches every <h1>",
      lint._parse_selector("h1")[0][1]["tag"] == "h1"
      and lint._parse_selector("h1.big")[0][1]["classes"] == frozenset({"big"}),
      "")
check("descendant/child chains parse, and H3/H4 leave them unattributed (documented ceiling)",
      [comb for comb, _ in lint._parse_selector(".hero .caption")] == [None, " "]
      and lint._matching_rules(
          [{"parsed": lint._parse_selector(".hero .caption"), "spec": (0, 1, 1),
            "decls": {"font-size": "96px"}, "order": 1, "selector": ".hero .caption"}],
          _node('<div class="hero"><h1 class="caption">x</h1></div>')["children"][0]) == []
      and len(lint._matching_rules(
          [{"parsed": lint._parse_selector(".hero .caption"), "spec": (0, 1, 1),
            "decls": {"font-size": "96px"}, "order": 1, "selector": ".hero .caption"}],
          _node('<div class="hero"><h1 class="caption">x</h1></div>')["children"][0], chains=True)) == 1,
      "")
check("the parser reads id / attribute / plain-pseudo selectors",
      lint._parse_selector("#big")[0][1]["ids"] == frozenset({"big"})
      and lint._parse_selector(".big:hover")[0][1]["classes"] == frozenset({"big"})
      and lint._parse_selector(".big:hover")[0][1]["pseudos"] == (("hover", None, None),)
      and lint._parse_selector(".big::before")[0][1]["pseudos"] == (("before", None, None),)
      and lint._parse_selector('[data-big="yes"]')[0][1]["attrs"] == (("data-big", "=", "yes"),),
      "")
check("functional pseudo-classes with simple arguments are evaluated, not dropped",
      lint._parse_selector(":is(.big)")[0][1]["pseudos"][0][0] == "is"
      and lint._parse_selector(":not(.x)")[0][1]["pseudos"][0][0] == "not"
      and lint._specificity(lint._parse_selector(":where(.a)")[0][1]) == (0, 0, 0)
      and lint._specificity(lint._parse_selector(":is(.a)")[0][1]) == (0, 1, 0),
      "")
check("specificity is the CSS one (ids > classes+attrs > tags)",
      lint._specificity(lint._parse_selector("#big")[0][1]) == (1, 0, 0)
      and lint._specificity(lint._parse_selector(".a.b")[0][1]) == (0, 2, 0)
      and lint._specificity(lint._parse_selector("h1")[0][1]) == (0, 0, 1),
      "")
check("!important beats later source order in the merge",
      lint._merged_declarations(
          _node('<h1 class="big small">x</h1>'),
          [{"parsed": lint._parse_selector(".big"), "spec": (0, 1, 0),
            "decls": {"font-size": "96px!important", "line-height": "1.0"},
            "order": 1, "selector": ".big"},
           {"parsed": lint._parse_selector(".small"), "spec": (0, 1, 0),
            "decls": {"font-size": "24px"}, "order": 2, "selector": ".small"}],
          {})["font-size"] == ("96px", "class"),
      "")
check("specificity beats later source order in the merge",
      lint._merged_declarations(
          _node('<h1 id="big" class="big">x</h1>'),
          [{"parsed": lint._parse_selector("#big"), "spec": (1, 0, 0),
            "decls": {"font-size": "96px"}, "order": 1, "selector": "#big"},
           {"parsed": lint._parse_selector(".big"), "spec": (0, 1, 0),
            "decls": {"font-size": "24px"}, "order": 2, "selector": ".big"}],
          {})["font-size"] == ("96px", "class"),
      "")
check("var() resolves against the document's custom properties",
      lint._merged_declarations(
          _node('<h1 class="big">x</h1>'),
          [{"parsed": lint._parse_selector(".big"), "spec": (0, 1, 0),
            "decls": {"font-size": "var(--fs)", "line-height": "var(--lh)"},
            "order": 1, "selector": ".big"}],
          {}, {"--fs": "96px", "--lh": "1.0"})
      == {"font-size": ("96px", "class"), "line-height": ("1.0", "class")},
      "")
check("font-size units are converted where the value is well defined",
      lint._font_size_px("4rem") == 64.0 and lint._font_size_px("48pt") == 64.0
      and lint._font_size_px("96px") == 96.0
      and lint._font_size_px("1.5em") is None and lint._font_size_px("120%") is None,
      "")
check("_min_width_is_bad accepts every literal zero and rejects everything else",
      not any(lint._min_width_is_bad(v) for v in ("0", "0px", "0.0px", "0.00px", "+0px", "-0px", "0%", "0rem"))
      and lint._min_width_is_bad("0.5px") and lint._min_width_is_bad("var(--w)"), "")
check("_resolve_custom_prop returns the fallback literal with no custom properties",
      lint._resolve_custom_prop("var(--x, 96px)", {}) == "96px"
      and lint._resolve_custom_prop("var(--x)", {}) is None, "")
check("_shape_of keeps geometry/decor-free grouping for H7",
      lint._shape_of({"height": ("40px", "inline")}) == ""
      and lint._shape_of({"height": ("40px", "inline"), "opacity": ("1", "inline"),
                          "border-radius": ("2px", "inline"), "--i": ("1", "inline"),
                          "transform": ("scaleY(1)", "inline"),
                          "transition": ("all .2s", "inline"),
                          "animation-delay": ("0s", "inline"),
                          "background": ("red", "inline"), "margin": ("1px", "inline")}) == ""
      and lint._shape_of({"height": ("40px", "inline"), "top": ("1px", "inline")}) != "",
      "")
check("_shape_of only keeps the offset properties (no other per-bar property splits a group)",
      lint._shape_of({"padding-top": ("1px", "inline"), "order": ("1", "inline"),
                      "display": ("flex", "inline"), "overflow": ("hidden", "inline"),
                      "flex-grow": ("2", "inline"), "align-self": ("center", "inline"),
                      "aspect-ratio": ("2", "inline"), "top": ("1px", "inline")}) == "top:1px",
      "")
check("_has_content counts child elements as card content (a bar carries neither)",
      lint._has_content(_node('<div class="card"><svg></svg><span class="ui"></span></div>'))
      and lint._has_content(_node('<div class="card">text</div>'))
      and not lint._has_content(_node('<div style="height:40px"></div>')), "")
check("_ships_table_values needs a table that holds cell text",
      lint._ships_table_values("<table><tr><td>42</td></tr></table>")
      and not lint._ships_table_values("<table></table>")
      and not lint._ships_table_values("<table><tr><td></td></tr></table>")
      and not lint._ships_table_values("<!-- <table></table> -->")
      and not lint._ships_table_values("<!-- <table><tr><td>42</td></tr></table> -->")
      and not lint._ships_table_values("<template><table><tr><td>42</td></tr></table></template>")
      and not lint._ships_table_values(
          '<script>var t = "<table><tr><td>1</td></tr></table>";</script>'),
      "")
check("the font shorthand resolves a var() size (fallback and declared value)",
      lint._parse_font_shorthand("700 var(--fz, 48px)/1.0 Lobster") == (48.0, "1.0", "Lobster")
      and lint._parse_font_shorthand("700 var(--fz, var(--x, 48px))/1.0 Lobster")[0] == 48.0
      and lint._parse_font_shorthand("700 var(--fz)/1.0 Inter", {"--fz": "64px"})[0] == 64.0
      and lint._parse_font_shorthand("700 var(--fz)/1.0 Inter")[0] is None, "")
check("class values decode HTML entities",
      lint._class_names("a &#115;lide dec&#107;") == ["a", "slide", "deck"]
      and lint.extract_slides('<section class="&#115;lide"><p>x</p></section>')
      and lint._has_class('<div class="dec&#107;"></div>', "deck"), "")
check("id and attribute values decode HTML entities",
      lint._parse_element_attrs('id="b&#105;g"')["id"] == "big"
      and lint._parse_element_attrs('data-big="&#121;es"')["data-big"] == "yes", "")
check("line-height compares as a ratio, whatever the unit",
      lint._line_height_ratio("1.0", 96.0) == 1.0
      and lint._line_height_ratio("0.82", 200.0) == 0.82
      and lint._line_height_ratio("48px", 96.0) == 0.5
      and lint._line_height_ratio("50%", 96.0) == 0.5
      and lint._line_height_ratio("normal", 96.0) is None,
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

check("extract_slides reads every HTML spelling of the slide class",
      all(len(lint.extract_slides(f"<section {attrs}><p>x</p></section>")) == 1
          for attrs in ('class="slide"', "class='slide'", 'class = "slide"', "class=slide"))
      and lint.extract_slides("<section class='not-slide'><p>x</p></section>") == [],
      "")  # noqa: E501
check("extract_slides is not truncated by '>' inside a quoted attribute",
      len(lint.extract_slides('<section data-note="a>b" class="slide"><p>x</p></section>')) == 1
      and len(lint.extract_slides("<section data-note='a>b' class='slide'><p>x</p></section>")) == 1,
      "")
check("_remote_image_tags reads src in every spelling and no other attribute",
      len(lint._remote_image_tags("<img src='https://e/x.png'>")) == 1
      and len(lint._remote_image_tags("<img src=https://e/x.png>")) == 1
      and lint._remote_image_tags('<img data-src="https://e/x.png" src="real.png">') == []
      and lint._remote_image_tags('<img src="data:image/png;base64,AA">') == [],
      "")
deck_chain_rule = {"parsed": lint._parse_selector(".deck .caption"), "spec": (0, 1, 1),
                   "decls": {"height": "40px"}, "order": 1, "selector": ".deck .caption"}
def _caption(ancestors) -> dict:
    root = lint._element_nodes(
        '<section class="slide"><div class="hero"><h1 class="caption">x</h1></div></section>',
        ancestors)
    return root["children"][0]["children"][0]["children"][0]

check("a chain naming the enclosing canvas resolves once ancestors are attached",
      len(lint._matching_rules([deck_chain_rule],
                               _caption([("html", ""), ("body", ""), ("div", 'class="deck"')]),
                               chains=True)) == 1
      and len(lint._matching_rules([deck_chain_rule], _caption(None), chains=True)) == 0,
      "")

doc = CONSTRAINTS.read_text(encoding="utf-8").lower()
missing_docs = [name for name in sorted({n for n, kind in lint.FONT_WHITELIST.items()
                                         if kind.startswith("shipped")}) if name not in doc]
check("constraints.md mirrors the shipped font whitelist", not missing_docs, str(missing_docs))
check("constraints.md documents H6 and H7", "h6" in doc and "h7" in doc, "")
check("constraints.md lists the suggestion table entries",
      all(name in doc for name in ("roboto", "oswald", "lobster", "fira code")), "")
check("constraints.md documents the selector model and its ceilings",
      all(term in doc for term in ("specificity", ":nth-child", "descendant/child chains",
                                   "`em`")), "")

# 9. R10 fourth re-audit (lane A residual holes) ───────

_deck9_seq = 0
def deck9(body: str, css: str = "") -> Path:
    """Named-per-use fixture: no hash collisions between the re-audit fixtures."""
    global _deck9_seq
    _deck9_seq += 1
    f = tmp / f"v9-{_deck9_seq}.html"
    f.write_text(deck_html(body, css), encoding="utf-8")
    return f

# 9a. the H7 table exemption needs a table Chromium really renders with real values.
bars3 = ('<div style="height:40px"></div><div style="height:90px"></div>'
         '<div style="height:140px"></div>')
hidden_tables = {
    "display-none": '<table style="display:none"><tr><td>42</td></tr></table>',
    "hidden-attribute": "<table hidden><tr><td>42</td></tr></table>",
    "visibility-hidden": '<table style="visibility:hidden"><tr><td>42</td></tr></table>',
    "hidden-ancestor": '<div style="display:none"><table><tr><td>42</td></tr></table></div>',
    "nbsp-only": "<table><tr><td>&nbsp;</td></tr></table>",
}
for name, table in hidden_tables.items():
    f = tmp / f"h7-exempt-{name}.html"
    f.write_text(screenshot('<section class="slide" data-page="1">'
                            f'{bars3}{table}</section>'), encoding="utf-8")
    r = run(f)
    check(f"H7 is not exempted by a {name} table",
          r.returncode == 1 and "[H7]" in r.stdout, r.stdout)
check("_ships_table_values only counts a rendered table with real cell text",
      lint._ships_table_values('<table style="display:none"><tr><td>42</td></tr></table>') is False
      and lint._ships_table_values("<table hidden><tr><td>42</td></tr></table>") is False
      and lint._ships_table_values("<table><tr><td>&nbsp;</td></tr></table>") is False
      and lint._ships_table_values(
          '<div style="display:none"><table><tr><td>42</td></tr></table></div>') is False
      and lint._ships_table_values("<table><tr><td>42</td></tr></table>") is True, "")

# 9b. HTML entities in a style attribute are decoded before the declaration is parsed.
entity_cases = {
    "font-size": ("font-size:&#57;6px;line-height:1.0", "H3a"),
    "hex-colour": ("font-size:20px;color:&#35;7aa2f7", "H4"),
}
for name, (style, rule) in entity_cases.items():
    r = run(deck9(S8 + f'<h1 style="{style}">x</h1></section>'))
    check(f"an entity-encoded {name} is read as a declaration ({rule})",
          r.returncode == 1 and f"[{rule}]" in r.stdout, r.stdout)
check("_decode_style_values decodes entities and escapes in the style attribute",
      hasattr(lint, "_decode_style_values")
      and lint._decode_style_values('<h1 style="font-size:&#57;6px">x</h1>')
      == '<h1 style="font-size:96px    ">x</h1>'
      and len(lint._decode_style_values('<h1 style="a&#35;b">x</h1>'))
      == len('<h1 style="a&#35;b">x</h1>'), "")

# 9c. CSS escapes are honoured in property names, values and selectors, and an escaped whitelisted
#     family must not false-positive.
escape_cases = {
    "escaped property and value": (
        S8 + '<h1 style="font-s\\69 ze:96px;line-height:1.0">x</h1></section>', "", ("H3a",)),
    "escaped class selector": (
        S8 + '<h1 class="big">x</h1></section>',
        ".b\\69 g{font-size:96px;line-height:1.0;min-width:300px}", ("H3a", "H3c")),
    "escaped selector for H4": (
        S8 + '<h1 class="brand">x</h1></section>',
        ".br\\61 nd{color:#7aa2f7}", ("H4",)),
    "escaped font property": (
        S8 + '<h1 style="\\66 ont-family:Lobster">x</h1></section>', "", ("H6",)),
}
for name, (body, css, rules) in escape_cases.items():
    r = run(deck9(body, css))
    check(f"CSS escapes: {name}",
          r.returncode == 1 and all(f"[{rule}]" in r.stdout for rule in rules), r.stdout)
escaped_ok = run(deck9(S8 + '<h1 style="font-family:\\49 nter">x</h1></section>'))
check("CSS escapes: an escaped whitelisted family does not false-positive",
      escaped_ok.returncode == 0, escaped_ok.stdout[-200:])
check("_css_unescape decodes hex and literal escapes like a browser",
      hasattr(lint, "_css_unescape")
      and lint._css_unescape("font-s\\69 ze") == "font-size"
      and lint._css_unescape("\\66 ont-family") == "font-family"
      and lint._css_unescape(".b\\69 g") == ".big"
      and lint._css_unescape("\\49 nter") == "Inter", "")

# 9d. an element-local custom property sizes each element on its own.
local_var = "".join(f'<div style="--h:{h}px;height:var(--h)"></div>' for h in (40, 90, 140))
f = tmp / "h7-local-var.html"
f.write_text(screenshot(f'<section class="slide" data-page="1">{local_var}</section>'),
             encoding="utf-8")
check("H7 reads an element-local var() size per element",
      run(f).returncode == 1 and "[H7]" in run(f).stdout, run(f).stdout[:200])

# 9e. the inset shorthand separates groups exactly like its longhands.
def _placed(style: str) -> str:
    return f'<div style="{style}"></div>'
longhand_place = (
    _placed("position:absolute;top:10%;right:0;bottom:auto;left:5%;width:120px;height:80px")
    + _placed("position:absolute;top:20%;right:0;bottom:auto;left:40%;width:200px;height:40px")
    + _placed("position:absolute;top:50%;right:0;bottom:auto;left:10%;width:60px;height:150px"))
inset_place = (
    _placed("position:absolute;inset:10% 0 auto 5%;width:120px;height:80px")
    + _placed("position:absolute;inset:20% 0 auto 40%;width:200px;height:40px")
    + _placed("position:absolute;inset:50% 0 auto 10%;width:60px;height:150px"))
for name, body in (("longhand", longhand_place), ("inset", inset_place)):
    f = tmp / f"h7-composition-{name}.html"
    f.write_text(screenshot(f'<section class="slide" data-page="1">{body}</section>'),
                 encoding="utf-8")
    r = run(f)
    check(f"a {name}-spelled offset composition is not a chart (no false H7)",
          r.returncode == 0, r.stdout[-200:])
_bars_same_inset = "".join(
    f'<div style="position:absolute;inset:0;height:{h}px"></div>' for h in (40, 90, 140))
f = tmp / "h7-inset-bars.html"
f.write_text(screenshot(f'<section class="slide" data-page="1">{_bars_same_inset}</section>'),
             encoding="utf-8")
check("a real bar chart spelled with a shared inset still FAILs H7",
      run(f).returncode == 1 and "[H7]" in run(f).stdout, run(f).stdout[:200])
check("_shape_of expands inset into the four longhands",
      lint._shape_of({"inset": ("10% 0 auto 5%", "inline")})
      == "top:10%|left:5%|right:0|bottom:auto"
      and lint._shape_of({"inset": ("0", "inline")}) == "top:0|left:0|right:0|bottom:0", "")

# 9f. a @media query the fixed 1920x1080 canvas can never satisfy is not evaluated; one that can
#     hold (including `print`) and every @supports rule are (fail-closed).
media_never = run(deck9(S8 + '<h1 class="big">x</h1></section>',
                        "@media (max-width:100px){.big{font-size:96px;line-height:1.0}}"))
check("@media the canvas can never satisfy does not produce H3a",
      media_never.returncode == 0, media_never.stdout[-200:])
media_applies = run(deck9(S8 + '<h1 class="big">x</h1></section>',
                          "@media (min-width:800px){.big{font-size:96px;line-height:1.0}}"))
check("@media a query the canvas satisfies is still evaluated",
      media_applies.returncode == 1 and "[H3a]" in media_applies.stdout,
      media_applies.stdout[-200:])
media_print = run(deck9(S8 + '<h1 class="big">x</h1></section>',
                        "@media print{.big{font-size:96px;line-height:1.0}}"))
check("@media print rules are evaluated (the PDF export prints)",
      media_print.returncode == 1 and "[H3a]" in media_print.stdout, media_print.stdout[-200:])
supports_run = run(deck9(S8 + '<h1 class="big">x</h1></section>',
                         "@supports (display:grid){.big{font-size:96px;line-height:1.0}}"))
check("@supports rules are evaluated (cannot be proven dead)",
      supports_run.returncode == 1 and "[H3a]" in supports_run.stdout, supports_run.stdout[-200:])
media_font = run(deck9(S8 + '<h1 class="dead">x</h1></section>',
                       "@media (max-width:100px){.dead{font-family:Lobster}}"))
check("a dead @media body is not read as an H6 declaration",
      media_font.returncode == 0, media_font.stdout[-200:])
check("_media_query_may_apply models the fixed canvas (and fails closed)",
      hasattr(lint, "_media_query_may_apply")
      and lint._media_query_may_apply("(max-width:100px)") is False
      and lint._media_query_may_apply("(min-width:1920px)") is True
      and lint._media_query_may_apply("(max-height:500px)") is False
      and lint._media_query_may_apply("(min-width:2500px)") is False
      and lint._media_query_may_apply("print") is True
      and lint._media_query_may_apply("(max-width:100px) or (min-width:8px)") is True, "")

# 9g. the wrapper chain is folded without a depth cap.
def _wrapped(height: int, depth: int = 9) -> str:
    markup = f'<div style="height:{height}px"></div>'
    for _ in range(depth):
        markup = f'<div class="w">{markup}</div>'
    return markup
f = tmp / "h7-deep-wrapper.html"
f.write_text(screenshot('<section class="slide" data-page="1">'
                        + "".join(_wrapped(h) for h in (40, 90, 140)) + "</section>"),
             encoding="utf-8")
check("H7 folds a 9-deep content-free wrapper chain (no depth cap)",
      run(f).returncode == 1 and "[H7]" in run(f).stdout, run(f).stdout[:200])

check("constraints.md documents the fourth re-audit behaviour",
      all(term in doc for term in ("css escapes", "element-local", "`inset`", "@media")), "")

# ── 11. quality gates (Q1-Q4): fire on a violation, stay quiet on a clean page ──
check("RULE_ORDER still holds exactly H1-H8 (check_consistency derives the doc range from it)",
      lint.RULE_ORDER == ["H1", "H2", "H3a", "H3b", "H3c", "H3d", "H4", "H5", "H6", "H7", "H8"],
      str(lint.RULE_ORDER))
check("the quality gates live in their own list, apart from RULE_ORDER",
      getattr(lint, "QUALITY_RULE_ORDER", None) == ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8"],
      str(getattr(lint, "QUALITY_RULE_ORDER", None)))

# 10a. Q1 contrast: resolved through the class + var() + !important route, measured in the --json.
Q1_VIOLATION = (
    '<!doctype html><html><head><meta charset="utf-8"><style>'
    ':root{--bg:#ffffff;--text-1:#111216;--lo:#c9c9c9}'
    '.deck{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg)}'
    '.slide{position:absolute;inset:0}'
    'h1{font-size:72px;color:var(--text-1)}'
    '.lede{font-size:22px;color:var(--lo)!important}'
    '</style></head><body><div class="deck">'
    '<section class="slide" data-page="1"><h1>Title</h1>'
    '<p class="lede">This body copy is too light to read.</p></section>'
    '</div></body></html>')
q1_file = tmp / "q1-contrast.html"
q1_file.write_text(Q1_VIOLATION, encoding="utf-8")
q1_run = run(q1_file)
check("Q1 fires on low-contrast body copy", q1_run.returncode == 1 and "[Q1]" in q1_run.stdout,
      q1_run.stdout)
q1_json = subprocess.run([sys.executable, str(LINT), str(q1_file), "--json"],
                         capture_output=True, text=True, encoding="utf-8", errors="replace")
try:
    q1_payload = json.loads(q1_json.stdout)
except Exception as exc:  # noqa: BLE001
    q1_payload = {}
    print("q1 json parse error:", exc)
q1_issue = next((i for i in q1_payload.get("files", [{}])[0].get("issues", [])
                 if i.get("rule") == "Q1"), {})
check("Q1 --json carries measured ratio + fg + bg",
      q1_issue.get("measured", {}).get("ratio", 99) < 4.5
      and q1_issue.get("measured", {}).get("fg") and q1_issue.get("measured", {}).get("bg"),
      str(q1_issue.get("measured")))
check("Q1 reads the resolved class/var()/!important declaration, not the raw text",
      "c9c9c9" in q1_run.stdout and "ffffff" in q1_run.stdout, q1_run.stdout)
check("lint --json carries per-page richness/density metrics (new key)",
      bool(q1_payload.get("files", [{}])[0].get("metrics")),
      str(q1_payload.get("files", [{}])[0].get("metrics")))
q1_ok = tmp / "q1-ok.html"
q1_ok.write_text(Q1_VIOLATION.replace("--lo:#c9c9c9", "--lo:#3a3a3a"), encoding="utf-8")
check("Q1 stays quiet on compliant contrast", run(q1_ok).returncode == 0, run(q1_ok).stdout)

# 10b. Q2 type scale: body below the 16px floor fires; 16px body and a 12px caption pass.
Q2_BASE = (
    '<!doctype html><html><head><meta charset="utf-8"><style>'
    ':root{--bg:#0b0b0f;--text-1:#ffffff;--fs-body:16px;--fs-caption:12px}'
    '.deck{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg)}'
    '.slide{position:absolute;inset:0}'
    'h1{font-size:72px;color:var(--text-1)}'
    '.body{font-size:%dpx;color:var(--text-1)}'
    '.cap{font-size:11px;color:var(--text-1)}'
    '</style></head><body><div class="deck">'
    '<section class="slide" data-page="1"><h1>Title</h1>'
    '<p class="body">Body copy.</p><p class="cap mono">caption</p></section>'
    '</div></body></html>')
q2_bad = tmp / "q2-typescale.html"
q2_bad.write_text(Q2_BASE % 14, encoding="utf-8")
q2_run = run(q2_bad)
check("Q2 fires on body copy below the 16px floor",
      q2_run.returncode == 1 and "[Q2]" in q2_run.stdout, q2_run.stdout)
check("Q2 fires on a caption below the 12px caption floor",
      q2_run.stdout.count("[Q2]") >= 2, q2_run.stdout)
q2_ok = tmp / "q2-ok.html"
q2_ok.write_text((Q2_BASE % 16).replace(".cap{font-size:11px", ".cap{font-size:12px"), encoding="utf-8")
check("Q2 stays quiet at 16px body / 12px caption", run(q2_ok).returncode == 0, run(q2_ok).stdout)

# 10c. Q3 diversity: repeated/adjacent families, equal-card grid and identical density fire.
Q3_VIOLATION = ('<!doctype html><html><head></head><body><div class="deck">'
                '<section class="slide" data-page="1"><h1>One</h1></section>'
                '<section class="slide" data-page="2"><h1>Two</h1></section>'
                '<section class="slide" data-page="3"><h1>Three</h1></section>'
                '</div></body></html>')
q3_bad = tmp / "q3-diversity.html"
q3_bad.write_text(Q3_VIOLATION, encoding="utf-8")
q3_run = run(q3_bad)
check("Q3 fires when families repeat",
      q3_run.returncode == 1 and "[Q3]" in q3_run.stdout, q3_run.stdout)
check("Q3 flags the adjacent twin and the identical density",
      "adjacent" in q3_run.stdout and "identical density" in q3_run.stdout, q3_run.stdout)
q3_ok = tmp / "q3-ok.html"
q3_ok.write_text('<!doctype html><html><head></head><body><div class="deck">'
                 '<section class="slide" data-page="1" data-family="cover"><h1>One</h1></section>'
                 '<section class="slide" data-page="2" data-family="split"><h2>Two</h2>'
                 '<p>A different shape with far more copy on the page.</p></section>'
                 '<section class="slide" data-page="3" data-family="list"><ul>'
                 '<li>alpha</li><li>beta</li></ul></section>'
                 '</div></body></html>', encoding="utf-8")
check("Q3 stays quiet on a varied three-family deck", run(q3_ok).returncode == 0, run(q3_ok).stdout)
Q3_GRID = ('<!doctype html><html><head></head><body><div class="deck">'
           '<section class="slide" data-page="1" data-family="a"><h1>One</h1></section>'
           '<section class="slide" data-page="2" data-family="b"><div class="grid g3">'
           '<div class="card">a</div><div class="card">b</div><div class="card">c</div>'
           '</div></section>'
           '<section class="slide" data-page="3" data-family="c"><div class="grid g3">'
           '<div class="card">a</div><div class="card">b</div><div class="card">c</div>'
           '</div></section></div></body></html>')
q3_grid = tmp / "q3-grid.html"
q3_grid.write_text(Q3_GRID, encoding="utf-8")
check("Q3 fires on an equal-card grid (twice, and on page 2)",
      run(q3_grid).returncode == 1 and "equal-card grid" in run(q3_grid).stdout
      and "page 2" in run(q3_grid).stdout, run(q3_grid).stdout)
q3_grid_ok = tmp / "q3-grid-ok.html"
q3_grid_ok.write_text('<!doctype html><html><head></head><body><div class="deck">'
                      '<section class="slide" data-page="1" data-family="a"><h1>One</h1></section>'
                      '<section class="slide" data-page="2" data-family="b"><h2>Two</h2>'
                      '<p>A different shape with far more copy on the page.</p></section>'
                      '<section class="slide" data-page="3" data-family="c"><div class="grid g3">'
                      '<div class="card">a</div><div class="card">b</div>'
                      '<div class="card">c</div></div></section>'
                      '</div></body></html>', encoding="utf-8")
check("Q3 allows a single equal-card grid (not on page 2)",
      run(q3_grid_ok).returncode == 0, run(q3_grid_ok).stdout)
tenv = tmp / "templates" / "full-decks" / "dup" / "index.html"
tenv.parent.mkdir(parents=True, exist_ok=True)
tenv.write_text(Q3_VIOLATION, encoding="utf-8")
check("Q3 is exempt for the skill's own templates/ catalog (check_consistency owns it)",
      run(tenv).returncode == 0, run(tenv).stdout)

# 10d. Q4 content: filler, unsourced growth figure and a topic-label title fire; a sourced,
# verb-led page passes.
Q4_VIOLATION = ('<!doctype html><html><head></head><body><div class="deck">'
                '<section class="slide" data-page="1"><h1>\u5173\u4e8e\u6211\u4eec</h1>'
                '<p>\u6211\u4eec\u5c06\u5168\u65b9\u4f4d\u8d4b\u80fd\u751f\u6001\uff0c'
                '\u589e\u957f 37.2%\u3002</p></section></div></body></html>')
q4_bad = tmp / "q4-content.html"
q4_bad.write_text(Q4_VIOLATION, encoding="utf-8")
q4_run = run(q4_bad)
check("Q4 fires on filler + unsourced growth + topic label",
      q4_run.returncode == 1 and q4_run.stdout.count("[Q4]") >= 3, q4_run.stdout)
q4_ok = tmp / "q4-ok.html"
q4_ok.write_text('<!doctype html><html><head></head><body><div class="deck">'
                 '<section class="slide" data-page="1"><h1>\u652f\u4ed8\u8f6c\u5316\u7387\u56de\u5230 3.8%</h1>'
                 '<p>\u6765\u6e90\uff1a\u8d22\u52a1 2026-07\u3002</p></section>'
                 '</div></body></html>', encoding="utf-8")
check("Q4 stays quiet with a named source and no filler", run(q4_ok).returncode == 0, run(q4_ok).stdout)
check("Q4 note: a KPI-table decimal is real data, not fake precision",
      run(deck(S8 + '<h1>x</h1><p>\u652f\u4ed8\u8f6c\u5316\u7387 3.82%</p></section>')).returncode == 0,
      "")

# 10e. Q5-Q8 Chinese/Latin typography (L4). Fire on a violation, quiet on a compliant page.

# Q5: a Chinese body paragraph with tight leading fires; 1.6 inherits and passes.
Q5_BAD = deck(S8 + "<p class=\"t\">\u8fd9\u6bb5\u4e2d\u6587\u6b63\u6587\u884c\u8ddd\u592a\u7d27\uff0c\u8bfb\u8d77\u6765\u4f1a\u6324\u5728\u4e00\u8d77\u3002</p></section>",
              ".t{font-size:18px;line-height:1.2}")
q5_run = run(Q5_BAD)
check("Q5 fires on Chinese body copy below the 1.5 line-height floor",
      q5_run.returncode == 1 and "[Q5]" in q5_run.stdout, q5_run.stdout)
q5_json = subprocess.run([sys.executable, str(LINT), str(Q5_BAD), "--json"],
                         capture_output=True, text=True, encoding="utf-8", errors="replace")
q5_issue = next((i for i in json.loads(q5_json.stdout)["files"][0]["issues"] if i["rule"] == "Q5"), {})
check("Q5 --json carries the measured line-height",
      q5_issue.get("measured", {}).get("line_height") == 1.2, str(q5_issue))
q5_ok = deck(S8 + "<p class=\"t\">\u8fd9\u6bb5\u4e2d\u6587\u6b63\u6587\u884c\u8ddd\u8206\u9002\u3002</p></section>",
             ".t{font-size:18px;line-height:1.6}")
check("Q5 stays quiet at the 1.6 body leading", run(q5_ok).returncode == 0, run(q5_ok).stdout)
# A theme can lower --lh-body and inherit it: the gate must resolve the var() chain, not skip.
q5_inherited = deck(S8 + "<p>\u8fd9\u6bb5\u4e2d\u6587\u6b63\u6587\u884c\u8ddd\u592a\u7d27\uff0c\u8bfb\u8d77\u6765\u4f1a\u6324\u5728\u4e00\u8d77\u3002</p></section>",
                   ":root{--lh-body:1.2}body{line-height:var(--lh-body)}")
check("Q5 reads an inherited line-height through a var() chain",
      run(q5_inherited).returncode == 1 and "[Q5]" in run(q5_inherited).stdout, run(q5_inherited).stdout)

# Q6: negative tracking on a small Chinese title fires; a display title (>=48px) defers to H3b.
q6_bad = deck(S8 + '<h2 class="t">\u4e2d\u6807\u9898\u5b57\u8ddd\u6d4b\u8bd5</h2></section>',
              ".t{font-size:38px;letter-spacing:-0.05em}")
q6_run = run(q6_bad)
check("Q6 fires on a negatively tracked Chinese title below 48px",
      q6_run.returncode == 1 and "[Q6]" in q6_run.stdout, q6_run.stdout)
q6_display = deck(S8 + '<h2 class="t">\u4e2d\u6807\u9898\u5b57\u8ddd\u6d4b\u8bd5</h2></section>',
                  ".t{font-size:84px;letter-spacing:-0.03em}")
check("Q6 allows a mild negative on a display-size Chinese title (H3b owns >=48px)",
      run(q6_display).returncode == 0, run(q6_display).stdout)
q6_ok = deck(S8 + '<h2 class="t">\u4e2d\u6807\u9898\u5b57\u8ddd\u6d4b\u8bd5</h2></section>',
             ".t{font-size:38px;letter-spacing:0.01em}")
check("Q6 stays quiet on a non-negative Chinese title", run(q6_ok).returncode == 0, run(q6_ok).stdout)

# Q7: a Latin-only body stack on Chinese copy fires; adding Noto Sans SC passes.
q7_bad = deck(S8 + '<p class="t">\u8fd9\u662f\u4e00\u6bb5\u4e2d\u6587\u6b63\u6587\u3002</p></section>',
              ".t{font-size:18px;line-height:1.6;font-family:'Inter',sans-serif}")
q7_run = run(q7_bad)
check("Q7 fires when the Chinese body stack names no Chinese family",
      q7_run.returncode == 1 and "[Q7]" in q7_run.stdout, q7_run.stdout)
q7_ok = deck(S8 + '<p class="t">\u8fd9\u662f\u4e00\u6bb5\u4e2d\u6587\u6b63\u6587\u3002</p></section>',
             ".t{font-size:18px;line-height:1.6;font-family:'Inter','Noto Sans SC',sans-serif}")
check("Q7 stays quiet once the stack carries a Chinese family", run(q7_ok).returncode == 0, run(q7_ok).stdout)

# Q8: mixed CJK/Latin at display size needs text-autospace on an assembled deck.
def _assembled_q8(css_body: str) -> Path:
    f = tmp / f"q8-{abs(hash(css_body)) % 100000}.html"
    f.write_text(
        '<!doctype html><html lang="zh-CN"><head><style>/* html-ppt :: base.css */\n'
        '.deck{position:relative;width:1920px;height:1080px}'
        '.slide{position:absolute;inset:0}'
        f'{css_body}</style></head><body><div class="deck">'
        '<section class="slide"><h1 class="t">\u53d1\u6761Fatiao\u624b\u518c</h1></section></div></body></html>',
        encoding="utf-8")
    return f

q8_bad = _assembled_q8(".t{font-size:54px}")
q8_run = run(q8_bad)
check("Q8 fires on mixed CJK/Latin at display size without text-autospace",
      q8_run.returncode == 1 and "[Q8]" in q8_run.stdout, q8_run.stdout)
q8_ok = _assembled_q8("body{text-autospace:normal}\n.t{font-size:54px}")
check("Q8 stays quiet when text-autospace:normal is declared", run(q8_ok).returncode == 0, run(q8_ok).stdout)
q8_off = _assembled_q8("body{text-autospace:no-autospace}\n.t{font-size:54px}")
check("Q8 fires on an explicit no-autospace override",
      run(q8_off).returncode == 1 and "[Q8]" in run(q8_off).stdout, run(q8_off).stdout)
# Allowlist: a bare (non-assembled) template has no resolvable cascade, so Q8 is silent.
q8_bare = deck(S8 + '<h1 class="t" style="font-size:54px">\u53d1\u6761Fatiao\u624b\u518c</h1></section>')
check("Q8 is silent on a bare template (no inlined design system to judge)",
      run(q8_bare).returncode == 0, run(q8_bare).stdout)
check("each new rule carries a fix hint and fix class",
      all(lint.FIX_HINTS.get(r) and lint.FIX_CLASS_OF.get(r) for r in ("Q5", "Q6", "Q7", "Q8")),
      "")

print()
if failures:
    print(f"test_lint_r10: {failures} failure(s)")
    sys.exit(1)
print("test_lint_r10: OK")
