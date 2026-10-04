#!/usr/bin/env python3
"""Issue #7 P0/P1 acceptance tests for the fatiao-slides entry point.

Covers: doctor, stats, the removal of the style picker (L1: `slots` / `--check-copy`
rejected, no `cover-*.html` generator survives), lint --json /
--fix-plan (R02), the P1 forwarding subcommands (R06 fit / R07 review / R08 emit+render),
the inlining gate in `check` (R16) and the docs/scripts consistency gate (R03/R04).
Every command runs through the real launcher so the interpreter-resolution path is
exercised too.

    python tests/test_deck_entry.py
"""

from __future__ import annotations

import base64
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LAUNCHER = ROOT / "deck.sh" if sys.platform != "win32" else ROOT / "deck.ps1"
PY = sys.executable

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def run(*args: str, cwd: Path | None = None) -> subprocess.CompletedProcess:
    if sys.platform == "win32" and LAUNCHER.suffix == ".ps1":
        cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(LAUNCHER), *args]
    else:
        cmd = ["sh", str(LAUNCHER), *args]
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", cwd=str(cwd or ROOT))


def gate_rules(path: Path, cwd: Path | None = None) -> set[str]:
    """The rule ids `deck.py check` reports for `path` (empty when it is fully green)."""
    return set(re.findall(r"^\s*\[([A-Za-z0-9]+)\]", run("check", str(path), cwd=cwd).stdout, re.M))

def scaffold_count() -> int:
    """How many pages `scaffold` now plans for the default audience.

    The starter sequence is planned (P1), so a test that needs the page count asks the
    planner instead of pinning the retired 5-page constant.
    """
    probe = subprocess.run([PY, str(ROOT / "scripts" / "deck.py"), "plan", "--audience", "exec"],
                           capture_output=True, text=True, encoding="utf-8", errors="replace",
                           cwd=str(tmp))
    try:
        return len(json.loads(probe.stdout)["pages"])
    except Exception:  # noqa: BLE001 - the probe is best-effort; the tests below are the assertion
        return 0

tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-test-"))

# ── doctor / stats ────────────────────────────────────────────────────────
doctor = run("doctor")
check("doctor exits 0", doctor.returncode == 0, doctor.stderr[-200:])
check("doctor prints python=, version=, python-pptx=",
      "python=" in doctor.stdout and "version=" in doctor.stdout and "python-pptx=" in doctor.stdout,
      doctor.stdout[:200])

# ── doctor must survive a STALE sibling skill (issue #7 P0-2 — found on the real
# machine): a present-but-older fatiao-docs makes office.resolve_office_cli() raise
# AttributeError, which used to escape doctor and exit 1 with a traceback. The helper's
# own contract is "never raises -- doctor must keep working without it", so the office
# backend has to degrade to MISSING instead. ─────────────────────────────────────
stale_root = tmp / "stale-skills"
shutil.copytree(ROOT / "scripts", stale_root / "fatiao-slides" / "scripts")
stale_office = stale_root / "fatiao-docs" / "scripts" / "office"
stale_office.mkdir(parents=True)
(stale_office / "soffice.py").write_text(
    "# stale sibling: this older office.soffice has no resolve_office_cli()\n"
    "\n"
    "def something_else() -> None:\n"
    "    return None\n",
    encoding="utf-8",
)
stale = subprocess.run(
    [PY, str(stale_root / "fatiao-slides" / "scripts" / "deck.py"), "doctor"],
    capture_output=True, text=True, encoding="utf-8", errors="replace",
)
check("doctor survives a stale sibling office module (exit 0)", stale.returncode == 0, stale.stderr[-300:])
check("doctor degrades the office backend to MISSING instead of crashing",
      "libreoffice=MISSING" in stale.stdout, stale.stdout[:300])
check("doctor still reports python/version/python-pptx with a stale sibling",
      all(k in stale.stdout for k in ("python=", "version=", "python-pptx=")), stale.stdout[:200])

stats = run("stats")
pairs = dict(line.split("=", 1) for line in stats.stdout.strip().split("\n") if "=" in line)
check("stats prints the five catalog counts",
      {"themes", "display_face", "families", "single_page", "full_decks"} <= set(pairs),
      stats.stdout)
for key in ("themes", "families"):
    if key in pairs:
        check(f"stats {key} is a positive int", pairs[key].isdigit() and int(pairs[key]) > 0, pairs[key])

# ── the style picker is gone (L1) ─────────────────────────────────────
# `slots` used to write three `preview/cover-N.html` files and `--check-copy` policed
# their visible text. The whole flow is retired, so these are REVERSE assertions: the
# subcommand must be rejected and no generator may survive in scripts/.
gone = run("slots", "--out", str(tmp / "preview"), cwd=tmp)
check("`slots` is no longer a subcommand (argparse rejects it)",
      gone.returncode != 0 and "invalid choice" in gone.stderr, gone.stderr[-200:])
gone_copy = run("slots", "--check-copy", str(tmp / "deck.html"), cwd=tmp)
check("`slots --check-copy` is rejected too",
      gone_copy.returncode != 0 and "invalid choice" in gone_copy.stderr, gone_copy.stderr[-200:])
scripts_src = "\n".join(p.read_text(encoding="utf-8") for p in sorted((ROOT / "scripts").glob("*.py")))
check("no script generates cover-*.html previews (or the slots.json index)",
      "cover-{" not in scripts_src and "slots.json" not in scripts_src,
      "a preview generator survived in scripts/")
for _dead in ("write_style_slots", "pick_style_slots", "check_copy", "fill_slots",
              "_expand_copy_paths", "cmd_slots", "_run_assemble_escaped"):
    check(f"removed helper {_dead} is gone from scripts/", f"def {_dead}" not in scripts_src)

# ── lint --json / --fix-plan ─────────────────────────────────────────────
bad = tmp / "bad.html"
bad.write_text(
    '<!doctype html><html><head><style>.grad{background-clip:text}</style></head><body>'
    '<section class="slide" data-page="1" style="position:relative">'
    '<h1 class="grad" style="font-size:96px;line-height:1.0">x</h1>'
    '<p style="color:#abcdef">y</p></section></body></html>',
    encoding="utf-8",
)
json_run = run("lint", str(bad), "--json")
try:
    payload = json.loads(json_run.stdout)
    ok_json = True
except Exception as exc:  # noqa: BLE001
    payload = {}
    ok_json = False
    print("json parse error:", exc)
check("lint --json parses", ok_json)
issues = payload.get("files", [{}])[0].get("issues", []) if ok_json else []
check("lint --json finds the injected violations", len(issues) >= 3, str(len(issues)))
check("every issue carries severity/slide/description/suggested_fix",
      all({"severity", "slide", "description", "suggested_fix"} <= set(i) for i in issues))
check("H5 (no .deck canvas) is a blocker", any(i["rule"] == "H5" and i["severity"] == "blocker" for i in issues))

plan = run("lint", str(bad), "--fix-plan")
check("lint --fix-plan prints non-minor issues with a fix line",
      plan.returncode == 1 and "fix:" in plan.stdout and "[H3a:major]" in plan.stdout, plan.stdout[:200])

# a clean deck passes both channels
clean = tmp / "clean.html"
clean.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1"><h1 style="color:var(--fg)">ok</h1>'
    '</section></div></body></html>',
    encoding="utf-8",
)
check("clean deck passes lint", run("lint", str(clean)).returncode == 0)
check("clean deck passes check", run("check", str(clean)).returncode == 0)

# ── P1 lanes through the single entry: fit / emit / render / review ──────
fit_list = run("fit", "list")
check("fit list prints the slot contracts",
      fit_list.returncode == 0 and "hero-number" in fit_list.stdout and "asym-2-1" in fit_list.stdout,
      fit_list.stderr[-200:])
fit_json = run("fit", "list", "--json")
try:
    contracts = json.loads(fit_json.stdout)
    ok_contracts = isinstance(contracts, list) and {c["family"] for c in contracts} >= {"hero-number", "asym-2-1"}
except Exception as exc:  # noqa: BLE001
    contracts, ok_contracts = [], False
    print("fit list --json parse error:", exc)
check("fit list --json parses", ok_contracts, fit_json.stdout[:160])

copy_bad = tmp / "copy-bad.json"
copy_bad.write_text(json.dumps({"metric": "12ms", "headline": "长" * 200}), encoding="utf-8")
fit_bad = run("fit", "validate", "hero-number", str(copy_bad))
check("fit validate fails over-cap copy and keeps the geometry",
      fit_bad.returncode == 1 and "geometry untouched" in fit_bad.stdout, fit_bad.stdout[-200:])
copy_good = tmp / "copy-good.json"
copy_good.write_text(json.dumps({"metric": "12ms", "headline": "冷启动 12ms"}), encoding="utf-8")
check("fit validate passes copy within capacity",
      run("fit", "validate", "hero-number", str(copy_good)).returncode == 0)

