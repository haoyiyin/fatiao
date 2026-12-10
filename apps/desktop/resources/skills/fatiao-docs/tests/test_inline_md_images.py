#!/usr/bin/env python3
"""Test: inline_md_images.py rewrites local links to base64 and honours the caps.

Run: python tests/test_inline_md_images.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "scripts" / "inline_md_images.py"

# 1x1 transparent PNG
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


def run(md: Path, *args: str) -> dict:
    out = subprocess.run(
        [sys.executable, str(SCRIPT), str(md), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(out.stdout)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "assets").mkdir()
    (root / "assets" / "pic.png").write_bytes(PNG)

    md = root / "doc.md"
    md.write_text(
        "# Title\n\n![shot](assets/pic.png)\n\n![remote](https://example.com/x.png)\n\n"
        "![inline](data:image/gif;base64,R0lGOD)\n\n![missing](assets/nope.png)\n",
        encoding="utf-8",
    )

    summary = run(md)
    text = md.read_text(encoding="utf-8")
    check("local image inlined", "data:image/png;base64," in text, text[:200])
    check("summary lists the inlined file", summary["inlined"] == ["assets/pic.png"], str(summary))
    check("remote url untouched", "https://example.com/x.png" in text)
    check("existing data url untouched", "data:image/gif;base64,R0lGOD" in text)
    check(
        "missing file reported, not invented",
        any(s["path"] == "assets/nope.png" and s["reason"] == "file not found" for s in summary["skipped"]),
        str(summary["skipped"]),
    )
    check("byte size grew after inlining", summary["bytes_after"] > summary["bytes_before"])

    # alt text and the rest of the file survive
    check("alt text preserved", "![shot](data:image/png;base64," in text)
    check("heading untouched", text.startswith("# Title"))

    # dry run must not write
    md2 = root / "dry.md"
    md2.write_text("![x](assets/pic.png)\n", encoding="utf-8")
    before = md2.read_text(encoding="utf-8")
    summary2 = run(md2, "--dry-run")
    check("dry run keeps the file unchanged", md2.read_text(encoding="utf-8") == before)
    check("dry run still reports the inline", summary2["inlined"] == ["assets/pic.png"] and summary2["dry_run"] is True)

    # single-image cap
    md3 = root / "cap.md"
    md3.write_text("![x](assets/pic.png)\n", encoding="utf-8")
    summary3 = run(md3, "--max-single-mb", "0.000001")
    check(
        "over-cap image is skipped, not truncated",
        summary3["inlined"] == [] and "over single-image cap" in summary3["skipped"][0]["reason"],
        str(summary3),
    )
    check("over-cap link left intact", "assets/pic.png" in md3.read_text(encoding="utf-8"))

print(f"\n{'FAILED ' + str(failures) if failures else 'OK — inline_md_images'}")
sys.exit(1 if failures else 0)
