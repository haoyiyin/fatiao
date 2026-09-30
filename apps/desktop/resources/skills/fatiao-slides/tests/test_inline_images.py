#!/usr/bin/env python3
"""Test: inline_images.py rewrites <img src> to base64 in a deck and leaves the rest alone.

Run: python tests/test_inline_images.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "scripts" / "inline_images.py"

PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6300010000050001"
    "0d0a2db40000000049454e44ae426082"
)

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def run(html: Path, *args: str) -> dict:
    out = subprocess.run(
        [sys.executable, str(SCRIPT), str(html), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return json.loads(out.stdout)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "assets").mkdir()
    (root / "assets" / "shot.png").write_bytes(PNG)

    html = root / "deck.html"
    html.write_text(
        '<!doctype html><html><head><style>section{width:1280px}</style></head><body>\n'
        '<section data-page="1"><img src="assets/shot.png" alt="shot"></section>\n'
        '<section data-page="2"><img src=\'assets/shot.png\'><img src="https://x/y.png">'
        '<a href="assets/shot.png">link</a></section>\n'
        "</body></html>\n",
        encoding="utf-8",
    )

    summary = run(html)
    text = html.read_text(encoding="utf-8")
    check("img src inlined", "data:image/png;base64," in text)
    check("both quote styles handled", text.count("data:image/png;base64,") == 2, str(text.count("data:image/png;base64,")))
    check("remote img untouched", 'src="https://x/y.png"' in text)
    check("non-img href untouched", 'href="assets/shot.png"' in text, text[-300:])
    check("page sections survive", text.count('data-page="') == 2)
    check("inline style block survives", "width:1280px" in text)
    check("alt attribute survives", 'alt="shot"' in text)
    check("summary lists each distinct source once", summary["inlined"] == ["assets/shot.png"], str(summary))

    # repeat run must be a no-op (data urls are skipped)
    summary2 = run(html)
    check("second run inlines nothing", summary2["inlined"] == [], str(summary2))

    # cap
    html2 = root / "cap.html"
    html2.write_text('<img src="assets/shot.png">\n', encoding="utf-8")
    summary3 = run(html2, "--max-single-mb", "0.000001")
    check(
        "over-cap image skipped with reason",
        summary3["inlined"] == [] and "over single-image cap" in summary3["skipped"][0]["reason"],
        str(summary3),
    )
    check("over-cap file left unchanged", "assets/shot.png" in html2.read_text(encoding="utf-8"))

print(f"\n{'FAILED ' + str(failures) if failures else 'OK — inline_images'}")
sys.exit(1 if failures else 0)