deck = tmp / "rt" / "deck.html"
deck.parent.mkdir(parents=True, exist_ok=True)
scaffold = run("scaffold", "--audience", "tech-share", "--out", str(deck), cwd=tmp)
check("scaffold writes a deck", scaffold.returncode == 0 and deck.is_file(), scaffold.stderr[-200:])
deck_json = deck.parent / "deck.json"
emit = run("emit", "json", str(deck), "--out", str(deck_json), cwd=tmp)
check("emit json writes a block document", emit.returncode == 0 and deck_json.is_file(), emit.stderr[-200:])
try:
    doc = json.loads(deck_json.read_text(encoding="utf-8"))
    expected = len(re.findall(r'data-page="\d+"', deck.read_text(encoding="utf-8")))
    ok_doc = (expected > 0 and len(doc.get("slides", [])) == expected
              and all("family" in s for s in doc["slides"]))
except Exception as exc:  # noqa: BLE001
    ok_doc = False
    print("emit json parse error:", exc)
check("emitted document carries one entry per slide", ok_doc)
roundtrip = deck.parent / "roundtrip.html"
render = run("render", "--from-json", str(deck_json), "--out", str(roundtrip), cwd=tmp)
check("render --from-json rewrites the deck", render.returncode == 0 and roundtrip.is_file(), render.stderr[-200:])
check("untouched HTML -> JSON -> HTML round trip is byte-identical",
      roundtrip.is_file() and roundtrip.read_bytes() == deck.read_bytes())

review_dir = deck.parent / "review"
review_render = run("review", "render", str(deck), "--out", str(review_dir), cwd=tmp)
if review_render.returncode == 2:
    check("review render reports no Chromium instead of downloading one",
          "no Chromium" in review_render.stderr, review_render.stderr[-200:])
else:
    check("review render screenshots and measures every page",
          review_render.returncode == 0 and (review_dir / "render.json").is_file(),
          review_render.stderr[-300:])
finalize = run("review", "finalize", "--out", str(review_dir), cwd=tmp)
check("review finalize is blocked before any page verdict", finalize.returncode == 1,
      finalize.stdout[-200:] + finalize.stderr[-200:])

# ── R16: un-inlined local image blocks delivery ──────────────────────────
img_dir = tmp / "imgflow"
img_dir.mkdir()
png = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
(img_dir / "shot.png").write_bytes(png)
img_html = img_dir / "deck.html"
img_html.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1"><img src="shot.png" alt="x"></section></div></body></html>',
    encoding="utf-8",
)
gated = run("check", str(img_html), cwd=img_dir)
check("check fails while a local image is not inlined",
      gated.returncode == 1 and "not inlined" in gated.stderr, gated.stderr[-200:])
inlined = run("inline", str(img_html), cwd=img_dir)
check("inline exits 0", inlined.returncode == 0, inlined.stderr[-200:])
check("inline rewrote the file to a data URL", "data:image/png;base64," in img_html.read_text(encoding="utf-8"))
check("check passes after inlining", run("check", str(img_html), cwd=img_dir).returncode == 0)

# ── V5 repair: exact stats/rule-range gates + flag-order parsing ─────────
def _load(name: str, rel: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


cons = _load("fatiao_consistency_v5", "scripts/check_consistency.py")
assemble = _load("fatiao_assemble_v5", "scripts/assemble_deck.py")
cat_stats = assemble.stats()
skill_text = (ROOT / "SKILL.md").read_text(encoding="utf-8")

pristine = cons.stat_claim_problems(skill_text, cat_stats, "SKILL.md")
check("stats gate is clean on the pristine SKILL.md", pristine == [], str(pristine[:2]))
for label, old, new in (
    ("stats line families=37", "families=37", "families=36"),
    ("bold **39 themes**", "**86 themes**", "**36 themes**"),
    ("heading ### The 27 families", "### The 37 families", "### The 38 families"),
    ("phrase 25 of them carry their own display face", "72 of them carry their own display face", "24 of them carry their own display face"),
    ("bold **61 single-page layouts**", "**61 single-page layouts**", "**60 single-page layouts**"),
    ("bold id list all **39** ids", "lists all **86** ids", "lists all **36** ids"),
    ("family-pages total", "The 37 are the 23 family pages", "The 38 are the 24 family pages"),
    ("family-pages split", "the 23 family pages", "the 24 family pages"),
    ("family-pages phrase replaced", "The 37 are the 23 family pages", "38 are the 24"),
):
    mutated = skill_text.replace(old, new)
    if mutated == skill_text:
        check(f"stats gate: {label} mutation applies", False, f"{old!r} not found in SKILL.md")
    else:
        found = cons.stat_claim_problems(mutated, cat_stats, "SKILL.md")
        check(f"stats gate catches {label}", bool(found), str(found[:1]))

# The hard-rule range the docs state must equal the range lint-deck.py actually enforces
# (H1-H8 today). Derive it from RULE_ORDER rather than hardcoding a number, so a rule
# added to the linter without a doc update turns this red instead of staying ever-green.
lint = _load("fatiao_lint_v5", "scripts/lint-deck.py")
lint_base = {m.group(0) for m in (re.match(r"H\d+", r) for r in lint.RULE_ORDER) if m}
lint_top = max(int(b[1:]) for b in lint_base)
check("SKILL.md's stated hard-rule range matches lint-deck.py's RULE_ORDER",
      {int(n) for n in re.findall(r"H1\s*[–—-]\s*H(\d+)", skill_text)} == {lint_top},
      f"SKILL.md range vs RULE_ORDER top={lint_top}")
check(f"rule-range gate catches H1-H{lint_top - 1} while lint enforces H1-H{lint_top}",
      bool(cons.lint_range_problems(f"see H1–H{lint_top - 1}", lint_top, "references/x.md")))
check(f"rule-range gate accepts the enforced H1-H{lint_top}",
      cons.lint_range_problems(f"see H1–H{lint_top}", lint_top, "references/x.md") == [])
check("rule-range gate requires SKILL.md to state the range",
      bool(cons.lint_range_problems("no range here", lint_top, "SKILL.md", required=True)))

# the gates must read every reference doc, not just SKILL.md (the verifier's blind spot)
range_doc = tmp / "range-doc.md"
range_doc.write_text("All rules H1–H5 apply.\n", encoding="utf-8")
bare_doc = tmp / "bare-doc.md"
bare_doc.write_text("python scripts/review.py render deck.html\n", encoding="utf-8")
real_doc_files = cons.doc_files
cons.doc_files = lambda: [range_doc]
range_problems: list[str] = []
cons.check_lint_rules(range_problems)
cons.doc_files = lambda: [bare_doc]
bare_problems: list[str] = []
cons.check_no_bare_python(bare_problems)
cons.doc_files = real_doc_files
check("rule-range gate scans reference docs too",
      any("range-doc.md" in p for p in range_problems), str(range_problems))
check("bare-python gate scans reference docs too",
      any("bare-doc.md" in p for p in bare_problems), str(bare_problems))
check("bare-python gate catches the unquoted form",
      bool(cons.find_bare_python("python scripts/review.py render deck.html")))
check("bare-python gate catches the quoted form",
      bool(cons.find_bare_python('python "C:\\x\\python.exe" -c 1')))
check("bare-python gate ignores prose and python-pptx",
      cons.find_bare_python("has no `python` on PATH; python-pptx is preinstalled") == [])

flag_first = run("lint", "--json", str(clean))
check("lint --json FILE (flag before the file) works", flag_first.returncode == 0, flag_first.stderr[-200:])
check("check --json FILE (flag before the file) works",
      run("check", "--json", str(clean)).returncode == 0)
limited = run("check", str(clean), "--limit", "5")
check("check FILE --limit 5 does not treat 5 as a path",
      limited.returncode == 0 and "not a file" not in limited.stderr, limited.stderr[-200:])
limited = run("check", "--limit", "5", str(clean))
check("check --limit 5 FILE works",
      limited.returncode == 0 and "not a file" not in limited.stderr, limited.stderr[-200:])
check("check still fails the bad deck with --limit", run("check", str(bad), "--limit", "5").returncode == 1)

# ── V5 repair r2: quote-aware image gate + R16 alt/4MB/24MB ──
img2 = tmp / "imggate2"
img2.mkdir()
(img2 / "shot.png").write_bytes(png)
gt = img2 / "gt.html"
gt.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1">'
    '<img alt="Growth > Churn" src="shot.png"></section></div></body></html>',
    encoding="utf-8",
)
gt_gate = run("check", str(gt), cwd=img2)
check("check scans a <img> whose attribute value contains '>' (quote-aware)",
      gt_gate.returncode == 1 and "not inlined" in gt_gate.stderr and "gt.html:1" in gt_gate.stderr,
      gt_gate.stderr[-200:])
gt_inline = run("inline", str(gt), cwd=img2)
check("inline fixes exactly what that gate blocks (R16 remedy is not a no-op)",
      gt_inline.returncode == 0 and "shot.png" in gt_inline.stdout, gt_inline.stdout[-200:])
check("check passes after that inline", run("check", str(gt), cwd=img2).returncode == 0)

noalt = img2 / "noalt.html"
noalt.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body><div class="deck">'
    '<section class="slide" data-page="1"><img src="data:image/png;base64,AAAA"></section>'
    '</div></body></html>',
    encoding="utf-8",
)
noalt_gate = run("check", str(noalt), cwd=img2)
check("check requires an alt attribute on a real <img>",
      noalt_gate.returncode == 1 and "no alt" in noalt_gate.stderr, noalt_gate.stderr[-200:])

