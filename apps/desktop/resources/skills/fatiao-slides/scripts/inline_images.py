#!/usr/bin/env python3
"""Inline local images referenced by <img src> into an HTML deck as base64 data URLs.

The web/PPT editor is sandboxed: it renders one self-contained HTML file with no
scripts and no network access, so every image must travel inside the file. Draft
with normal paths (`<img src="assets/shot.png">`), then run this once at the end.

    python scripts/inline_images.py deck.html [--max-single-mb 4] [--max-total-mb 24] [--dry-run]

Prints a JSON summary (inlined / skipped / byte sizes). Images over the caps are
reported and left as-is — the app's importer applies the same limits.

⚠️ Do not read the deck back into a model context after inlining.
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
from pathlib import Path

try:  # UTF-8 console + interpreter candidates; same directory as this script
    from runner import reconfigure_stdio
except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass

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

# <img ... src="..." ...> — both quote styles; only <img> tags are touched.
# `(?<![\w-])` = an attribute start: `\bsrc` also matched inside `data-src`, so an
# `<img data-src="lazy" src="real">` inlined the placeholder and left `src` alone.
IMG_TAG_RE = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
SRC_RE = re.compile(r"""(?<![\w-])src\s*=\s*(?P<q>["'])(?P<target>[^"']+)(?P=q)""", re.IGNORECASE)


def main() -> int:
    reconfigure_stdio()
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
    seen: dict[Path, str] = {}
    used = 0

    def patch_tag(tag: str) -> str:
        nonlocal used
        m = SRC_RE.search(tag)
        if not m:
            return tag
        target = m.group("target")
        if target.startswith(("http://", "https://", "data:")):
            return tag
        resolved = (path.parent / target).resolve()
        if not resolved.is_file():
            skipped.append({"path": target, "reason": "file not found"})
            return tag
        if resolved in seen:
            return tag[: m.start("target")] + seen[resolved] + tag[m.end("target") :]
        size = resolved.stat().st_size
        if size > single_cap:
            skipped.append({"path": target, "reason": f"{size} bytes over single-image cap"})
            return tag
        if used + size > total_cap:
            skipped.append({"path": target, "reason": "document total cap reached"})
            return tag
        mime = MIME_BY_EXT.get(resolved.suffix.lower())
        if mime is None:
            skipped.append({"path": target, "reason": f"unknown image type {resolved.suffix}"})
            return tag
        payload = base64.b64encode(resolved.read_bytes()).decode("ascii")
        data_url = f"data:{mime};base64,{payload}"
        seen[resolved] = data_url
        used += size
        inlined.append(target)
        return tag[: m.start("target")] + data_url + tag[m.end("target") :]

    out = IMG_TAG_RE.sub(lambda m: patch_tag(m.group(0)), src)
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
