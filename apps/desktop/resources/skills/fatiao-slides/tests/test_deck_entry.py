#!/usr/bin/env python3
"""Issue #7 P0 acceptance tests for the fatiao-slides entry point.

Covers: doctor, stats, the filled cover slots + --check-copy (R05), lint --json /
--fix-plan (R02), the inlining gate in `check` (R16) and the docs/scripts
consistency gate (R03/R04). Every command runs through the real launcher so the
interpreter-resolution path is exercised too.

    python tests/test_deck_entry.py
"""

from __future__ import annotations

import base64
import json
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
    return subprocess.run(cmd, capture_output=True, text=True, cwd=str(cwd or ROOT))


tmp = Path(tempfile.mkdtemp(prefix="fatiao-slides-test-"))

# ── doctor / stats ────────────────────────────────────────────────────────
doctor = run("doctor")
check("doctor exits 0", doctor.returncode == 0, doctor.stderr[-200:])
check("doctor prints python=, version=, python-pptx=",
      "python=" in doctor.stdout and "version=" in doctor.stdout and "python-pptx=" in doctor.stdout,
      doctor.stdout[:200])

stats = run("stats")
pairs = dict(line.split("=", 1) for line in stats.stdout.strip().split("\n") if "=" in line)
check("stats prints the five catalog counts",
      {"themes", "display_face", "families", "single_page", "full_decks"} <= set(pairs),
      stats.stdout)
for key in ("themes", "families"):
    if key in pairs:
        check(f"stats {key} is a positive int", pairs[key].isdigit() and int(pairs[key]) > 0, pairs[key])

# ── slots: filled covers, no edit pass, --check-copy clean ───────────────
preview = tmp / "preview"
slots = run("slots", "--title", "把一件事讲清楚", "--subtitle", "季度回顾", "--author", "发条",
            "--date", "2026-09", "--out", str(preview), cwd=tmp)
check("slots exits 0", slots.returncode == 0, slots.stderr[-200:])
covers = sorted(preview.glob("cover-*.html"))
check("slots writes three covers", len(covers) == 3, str(covers))
check("slots writes slots.json", (preview / "slots.json").is_file())
if covers:
    first = covers[0].read_text(encoding="utf-8")
    check("cover carries the real title (no edit pass)", "把一件事讲清楚" in first)
    check("cover <title> is not the theme slug",
          "<title>把一件事讲清楚</title>" in first and "Slides ·" not in first.split("</title>")[0])
    check("fill_slots did not touch the canvas", 'class="deck"' in first and "1920" in first)
copy = run("slots", "--check-copy", *[str(c) for c in covers], cwd=tmp)
check("--check-copy passes on filled covers", copy.returncode == 0, copy.stderr[-200:])

legacy = tmp / "legacy"
run("slots", "--out", str(legacy), cwd=tmp)  # no copy: the old, theme-titled output
legacy_covers = sorted(legacy.glob("cover-*.html"))
legacy_check = run("slots", "--check-copy", *[str(c) for c in legacy_covers], cwd=tmp)
check("--check-copy fails on unfilled covers (theme slug in <title>)",
      legacy_check.returncode == 1 and "theme slug" in legacy_check.stderr, legacy_check.stderr[-200:])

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

# ── consistency gate ─────────────────────────────────────────────────────
consistency = subprocess.run([PY, str(ROOT / "scripts" / "check_consistency.py")], capture_output=True, text=True)
check("docs/scripts consistency gate is green", consistency.returncode == 0,
      consistency.stdout[-400:] + consistency.stderr[-200:])

print(f"\ntest_deck_entry: {'OK' if failures == 0 else str(failures) + ' FAILED'}")
raise SystemExit(1 if failures else 0)