# budgets are constants, so scale them instead of writing a 70MB fixture
deck_mod = _load("fatiao_deck_v5", "scripts/deck.py")
deck_mod.IMG_MAX_BYTES = 100
deck_mod.DOC_MAX_BYTES = 150
budget = img2 / "budget.html"
budget.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body><div class="deck">'
    '<section class="slide" data-page="1"><img alt="a" src="data:image/png;base64,' + "A" * 160 + '">'
    '<img alt="b" src="data:image/png;base64,' + "A" * 160 + '"></section></div></body></html>',
    encoding="utf-8",
)
budget_problems = deck_mod.check_images([str(budget)])
check("check enforces the per-image 4MB budget (scaled)",
      any("per-image budget" in p for p in budget_problems), str(budget_problems))
check("check enforces the 24MB document budget (scaled)",
      any("document budget" in p for p in budget_problems), str(budget_problems))

# (L1) `slots --theme` (rejected-and-silently-dropped) and `slots --title` (<title>
# escaping) used to be asserted here. Both call a subcommand and an assemble_deck flag
# that no longer exist, so the cases are deleted rather than kept ever-green. The
# surviving reverse assertions live in the style-picker block above; no user copy
# reaches <title> any more (scaffold generates it internally).

# the starter carries prose <img> mentions and placeholders - the gate must stay quiet
# The assembled deck must be clean of every gate but Q14: P4's 8pt-grid gate fires on the
# spacing values baked into `templates/single-page/*` (P2's files), so the plan cannot make
# them green without editing another lane's assets. Asserting `<= {"Q14"}` documents the
# cross-lane gap and stays green once P6/P2 snap those templates.
scaffold_rules = gate_rules(deck, tmp)
check("scaffold output passes check (only the P4xP2 Q14 template gap may remain)",
      scaffold_rules <= {"Q14"}, str(sorted(scaffold_rules)))

# ── D-1: the image gate + inline cover every documented local-image path ──
d1 = tmp / "d1"
d1.mkdir()
(d1 / "logo.png").write_bytes(png)

def d1_page(name: str, body: str) -> Path:
    path = d1 / name
    path.write_text(
        '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
        + body + "</body></html>",
        encoding="utf-8",
    )
    return path

D1_CASES = (
    ("data-logo", '<body data-logo="logo.png"><div class="deck">'
                  '<section class="slide" data-page="1"><h1>hi</h1></section></div></body>'),
    ("CSS url() in a style attribute", '<div class="deck"><section class="slide" data-page="1" '
                                     'style="background-image:url(logo.png)"><h1>hi</h1></section></div>'),
    ("CSS url() in a style block", '<div class="deck"><section class="slide" data-page="1">'
                                 '<style>.hero{background-image:url("logo.png")}</style>'
                                 '<div class="hero"></div></section></div>'),
    ("SVG <image href>", '<div class="deck"><section class="slide" data-page="1">'
                        '<svg viewBox="0 0 10 10"><image href="logo.png"/></svg></section></div>'),
    ("srcset", '<div class="deck"><section class="slide" data-page="1">'
              '<img srcset="logo.png 1x" alt="x"></section></div>'),
)
for index, (label, body) in enumerate(D1_CASES):
    page = d1_page(f"shape-{index}.html", body)
    gated = run("check", str(page), cwd=d1)
    check(f"check gates a local {label}",
          gated.returncode == 1 and "is not inlined" in gated.stderr, gated.stderr[-200:])
    inl = run("inline", str(page), cwd=d1)
    try:
        inl_doc = json.loads(inl.stdout)
    except Exception:  # noqa: BLE001
        inl_doc = {}
    check(f"inline rewrites the local {label} (the prescription is not a no-op)",
          inl.returncode == 0 and inl_doc.get("inlined") == ["logo.png"]
          and "data:image/png;base64," in page.read_text(encoding="utf-8"),
          inl.stdout[-200:] + inl.stderr[-200:])
    check(f"check passes after inlining the local {label}",
          run("check", str(page), cwd=d1).returncode == 0)

check("check accepts an un-inlined data-logo when the logo file does not exist (missing file is reported, not crashed)",
      "references a missing file" in run("check", str(d1_page(
          "shape-broken.html", '<body data-logo="nope.png"><div class="deck">'
          '<section class="slide" data-page="1">x</section></div></body>')), cwd=d1).stderr)
check("check leaves in-page url(#fragment) paint refs alone",
      run("check", str(d1_page(
          "shape-fragment.html", '<div class="deck"><section class="slide" data-page="1" '
          'style="fill:url(#grad)">x</section></div>')), cwd=d1).returncode == 0)

# ── D-1 follow-up: comments / script strings are prose, not shipped refs ──
# lint-deck.py and the render gate ignore comments and `<script>` bodies; the R16
# widening had started gating references inside them, so a commented-out image
# blocked delivery for markup the browser never renders.
prose = tmp / "prose"
prose.mkdir()
(prose / "real.png").write_bytes(png)
PROSE_CASES = {
    "a commented-out <img>": '<!-- <img src="old.png" alt="x"> -->',
    "a commented-out data-logo": '<!-- <body data-logo="old.png"> -->',
    "a commented-out CSS url() style block": '<!-- <style>.old{background:url(old.png)}</style> -->',
    "a commented-out SVG <image>": '<!-- <svg><image href="old.png"/></svg> -->',
    "a CSS comment inside a real style block": '<style>/* background:url(old.png) */ .x{color:red}</style>',
    "a style= string inside an inlined script": '<script>const t = \'style="background:url(old.png)"\';</script>',
}
for index, (label, fragment) in enumerate(PROSE_CASES.items()):
    page = prose / f"prose-{index}.html"
    page.write_text(
        '<!doctype html><html><head><style>body{margin:0}</style></head><body><div class="deck">'
        '<section class="slide" data-page="1">' + fragment + "<h1>ok</h1></section></div></body></html>",
        encoding="utf-8",
    )
    held = run("check", str(page), cwd=prose)
    check(f"check ignores {label} (the browser never requests it)",
          held.returncode == 0, held.stderr[-200:])

mixed = prose / "mixed.html"
mixed.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body><div class="deck">'
    '<section class="slide" data-page="1"><style>.real{background:url(real.png)}</style>'
    '<!-- <style>.old{background:url(old.png)}</style> --><h1>ok</h1></section></div></body></html>',
    encoding="utf-8",
)
mixed_check = run("check", str(mixed), cwd=prose)
check("check still gates the real reference, and only it",
      mixed_check.returncode == 1 and mixed_check.stderr.count("is not inlined") == 1
      and "real.png" in mixed_check.stderr and "old.png" not in mixed_check.stderr,
      mixed_check.stderr[-200:])
mixed_inline = run("inline", str(mixed), cwd=prose)
mixed_text = mixed.read_text(encoding="utf-8")
check("inline rewrites the real reference and leaves the commented one alone",
      mixed_inline.returncode == 0 and "data:image/png;base64," in mixed_text
      and 'url(old.png)' in mixed_text, mixed_inline.stdout[-200:])
check("check passes after inlining the real reference",
      run("check", str(mixed), cwd=prose).returncode == 0)

# ── D-3: {{placeholder}} is skipped; the old triple brace still is ──
for braces in ("{{hero_image}}", "{{{hero_image}}}"):
    page = d1_page(f"placeholder-{len(braces)}.html",
                   '<div class="deck"><section class="slide" data-page="1">'
                   f'<img src="{braces}" alt="x"></section></div>')
    held = run("check", str(page), cwd=d1)
    check(f"check skips the {braces[0:2]} placeholder (no gate, no no-op remedy)",
          held.returncode == 0, held.stderr[-200:])

# ── D-6: bad inputs print one actionable line instead of a traceback ──
d6 = tmp / "d6"
d6.mkdir()
(d6 / "not-json.txt").write_text("x", encoding="utf-8")
(d6 / "good.json").write_text(json.dumps({"metric": "1", "headline": "h"}), encoding="utf-8")
(d6 / "bin.html").write_bytes(b"<!doctype html><body>\xff\xfe</body>")
D6_CASES = (
    (["fit", "report", "missing.html"], "no such file"),
    (["fit", "validate", "hero-number", "missing.json"], "no such file"),
    (["fit", "validate", "hero-number", str(d6 / "not-json.txt")], "not valid JSON"),
    (["fit", "validate", "nope-family", str(d6 / "good.json")], "no slot contract"),
    (["lint", str(d6 / "bin.html")], "UTF-8"),
    (["inline", str(d6 / "bin.html")], "UTF-8"),
    (["check", str(d6 / "bin.html")], "UTF-8"),
    (["emit", "json", str(d6 / "bin.html")], "UTF-8"),
    (["render", "--from-json", str(d6 / "not-json.txt"), "--out", str(d6 / "x.html")],
     "not valid JSON"),
)
for args, needle in D6_CASES:
    res = run(*args)
    check(f"deck.py {' '.join(args[:2])} reports a bad input in one line",
          res.returncode != 0 and "Traceback" not in res.stderr and needle in res.stderr,
          repr(res.stderr[-200:]))

