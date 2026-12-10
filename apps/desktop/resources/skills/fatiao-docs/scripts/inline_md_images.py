#!/usr/bin/env python3
"""Inline local images into a Markdown file as base64 data URLs, in place.

Draft with ordinary links (`![chart](assets/chart.png)`), then run this once at the
end so the document is self-contained (that is also the shape the app's importer
expects). Limits mirror the importer: 4 MB per image, 24 MB per document — images
over the limit are reported and left as links rather than silently dropped.

    python scripts/inline_md_images.py doc.md [--max-single-mb 4] [--max-total-mb 24] [--dry-run]

Prints a JSON summary: {"inlined": [...], "skipped": [{"path": ..., "reason": ...}],
"bytes_before": N, "bytes_after": N}.

⚠️ Do not read the file back into a model context after inlining — the base64 will
flood it. Work on the Markdown source, run this last.
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
from pathlib import Path

MIME_BY_EXT = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}

# ![alt](target "optional title")
IMG_RE = re.compile(r"(!\[(?P<alt>[^\]]*)\]\()(?P<target>[^)\s]+)(?P<rest>\s+\"[^\"]*\")?(\))")


def should_skip(target: str) -> str | None:
    if target.startswith(("http://", "https://", "data:", "#", "mailto:")):
        return "not a local file"
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("file")
    ap.add_argument("--max-single-mb", type=float, default=4.0)
    ap.add_argument("--max-total-mb", type=float, default=24.0)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    path = Path(args.file)
    if not path.is_file():
        print(f"no such file: {path}", file=sys.stderr)
        return 2
    src = path.read_text(encoding="utf-8")
    before = len(src.encode("utf-8"))
    single_cap = int(args.max_single_mb * 1024 * 1024)
    total_cap = int(args.max_total_mb * 1024 * 1024)

    inlined: list[str] = []
    skipped: list[dict[str, str]] = []
    used = 0
    seen: dict[Path, str] = {}

    def repl(m: re.Match[str]) -> str:
        nonlocal used
        target = m.group("target")
        reason = should_skip(target)
        if reason:
            return m.group(0)
        resolved = (path.parent / target).resolve()
        if not resolved.is_file():
            skipped.append({"path": target, "reason": "file not found"})
            return m.group(0)
        if resolved in seen:
            data_url = seen[resolved]
        else:
            size = resolved.stat().st_size
            if size > single_cap:
                skipped.append({"path": target, "reason": f"{size} bytes over single-image cap"})
                return m.group(0)
            if used + size > total_cap:
                skipped.append({"path": target, "reason": "document total cap reached"})
                return m.group(0)
            mime = MIME_BY_EXT.get(resolved.suffix.lower())
            if mime is None:
                skipped.append({"path": target, "reason": f"unknown image type {resolved.suffix}"})
                return m.group(0)
            payload = base64.b64encode(resolved.read_bytes()).decode("ascii")
            data_url = f"data:{mime};base64,{payload}"
            seen[resolved] = data_url
            used += size
        inlined.append(target)
        return f"{m.group(1)}{data_url}{m.group('rest') or ''}{m.group(5)}"

    out = IMG_RE.sub(repl, src)
    after = len(out.encode("utf-8"))
    if not args.dry_run and out != src:
        path.write_text(out, encoding="utf-8")

    print(
        json.dumps(
            {
                "file": str(path),
                "inlined": inlined,
                "skipped": skipped,
                "bytes_before": before,
                "bytes_after": after,
                "dry_run": bool(args.dry_run),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