# ── D-7: consistency fails a doc that names a nonexistent deck.py subcommand ──
fake_doc = tmp / "deck-subcommands.md"
fake_doc.write_text("Run `deck.py verify slides.html`, then `deck.py check slides.html`.\n",
                    encoding="utf-8")
real_doc_files = cons.doc_files
cons.doc_files = lambda: [fake_doc]
sub_problems: list[str] = []
sub_seen = cons.check_deck_subcommands(sub_problems, deck_mod)
cons.doc_files = real_doc_files
check("consistency gate fails a doc naming a nonexistent deck.py subcommand",
      sub_seen == 2 and any("deck.py verify" in p for p in sub_problems)
      and not any("deck.py check" in p for p in sub_problems), str(sub_problems))
real_sub_problems: list[str] = []
cons.check_deck_subcommands(real_sub_problems, deck_mod)
check("consistency gate accepts every deck.py subcommand the real docs name",
      real_sub_problems == [], str(real_sub_problems))
# the gate only counts if the real run wires it: a helper that main() forgets is blind
cons_source = (ROOT / "scripts" / "check_consistency.py").read_text(encoding="utf-8")
check("check_consistency main() wires the deck.py subcommand gate",
      "check_deck_subcommands(problems, deck)" in cons_source)

# ── D-2: the commands review.py prints back are launcher commands, never a
# bare interpreter (issue #7 F01: the target machine has no python on PATH) ──
review_mod = _load("fatiao_review_d2", "scripts/review.py")
check("review.py launcher() names the shipped launcher",
      review_mod.launcher() in ("deck.sh", "deck.ps1"), review_mod.launcher())
check("review.py prescriptions are launcher commands",
      review_mod.prescribe("review render d.html").startswith(
          review_mod.launcher() + " review render"))
check("review.py source never invokes a bare python interpreter",
      cons.find_bare_python((ROOT / "scripts" / "review.py").read_text(encoding="utf-8")) == [])

# ── D repair r1: <source srcset>, unquoted attrs, loop closure, budgets ──
d9 = tmp / "d9"
d9.mkdir()
(d9 / "hero.png").write_bytes(png)
(d9 / "logo.png").write_bytes(png)
(d9 / "logo.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'/>", encoding="utf-8")
(d9 / "icons.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'/>", encoding="utf-8")
(d9 / "font.woff2").write_bytes(b"wOF2" + b"\x00" * 16)
(d9 / "font.eot").write_bytes(b"eot")

def d9_page(name: str, body: str) -> Path:
    path = d9 / name
    path.write_text(
        '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
        + body + "</body></html>",
        encoding="utf-8",
    )
    return path

def d9_cycle(page: Path):
    first = run("check", str(page), cwd=d9)
    inl = run("inline", str(page), cwd=d9)
    try:
        doc = json.loads(inl.stdout)
    except Exception:  # noqa: BLE001
        doc = {}
    return first, doc, run("check", str(page), cwd=d9)

pic = d9_page("picture.html", '<div class="deck"><section class="slide" data-page="1">'
              '<picture><source srcset="hero.png"><img src="data:image/png;base64,AAAA" alt="x">'
              "</picture></section></div>")
first, doc, last = d9_cycle(pic)
check("check gates a <source srcset> candidate",
      first.returncode == 1 and "hero.png" in first.stderr and "is not inlined" in first.stderr,
      first.stderr[-200:])
check("inline rewrites the <source srcset> candidate",
      doc.get("inlined") == ["hero.png"] and "data:image/png;base64," in pic.read_text(encoding="utf-8"),
      str(doc))
check("check passes after inlining the <source srcset>", last.returncode == 0, last.stderr[-200:])

unq = d9_page("unquoted.html", '<body data-logo=hero.png><div class="deck">'
              '<section class="slide" data-page="1"><img srcset=hero.png alt="x"></section></div></body>')
first, doc, last = d9_cycle(unq)
check("check gates unquoted data-logo and srcset attributes",
      first.returncode == 1 and first.stderr.count("is not inlined") == 2, first.stderr[-200:])
check("inline rewrites both unquoted references",
      doc.get("inlined") == ["hero.png", "hero.png"], str(doc))
check("check passes after inlining the unquoted references", last.returncode == 0, last.stderr[-200:])

only = d9_page("srcset-only.html", '<div class="deck"><section class="slide" data-page="1">'
               '<img srcset="hero.png 1x"></section></div>')
first = run("check", str(only), cwd=d9)
check("check requires alt on a srcset-only <img>",
      first.returncode == 1 and "no alt attribute" in first.stderr, first.stderr[-200:])
run("inline", str(only), cwd=d9)
after = run("check", str(only), cwd=d9)
check("the alt-less srcset-only <img> still fails after inlining (no silent pass)",
      after.returncode == 1 and "no alt attribute" in after.stderr
      and "is not inlined" not in after.stderr, after.stderr[-200:])

# a CSS url() the inline pass cannot rewrite must not loop: check -> inline -> check
for name, css in (("woff2", "font.woff2"), ("fragment", "icons.svg#star"), ("query", "logo.png?v=2")):
    page = d9_page(f"url-{name}.html", '<div class="deck"><section class="slide" data-page="1" '
                   f'style="background-image:url({css})"><h1>x</h1></section></div>')
    first, doc, last = d9_cycle(page)
    check(f"check gates CSS url({css})",
          first.returncode == 1 and "is not inlined" in first.stderr, first.stderr[-200:])
    check(f"inline rewrites CSS url({css}) - the prescribed remedy is not a no-op",
          doc.get("inlined") == [css], str(doc))
    check(f"check -> inline -> check converges for url({css})", last.returncode == 0, last.stderr[-200:])

eot = d9_page("url-eot.html", '<div class="deck"><section class="slide" data-page="1" '
              'style="background-image:url(font.eot)"><h1>x</h1></section></div>')
first = run("check", str(eot), cwd=d9)
check("an un-inlinable reference is named as such, without an inline hint",
      first.returncode == 1 and "cannot be inlined" in first.stderr
      and "run: deck.py inline" not in first.stderr, first.stderr[-200:])

# the 4MB/24MB budgets cover the widened shapes, not just <img src>
big_url = "data:image/png;base64," + "A" * 160
style_budget = d9_page("budget-style.html", '<div class="deck"><section class="slide" data-page="1" '
                       f'style="background-image:url({big_url});color:url({big_url})"><h1>x</h1></section></div>')
budget_problems = deck_mod.check_images([str(style_budget)])
check("check enforces the per-image budget on CSS url() data URLs (scaled)",
      sum("per-image budget" in p for p in budget_problems) == 2, str(budget_problems))
check("check enforces the document budget on CSS url() data URLs (scaled)",
      any("document budget" in p for p in budget_problems), str(budget_problems))
srcset_budget = d9_page("budget-srcset.html", '<div class="deck"><section class="slide" data-page="1">'
                        f'<img srcset="{big_url} 1x" alt="x"></section></div>')
check("check enforces the per-image budget on a srcset data URL (scaled)",
      any("per-image budget" in p for p in deck_mod.check_images([str(srcset_budget)])),
      str(deck_mod.check_images([str(srcset_budget)])))

# the D-7 scan is case-sensitive like the dispatcher: `deck.py Check` fails at runtime
case_doc = tmp / "deck-subcommands-case.md"
case_doc.write_text("Run `deck.py Check slides.html`, then `deck.py check slides.html`.\n", encoding="utf-8")
real_doc_files = cons.doc_files
cons.doc_files = lambda: [case_doc]
case_problems: list[str] = []
case_seen = cons.check_deck_subcommands(case_problems, deck_mod)
cons.doc_files = real_doc_files
check("consistency gate catches a mixed-case deck.py subcommand (`deck.py Check`)",
      case_seen == 2 and any("deck.py Check" in p for p in case_problems)
      and not any("deck.py check" in p for p in case_problems), str(case_problems))

# ...and the launcher forms the docs actually use are scanned too: `"$SKILL/deck.sh"
# verify` reads like a command but does not exist
launcher_doc = tmp / "deck-subcommands-launcher.md"
launcher_doc.write_text(
    'Run `"$SKILL/deck.sh" verify slides.html`, then `deck.ps1 check slides.html`.\n',
    encoding="utf-8")
real_doc_files = cons.doc_files
cons.doc_files = lambda: [launcher_doc]
launcher_problems: list[str] = []
launcher_seen = cons.check_deck_subcommands(launcher_problems, deck_mod)
cons.doc_files = real_doc_files
check("consistency gate catches a nonexistent deck.sh subcommand",
      launcher_seen == 2 and any("deck.sh verify" in p for p in launcher_problems)
      and not any("deck.ps1 check" in p for p in launcher_problems), str(launcher_problems))
real_sub_problems2: list[str] = []
cons.check_deck_subcommands(real_sub_problems2, deck_mod)
check("consistency gate accepts every launcher subcommand the real docs name",
      real_sub_problems2 == [], str(real_sub_problems2))

# ── D-4/D-5: the docs match the gates they describe ──
skill_now = (ROOT / "SKILL.md").read_text(encoding="utf-8")
delivery_block = skill_now[skill_now.index("## Delivery"):skill_now.index("### Block model")]
check("SKILL.md Delivery diagram runs deck.py check (the image gate), not lint alone",
      "deck.py check" in delivery_block and "deck.py lint" not in delivery_block,
      delivery_block[:120].replace("\n", " / "))
review_now = (ROOT / "references" / "review.md").read_text(encoding="utf-8")
review_diagram = review_now[:review_now.index("## 1. Commands")]
check("references/review.md Delivery diagram runs deck.py check before the render gate",
      "deck.py check" in review_diagram and "deck.py lint" not in review_diagram)
block_model = skill_now[skill_now.index("### Block model"):skill_now.index("## Existing .pptx")]
check("SKILL.md qualifies the byte-identical round-trip claim for --measured",
      "byte-identical **without `--measured`**" in block_model
      and "data-x/y/w/h" in block_model
      and "position:absolute;left/top/width/height" in block_model,
      block_model[:200].replace("\n", " / "))
images_bullet = [line for line in skill_now.split("\n") if line.startswith("6. **Images:**")][0]
check("SKILL.md Images bullet names the widened gate set truthfully",
      "`srcset` candidate on `<img>` or `<source>`" in images_bullet
      and "alt-less `<img>`" in images_bullet and "`srcset`-only one counts" in images_bullet
      and "`inline` pass also cover" in images_bullet,
      images_bullet[:160])

# ── D repair r6: srcset commas, inline masking, JSON truth ──
r6 = tmp / "r6"
r6.mkdir()
for name in ("a.png", "b.png", "draft.png", "btn.png", "bg.png", "poster.png"):
    (r6 / name).write_bytes(png)
(r6 / "style.css").write_text("body{}", encoding="utf-8")
(r6 / "app.js").write_text("// x", encoding="utf-8")

def r6_page(name: str, body: str, body_attrs: str = "") -> Path:
    path = r6 / name
    path.write_text(
        '<!doctype html><html><head><style>body{margin:0}</style></head><body'
        + body_attrs + ">" + body + "</body></html>",
        encoding="utf-8",
    )
    return path

# D-NEW1: `a.png 1x,b.png 2x` is a two-candidate srcset; the whitespace-only split
# read `1x,b.png` as a URL, reported a missing file and never named the real one.
srcset_comma = r6_page(
    "srcset-comma.html",
    '<div class="deck"><section class="slide" data-page="1">'
    '<img srcset="a.png 1x,b.png 2x" alt="x"></section></div>',
)
comma_check = run("check", str(srcset_comma), cwd=r6)
check("D-NEW1 check reads comma-separated srcset candidates (names b.png, not `1x,b.png`)",
      comma_check.returncode == 1 and "b.png" in comma_check.stderr
      and "1x,b.png" not in comma_check.stderr, comma_check.stderr[-300:])
comma_inline = run("inline", str(srcset_comma), cwd=r6)
try:
    comma_doc = json.loads(comma_inline.stdout)
except Exception:  # noqa: BLE001
    comma_doc = {}
check("D-NEW1 inline rewrites both comma-separated candidates",
      comma_doc.get("inlined") == ["a.png", "b.png"], comma_inline.stdout[-300:])
check("D-NEW1 check -> inline -> check converges for the comma form",
      run("check", str(srcset_comma), cwd=r6).returncode == 0)

# (L1) D-NEW2 used to pin `--check-copy`'s glob/directory expansion. The whole
# capability is retired (`slots` is rejected above), so its cases are deleted rather
# than kept ever-green.

# D-NEW3: inline must mask comments/scripts the way check does.
prose_only = r6_page(
    "inline-mask-prose.html",
    '<div class="deck"><section class="slide" data-page="1">'
    '<!-- <img src="draft.png" alt="x"> -->'
    "<script>const s = '<img src=\"draft.png\" alt=\"x\">';</script>"
    '<h1>ok</h1></section></div>',
)
check("D-NEW3 check ignores the commented/scripted <img>",
      run("check", str(prose_only), cwd=r6).returncode == 0)
prose_inline = run("inline", str(prose_only), cwd=r6)
prose_after = prose_only.read_text(encoding="utf-8")
check("D-NEW3 inline leaves a prose-only reference completely alone",
      prose_inline.returncode == 0 and "data:image/png" not in prose_after
      and '<!-- <img src="draft.png" alt="x"> -->' in prose_after,
      prose_inline.stdout[-300:])
masked_page = r6_page(
    "inline-mask.html",
    '<div class="deck"><section class="slide" data-page="1">'
    '<!-- <img src="draft.png" alt="x"> -->'
    "<script>const s = '<img src=\"draft.png\" alt=\"x\">';</script>"
    '<img src="a.png" alt="real"></section></div>',
)
masked_inline = run("inline", str(masked_page), cwd=r6)
masked_after = masked_page.read_text(encoding="utf-8")
check("D-NEW3 inline rewrites the real <img> and leaves the prose copies alone",
      masked_inline.returncode == 0 and "data:image/png;base64," in masked_after
      and '<!-- <img src="draft.png" alt="x"> -->' in masked_after
      and "<script>const s = '<img src=\"draft.png\" alt=\"x\">';</script>" in masked_after
      and masked_after.count("data:image/png") == 1,
      masked_inline.stdout[-300:])
try:
    masked_doc = json.loads(masked_inline.stdout)
except Exception:  # noqa: BLE001
    masked_doc = {}
check("D-NEW3 inline reports only the real reference (prose copies stay off the budget)",
      masked_doc.get("inlined") == ["a.png"], str(masked_doc.get("inlined")))

# D-NEW4: check --json must carry the image-gate failure on the JSON channel.
json_page = r6_page(
    "json-deck.html",
    '<div class="deck"><section class="slide" data-page="1"><img src="a.png" alt="x"></section></div>',
)
json_check = run("check", "--json", str(json_page), cwd=r6)
try:
    json_payload = json.loads(json_check.stdout)
except Exception:  # noqa: BLE001
    json_payload = {}
check("D-NEW4 check --json exits 1 on the image gate", json_check.returncode == 1, json_check.stderr[-200:])
check("D-NEW4 the JSON channel carries the image-gate failure",
      json_payload.get("image_gate", {}).get("pass") is False
      and bool(json_payload.get("image_gate", {}).get("problems")),
      str(json_payload.get("image_gate")))
check("D-NEW4 the file entry is not pass:true while the gate failed",
      bool(json_payload.get("files")) and json_payload["files"][0].get("pass") is False
      and int(json_payload.get("totals", {}).get("issues", 0)) >= 1,
      str(json_payload.get("totals")))
missing_json = run("check", "--json", str(r6 / "absent.html"), cwd=r6)
try:
    missing_payload = json.loads(missing_json.stdout)
except Exception:  # noqa: BLE001
    missing_payload = {}
check("D-NEW4 a missing file is not double-counted in the JSON totals",
      missing_json.returncode == 1
      and missing_payload.get("image_gate", {}).get("pass") is False
      and int(missing_payload.get("totals", {}).get("issues", 0)) == 1,
      str(missing_payload.get("totals")))

# D-NEW5: the static gate must cover the same local-reference shapes the render gate refuses.
review_mod_r6 = _load("fatiao_review_r6", "scripts/review.py")
D_NEW5_CASES = (
    ("video poster", '<video poster="poster.png"></video>', "", True),
    ("input type=image src", '<input type="image" src="btn.png" alt="go">', "", True),
    ("body background", '<div class="deck"><section class="slide" data-page="1"><h1>x</h1></section></div>',
     ' background="bg.png"', True),
    ("link rel=stylesheet", '<link rel="stylesheet" href="style.css">'
     '<div class="deck"><section class="slide" data-page="1"><h1>x</h1></section></div>', "", False),
    ("script src", '<div class="deck"><section class="slide" data-page="1">'
     '<script src="app.js"></script><h1>x</h1></section></div>', "", False),
)
for index, (label, body, attrs, inlinable) in enumerate(D_NEW5_CASES):
    page = r6_page(f"five-{index}.html", body, attrs)
    gate = run("check", str(page), cwd=r6)
    expected = "is not inlined" if inlinable else "cannot be inlined"
    check(f"D-NEW5 check gates a local {label} like the render gate does",
          gate.returncode == 1 and expected in gate.stderr, gate.stderr[-300:])
    check(f"D-NEW5 the render gate refuses the same {label} (parity)",
          review_mod_r6.local_asset_problem(page.read_text(encoding="utf-8")) is not None)
    inl = run("inline", str(page), cwd=r6)
    if inlinable:
        check(f"D-NEW5 inline rewrites the {label}; check -> inline -> check converges",
              inl.returncode == 0 and run("check", str(page), cwd=r6).returncode == 0,
              inl.stdout[-200:])
    else:
        check(f"D-NEW5 the {label} stays red with the explicit reason (no no-op remedy)",
              run("check", str(page), cwd=r6).returncode == 1
              and "cannot be inlined" in run("check", str(page), cwd=r6).stderr)

# D-NEW6: printed prescriptions must name the launcher, never a bare sibling script.
stale_deck = r6 / "stale-deck.html"
stale_deck.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1"><h1>x</h1></section></div>'
    "</body></html>",
    encoding="utf-8",
)
stale_render = r6 / "stale-render.json"
stale_render.write_text(json.dumps({"pages": [], "deck_sha": "0" * 40,
                                    "canvas": {"w": 1920, "h": 1080}}), encoding="utf-8")
stale_emit = run("emit", "json", str(stale_deck), "--measured", str(stale_render),
                 "--out", str(r6 / "stale.json"), cwd=r6)
check("D-NEW6 a stale --measured prescription names the launcher, not review.py",
      stale_emit.returncode != 0 and f"{review_mod_r6.launcher()} review render" in stale_emit.stderr
      and "review.py render" not in stale_emit.stderr, stale_emit.stderr[-300:])
assemble_src = (ROOT / "scripts" / "assemble_deck.py").read_text(encoding="utf-8")
check("D-NEW6 assemble_deck's printed remedy routes through the launcher helper",
      "assemble_deck.py --list-layouts" not in assemble_src and "def launcher()" in assemble_src)

# D-NEW7: the documented recovery line.
wrote_page = r6_page(
    "wrote-deck.html",
    '<div class="deck"><section class="slide" data-page="1"><img src="a.png" alt="x"></section></div>',
)
wrote_inline = run("inline", str(wrote_page), cwd=r6)
check("D-NEW7 inline prints `wrote <path> (<bytes>)`",
      wrote_inline.returncode == 0 and f"wrote {wrote_page}" in wrote_inline.stderr
      and "bytes)" in wrote_inline.stderr, wrote_inline.stderr[-200:])

# D-NEW8: every doc that calls the skill through $SKILL must define it.
for doc_name in ("SKILL.md", "references/authoring-guide.md", "references/blocks.md",
                 "references/slots.md", "references/themes.md"):
    doc_text = (ROOT / doc_name).read_text(encoding="utf-8")
    if "$SKILL" not in doc_text and "$env:SKILL" not in doc_text:
        continue
    check(f"D-NEW8 {doc_name} defines $SKILL where it uses it",
          bool(re.search(r"(?m)^\s*(?:export\s+)?SKILL=|" + r"\$env:SKILL\s*=", doc_text)),
          doc_name)
skill_var_problems: list[str] = []
skill_var_fn = getattr(cons, "check_skill_variable_docs", None)
if skill_var_fn:
    skill_var_fn(skill_var_problems)
check("D-NEW8 the consistency gate enforces the $SKILL definition",
      skill_var_fn is not None and skill_var_problems == [], str(skill_var_problems))

# D-NEW9: lint's exit code must not report a missing file as a pass; each launcher's
# no-python text must name exactly the candidates it probes (deck.ps1 included — it is
# the Windows entry point, where the fabricated `knowledge|pyruntime` text used to live).
missing_lint = run("lint", str(r6 / "does-not-exist.html"), cwd=r6)
check("D-NEW9 deck.py lint fails a missing file (as --json and check already do)",
      missing_lint.returncode == 1, missing_lint.stderr[-200:])
diag_fn = getattr(cons, "check_launcher_diagnostics", None)
diag_problems: list[str] = []
if diag_fn:
    diag_fn(diag_problems)
check("D-NEW9 both launchers' no-python text names every candidate they probe",
      diag_fn is not None and diag_problems == [], str(diag_problems))

sh_src = (ROOT / "deck.sh").read_text(encoding="utf-8")
ps_src = (ROOT / "deck.ps1").read_text(encoding="utf-8")

def _diag_problems(name: str, mutated: str) -> list[str]:
    root = tmp / f"launcher-{name.replace('.', '-')}"
    root.mkdir(exist_ok=True)
    (root / "deck.sh").write_text(sh_src, encoding="utf-8")
    (root / "deck.ps1").write_text(ps_src, encoding="utf-8")
    (root / name).write_text(mutated, encoding="utf-8")
    found: list[str] = []
    if diag_fn:
        diag_fn(found, root)
    return found

mut_sh = sh_src.replace(
    'echo "  \\$HOME/.local/share/Fatiao/knowledge/runtime/venv/bin/python3" >&2\n', "")
check("D-NEW9 the gate catches a candidate omitted from deck.sh's no-python text",
      bool(_diag_problems("deck.sh", mut_sh)), str(_diag_problems("deck.sh", mut_sh)))

mut_ps = ps_src.replace(
    "  `$env:APPDATA\\Fatiao\\pyruntime\\pbs\\extracted\\python\\python.exe\n", "")
check("D-NEW9 the gate catches a candidate omitted from deck.ps1's no-python text",
      bool(_diag_problems("deck.ps1", mut_ps)), str(_diag_problems("deck.ps1", mut_ps)))

fake_ps = ps_src.replace(
    "  `$env:APPDATA\\Fatiao\\knowledge\\runtime\\pbs\\extracted\\python\\python.exe\n",
    "  `$env:APPDATA\\Fatiao\\knowledge|pyruntime\\pbs\\extracted\\python\\python.exe\n")
check("D-NEW9 the gate catches the fabricated `knowledge|pyruntime` deck.ps1 path",
      bool(_diag_problems("deck.ps1", fake_ps)), str(_diag_problems("deck.ps1", fake_ps)))

# ── payload attributes vs real references (round-7 follow-up) ─────────────
# A `src=` inside ANOTHER attribute's value is not an attribute of the tag. The
# text-level ref regexes read one anyway, so an `iframe srcdoc` payload was reported as
# `iframe src "&#39;a.png&#39;&gt;"` - a garbage path plus a false "missing file" - and
# the masked-document variable collided with the tag-local one, which silently disabled
# the whole `<link rel=stylesheet>` pass.
payload_dir = tmp / "payload"
payload_dir.mkdir()
(payload_dir / "a.png").write_bytes(b"x")
(payload_dir / "srcdoc.html").write_text(
    '<div class="deck" data-w="1920" data-h="1080"><section class="slide" data-page="1">'
    '<iframe srcdoc="&lt;img src=&#39;a.png&#39;&gt;"></iframe></section></div>', encoding="utf-8")
sr = run("check", str(payload_dir / "srcdoc.html"))
sr_text = sr.stdout + sr.stderr
check("a srcdoc payload is not read as the iframe's own src attribute",
      "&#39;" not in sr_text and "&gt;" not in sr_text, sr_text[-300:])
check("a local file inside srcdoc is named with a hand-inlining remedy",
      sr.returncode == 1 and "srcdoc" in sr_text and "a.png" in sr_text
      and "by hand" in sr_text, sr_text[-300:])
sr_missing = payload_dir / "srcdoc-missing.html"
sr_missing.write_text(
    '<div class="deck" data-w="1920" data-h="1080"><section class="slide" data-page="1">'
    '<iframe srcdoc="&lt;img src=&#39;nope.png&#39;&gt;"></iframe></section></div>', encoding="utf-8")
res = run("check", str(sr_missing))
check("a missing file inside srcdoc is reported as missing",
      res.returncode == 1 and "nope.png" in (res.stdout + res.stderr), (res.stdout + res.stderr)[-200:])
inline_srcdoc = run("inline", str(payload_dir / "srcdoc.html"))
payload = json.loads(inline_srcdoc.stdout)
check("inline reports the srcdoc reference as a skip with the reason",
      not payload["inlined"] and any("srcdoc" in s.get("reason", "") for s in payload["skipped"]),
      json.dumps(payload)[:200])
after = run("check", str(payload_dir / "srcdoc.html"))
check("check -> inline -> check converges on the unfixable srcdoc reference",
      after.returncode == 1 and "a.png" in (after.stdout + after.stderr), (after.stdout + after.stderr)[-200:])

shapes_dir = tmp / "shapes"
shapes_dir.mkdir()
for name, body in (
        ("video", '<video poster="a.png"></video>'),
        ("input", '<input type="image" src="a.png">'),
        ("link", '<link rel="stylesheet" href="t.css">'),
        ("script", '<script src="s.js"></script>'),
        ("source", '<picture><source src="a.png"></picture>'),
        ("payload", '<div title="see src=ghost.png"></div>')):
    (shapes_dir / f"{name}.html").write_text(
        '<div class="deck" data-w="1920" data-h="1080"><section class="slide" data-page="1">'
        f'{body}</section></div>', encoding="utf-8")
shapes_dir.joinpath("a.png").write_bytes(b"x")
for name in ("video", "input", "link", "script", "source"):
    res = run("check", str(shapes_dir / f"{name}.html"))
    check(f"check names the {name} reference", res.returncode == 1,
          (res.stdout + res.stderr)[-160:])
payload_only = run("check", str(shapes_dir / "payload.html"))
check("a src= inside another attribute's payload is not a reference",
      payload_only.returncode == 0 and "ghost.png" not in (payload_only.stdout + payload_only.stderr),
      (payload_only.stdout + payload_only.stderr)[-200:])

# ── consistency gate ─────────────────────────────────────────────────────
consistency = subprocess.run([PY, str(ROOT / "scripts" / "check_consistency.py")], capture_output=True, text=True, encoding="utf-8", errors="replace")
check("docs/scripts consistency gate is green", consistency.returncode == 0,
      consistency.stdout[-400:] + consistency.stderr[-200:])

# ── S1 launcher pin: structural, so a here-string copy or a bypass call fails ──
ps1_text = (ROOT / "deck.ps1").read_text(encoding="utf-8")
check("launcher gate accepts the real deck.ps1", cons._ps1_wrapper_problems(ps1_text) == [],
      str(cons._ps1_wrapper_problems(ps1_text)[:2]))
pin_line = "    $env:PYTHONIOENCODING = 'utf-8'"
here = ps1_text.replace(pin_line, '    $note = @"\n' + pin_line + '\n"@\n    $env:PYTHONIOENCODING = $previous', 1)
if here == ps1_text:
    check("launcher gate mutation applies (pin assignment line)", False, f"{pin_line!r} not found")
else:
    check("launcher gate fails when the pin is only a here-string literal",
          any("inside Invoke-DeckPython" in p for p in cons._ps1_wrapper_problems(here)),
          str(cons._ps1_wrapper_problems(here)[:2]))
call_line = "        Invoke-DeckPython { & $c $deck @deckArgs }"
direct = ps1_text.replace(call_line, "        & $c $deck @deckArgs", 1)
if direct == ps1_text:
    check("launcher gate mutation applies (first wrapper call line)", False, f"{call_line!r} not found")
else:
    check("launcher gate fails when a call bypasses Invoke-DeckPython",
          any("outside Invoke-DeckPython" in p for p in cons._ps1_wrapper_problems(direct)),
          str(cons._ps1_wrapper_problems(direct)[:2]))

# ── L6: restyle / swap / pages (single-page surgery) ─────────────────────
# The three editing commands reuse deck.py's own loaders (`_style_block`, the
# assemble_deck section loader, the slotfit contract helpers), so these cases run the
# real subcommands end to end and assert both halves: the markup that changed and the
# markup that was copied through untouched.
edit_dir = tmp / "l6"
edit_dir.mkdir()
edit_deck = edit_dir / "deck.html"
made = run("scaffold", "--audience", "tech-share", "--out", str(edit_deck), cwd=edit_dir)
edit_pages = (re.findall(r'data-page="(\d+)"', edit_deck.read_text(encoding="utf-8"))
              if edit_deck.is_file() else [])
check("L6 fixture: scaffold writes a planned deck (>=6 pages)",
      made.returncode == 0 and len(edit_pages) >= 6, made.stderr[-200:])

def visible_text(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    head_end = text.index("</head>")  # a CSS comment mentions `<body`; only the tag counts
    tag = re.search(r"<body\b[^>]*>", text[head_end:])
    body = text[head_end + tag.end():] if tag else text
    return " ".join(re.sub(r"<[^>]+>", " ", body).split())

text_before = visible_text(edit_deck)

restyled = edit_dir / "deck.aurora.html"
rs = run("restyle", str(edit_deck), "--theme", "aurora", "--out", str(restyled), cwd=edit_dir)
restyled_text = restyled.read_text(encoding="utf-8") if restyled.is_file() else ""
check("restyle exits 0, writes the output and prints `wrote`",
      rs.returncode == 0 and restyled.is_file() and "wrote" in rs.stdout, rs.stderr[-200:])
check("restyle replaces the theme marker and not the content",
      "/* theme: aurora" in restyled_text and "/* theme: poster-acid" not in restyled_text)
check("restyle keeps every page's text identical", visible_text(restyled) == text_before)
check("restyle output passes check (only Q14 template gap allowed)",
      gate_rules(restyled, edit_dir) <= {"Q14"}, str(sorted(gate_rules(restyled, edit_dir))))
rlist = run("restyle", "--list")
check("restyle --list prints the theme ids", rlist.returncode == 0 and "aurora" in rlist.stdout,
      rlist.stderr[-160:])
check("restyle rejects an unknown theme with a coded error",
      "E_THEME_UNKNOWN" in run("restyle", str(edit_deck), "--theme", "nope",
                               "--out", str(edit_dir / "x.html"), cwd=edit_dir).stderr)
check("restyle without --theme or --list is a coded usage error",
      "E_USAGE" in run("restyle", str(edit_deck), "--out", str(edit_dir / "x.html"),
                       cwd=edit_dir).stderr)
nomarker = edit_dir / "nomarker.html"
nomarker.write_text(
    '<!doctype html><html><head><style>body{margin:0}</style></head><body>'
    '<div class="deck"><section class="slide" data-page="1">x</section></div></body></html>',
    encoding="utf-8",
)
check("restyle refuses a deck with no theme marker",
      "E_DECK_NO_THEME_BLOCK" in run("restyle", str(nomarker), "--theme", "aurora",
                                     "--out", str(edit_dir / "n.html"), cwd=edit_dir).stderr)
default_rs = run("restyle", "deck.html", "--theme", "dracula", cwd=edit_dir)
check("restyle default output is a sibling file, never the input",
      default_rs.returncode == 0 and (edit_dir / "deck.restyle.html").is_file()
      and "/* theme: poster-acid" in edit_deck.read_text(encoding="utf-8"),
      default_rs.stderr[-200:])
inplace_file = edit_dir / "inplace.html"
shutil.copyfile(edit_deck, inplace_file)
run("restyle", str(inplace_file), "--theme", "aurora", "--in-place", cwd=edit_dir)
check("restyle --in-place overwrites the input file",
      "/* theme: aurora" in inplace_file.read_text(encoding="utf-8"))

# swap: craft a page whose slot ids partly overlap the target family (hero-number),
# so the run exercises both the migrated and the dropped halves of the report.
swap_src = edit_dir / "swap-src.html"
custom_page = (
    '<section data-page="2" class="slide" data-family="hero-number">\n'
    '<div data-slot="metric">7x</div>\n'
    '<h2 data-slot="headline">跨家族迁移</h2>\n'
    '<p data-slot="wild">新家族没有这个槽位</p>\n'
    '</section>'
)
custom_html, replaced = re.subn(r'<section data-page="2".*?</section>', custom_page,
                                edit_deck.read_text(encoding="utf-8"), count=1, flags=re.S)
check("L6 fixture: crafted swap source", replaced == 1)
swap_src.write_text(custom_html, encoding="utf-8")
swapped = edit_dir / "swapped.html"
sw = run("swap", str(swap_src), "--slide", "2", "--family", "hero-number",
         "--out", str(swapped), cwd=edit_dir)
swapped_text = swapped.read_text(encoding="utf-8") if swapped.is_file() else ""
check("swap migrates matching slots by data-slot id",
      sw.returncode == 0 and "7x" in swapped_text and "跨家族迁移" in swapped_text,
      sw.stderr[-200:])
check("swap lists the dropped field on stderr", "dropped slot 'wild'" in sw.stderr, sw.stderr[-200:])
check("swap does not silently keep the un-migratable text", "新家族没有这个槽位" not in swapped_text)
# The crafted swap forces two hero-number pages (a Q3 repeat) - a hand edit the planner
# cannot prevent; only the template-owned Q14 and that Q3 may remain.
check("swap output passes check (template Q14, hand-edit Q3 allowed)",
      gate_rules(swapped, edit_dir) <= {"Q14", "Q3"}, str(sorted(gate_rules(swapped, edit_dir))))
check("swap out-of-range slide is a coded error",
      "E_SLIDE_RANGE" in run("swap", str(edit_deck), "--slide", "99", "--family", "chart-bars",
                             "--out", str(edit_dir / "s.html"), cwd=edit_dir).stderr)
check("swap unknown family is a coded error",
      "E_FAMILY_UNKNOWN" in run("swap", str(edit_deck), "--slide", "1", "--family", "nope-family",
                                "--out", str(edit_dir / "s.html"), cwd=edit_dir).stderr)
# A source page with no data-slot fields cannot be migrated at all; the run must say so
# instead of replacing the page silently.
noslot_src = edit_dir / "noslot-src.html"
plain_page = ('<section data-page="2" class="slide"><h1>纯文本页</h1><p>没有槽位</p></section>')
noslot_html, noslot_replaced = re.subn(r'<section data-page="2".*?</section>', plain_page,
                                       edit_deck.read_text(encoding="utf-8"), count=1, flags=re.S)
check("L6 fixture: crafted no-slot source", noslot_replaced == 1)
noslot_src.write_text(noslot_html, encoding="utf-8")
noslot = run("swap", str(noslot_src), "--slide", "2", "--family", "chart-bars",
             "--out", str(edit_dir / "noslot.html"), cwd=edit_dir)
check("swap warns when the source page has no data-slot fields",
      noslot.returncode == 0 and "no data-slot fields" in noslot.stderr, noslot.stderr[-200:])

# pages: move / delete / insert all renumber data-page continuously, and the result
# still passes the real gate.
def pages_of(path: Path) -> list[str]:
    return re.findall(r'data-page="(\d+)"', path.read_text(encoding="utf-8"))

pg_del = edit_dir / "pg-del.html"
pd = run("pages", str(edit_deck), "--delete", "2", "--out", str(pg_del), cwd=edit_dir)
check("pages --delete removes one page and renumbers continuously",
      pd.returncode == 0 and pages_of(pg_del) == [str(i) for i in range(1, len(edit_pages))],
      str(pages_of(pg_del)))
check("pages --delete output passes check (only Q14 template gap allowed)",
      gate_rules(pg_del, edit_dir) <= {"Q14"}, str(sorted(gate_rules(pg_del, edit_dir))))
pg_mv = edit_dir / "pg-mv.html"
pm = run("pages", str(edit_deck), "--move", "1:3", "--out", str(pg_mv), cwd=edit_dir)
check("pages --move renumbers continuously",
      pm.returncode == 0 and pages_of(pg_mv) == [str(i) for i in range(1, len(edit_pages) + 1)],
      str(pages_of(pg_mv)))
check("pages --move output passes check (only Q14 template gap allowed)",
      gate_rules(pg_mv, edit_dir) <= {"Q14"}, str(sorted(gate_rules(pg_mv, edit_dir))))
pg_ins = edit_dir / "pg-ins.html"
pi_run = run("pages", str(edit_deck), "--insert", "3", "--family", "chart-bars",
             "--out", str(pg_ins), cwd=edit_dir)
check("pages --insert adds a page and renumbers continuously",
      pi_run.returncode == 0 and pages_of(pg_ins) == [str(i) for i in range(1, len(edit_pages) + 2)],
      str(pages_of(pg_ins)))
# chart-bars carries a kicker; inserting it into a deck whose plan already used two pushes
# the deck past Q3's per-deck kicker budget - a hand edit, not the planner.
check("pages --insert output passes check (template Q14, hand-edit Q3 allowed)",
      gate_rules(pg_ins, edit_dir) <= {"Q14", "Q3"}, str(sorted(gate_rules(pg_ins, edit_dir))))
check("pages --delete out of range is a coded error",
      "E_SLIDE_RANGE" in run("pages", str(edit_deck), "--delete", "99",
                             "--out", str(edit_dir / "p.html"), cwd=edit_dir).stderr)
check("pages --move out of range is a coded error",
      "E_SLIDE_RANGE" in run("pages", str(edit_deck), "--move", "0:1",
                             "--out", str(edit_dir / "p.html"), cwd=edit_dir).stderr)
check("pages --insert without --family is a coded error",
      "E_USAGE" in run("pages", str(edit_deck), "--insert", "3",
                       "--out", str(edit_dir / "p.html"), cwd=edit_dir).stderr)
check("pages requires exactly one operation (argparse)",
      run("pages", str(edit_deck), "--out", str(edit_dir / "p.html"), cwd=edit_dir).returncode == 2)

# ── P1: the plan engine (deck.py plan, scaffold --variant/--plan) ─────────
plan_dir = tmp / "p1plan"
plan_dir.mkdir()
plan_run = run("plan", "--audience", "exec", "--out", "plan.json", cwd=plan_dir)
plan_doc = None
if plan_run.returncode == 0 and (plan_dir / "plan.json").is_file():
    plan_doc = json.loads((plan_dir / "plan.json").read_text(encoding="utf-8"))
check("plan writes a JSON plan with the documented keys",
      isinstance(plan_doc, dict) and set(plan_doc) >= {"audience", "theme", "density_rhythm", "pages"},
      plan_run.stderr[-200:])
plan_pages = plan_doc["pages"] if isinstance(plan_doc, dict) else []
check("plan pages carry n/family/role/perception/density/visual_event",
      bool(plan_pages) and all({"n", "family", "role", "perception", "density", "visual_event"} <= set(p)
                               for p in plan_pages), str(plan_pages[:1]))
check("plan density_rhythm mirrors the page densities",
      isinstance(plan_doc, dict) and plan_doc.get("density_rhythm") == [p["density"] for p in plan_pages])
check("plan covers >=6 distinct families with a visual event and an UNBOXED page",
      len({p["family"] for p in plan_pages}) >= 6
      and any(p["visual_event"] != "none" for p in plan_pages)
      and any(p["perception"] == "UNBOXED" for p in plan_pages),
      str([p["family"] for p in plan_pages]))
check("plan fixes cover first / closing last",
      bool(plan_pages) and plan_pages[0]["role"] == "cover" and plan_pages[-1]["role"] == "closing")
labelled = run("plan", "--audience", "exec", "--seed", "3", cwd=plan_dir)
try:
    labelled_doc = json.loads(labelled.stdout)
except Exception:  # noqa: BLE001
    labelled_doc = {}
check("plan prints the JSON on stdout when --out is omitted",
      isinstance(labelled_doc, dict) and len(labelled_doc.get("pages", [])) == len(plan_pages),
      labelled.stderr[-160:])
check("plan --seed is reproducible in a fresh cwd",
      json.loads(run("plan", "--audience", "exec", "--seed", "3", cwd=tmp).stdout)["pages"]
      == labelled_doc.get("pages"))

variant_dir = tmp / "p1variant"
variant_dir.mkdir()
v_deck = variant_dir / "v.html"
v_run = run("scaffold", "--audience", "exec", "--variant", "brutalist", "--out", str(v_deck),
            cwd=variant_dir)
check("scaffold forwards --variant to data-variant on the deck canvas",
      v_run.returncode == 0 and 'data-variant="brutalist"' in v_deck.read_text(encoding="utf-8"),
      v_run.stderr[-200:])
check("scaffold --variant writes one data-family per planned page",
      len(re.findall(r'data-family="[a-z0-9-]+"', v_deck.read_text(encoding="utf-8"))) == len(plan_pages))
check("scaffold rejects an unknown --variant",
      run("scaffold", "--audience", "exec", "--variant", "neon", "--out", str(variant_dir / "x.html"),
          cwd=variant_dir).returncode != 0)

plan_deck = variant_dir / "from-plan.html"
plan_scaffold = run("scaffold", "--plan", str(plan_dir / "plan.json"), "--out", str(plan_deck),
                    cwd=variant_dir)
check("scaffold consumes an explicit --plan file",
      plan_scaffold.returncode == 0 and plan_deck.is_file(), plan_scaffold.stderr[-200:])
check("scaffold --plan emits the plan's families page for page",
      [m for m in re.findall(r'data-family="([a-z0-9-]+)"', plan_deck.read_text(encoding="utf-8"))]
      == [p["family"] for p in plan_pages])
auto_deck = variant_dir / "auto.html"
auto = run("scaffold", "--audience", "exec", "--out", str(auto_deck), cwd=plan_dir)
check("scaffold --audience consumes a plan.json already in the cwd",
      auto.returncode == 0
      and [m for m in re.findall(r'data-family="([a-z0-9-]+)"', auto_deck.read_text(encoding="utf-8"))]
      == [p["family"] for p in plan_pages], auto.stderr[-200:])

# §2b P1-bis: seven audiences planned through the deck.py entrypoint in ONE cwd must
# not reskin each other (the engine's rule is asserted in test_plan.py; this pins the
# end-to-end CLI path, including the cross-audience `.deck-style.json` history).
xaud_dir = tmp / "p1bxaud"
xaud_dir.mkdir()
xaud_seqs: dict[str, list[str]] = {}
for _aud in ("exec", "tech-share", "pitch", "editorial", "social", "academic", "cyber"):
    _run = run("plan", "--audience", _aud, "--pages", "8", "--out", f"{_aud}.json", cwd=xaud_dir)
    try:
        xaud_seqs[_aud] = [p["family"] for p in
                           json.loads((xaud_dir / f"{_aud}.json").read_text(encoding="utf-8"))["pages"]]
    except Exception:  # noqa: BLE001
        xaud_seqs[_aud] = []
check("xref: every audience plans 8 pages via the CLI",
      all(len(v) == 8 for v in xaud_seqs.values()),
      str({k: len(v) for k, v in xaud_seqs.items()}))

def _lcs_overlap(a: list[str], b: list[str]) -> float:
    m = [[0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            m[i][j] = m[i - 1][j - 1] + 1 if a[i - 1] == b[j - 1] else max(m[i - 1][j], m[i][j - 1])
    return m[-1][-1] / max(len(a), len(b))

def _jaccard(a: list[str], b: list[str]) -> float:
    return len(set(a) & set(b)) / len(set(a) | set(b))

_names = list(xaud_seqs)
_reskins = []
for _i, _x in enumerate(_names):
    for _y in _names[_i + 1:]:
        if _jaccard(xaud_seqs[_x], xaud_seqs[_y]) >= 0.7 and _lcs_overlap(xaud_seqs[_x], xaud_seqs[_y]) >= 0.7:
            _reskins.append((_x, _y))
check("xref: no cross-audience pair reaches the 0.7 reskin bar (Jaccard AND LCS)",
      not _reskins, str(_reskins))
_xaud_roles: dict[str, list[str]] = {}
for _aud in _names:
    try:
        _xaud_roles[_aud] = [p["role"] for p in
                             json.loads((xaud_dir / f"{_aud}.json").read_text(encoding="utf-8"))["pages"]]
    except Exception:  # noqa: BLE001
        _xaud_roles[_aud] = []
check("xref: every audience still pins role cover first / closing last",
      all(r and r[0] == "cover" and r[-1] == "closing" for r in _xaud_roles.values()),
      str({k: (v[:1] + v[-1:]) for k, v in _xaud_roles.items()}))
check("xref: scaffold consumes a cross-audience plan.json from the shared cwd",
      run("scaffold", "--audience", "exec", "--out", str(xaud_dir / "x.html"), cwd=xaud_dir).returncode == 0)

print(f"\ntest_deck_entry: {'OK' if failures == 0 else str(failures) + ' FAILED'}")
raise SystemExit(1 if failures else 0)
