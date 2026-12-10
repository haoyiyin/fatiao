#!/usr/bin/env python3
"""Structural PDF operations built on pypdf.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Subcommands
  info          container facts: pages, encryption, metadata, text-layer hint
  extract-text  page text to stdout or a file
  merge         concatenate inputs in the order given
  split         one output file per selected page
  rotate        rotate selected pages by 90/180/270 degrees
  extract-pages keep only the selected pages
  crop          set a CropBox/MediaBox on selected pages

Page selections accept Python-style ranges: "1", "1-3", "2,5,7-9", "3-".
Pages are 1-based on the command line and 0-based in the pypdf objects.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _pypdf():
    try:
        import pypdf  # noqa: PLC0415 - imported late so --help works without it
    except ImportError:
        sys.stderr.write(
            "pypdf is required for these operations: pip install pypdf\n"
        )
        raise SystemExit(2)
    return pypdf


def _reader(path):
    pypdf = _pypdf()
    reader = pypdf.PdfReader(str(path))
    if reader.is_encrypted:
        # Empty password covers the common "encrypted but not locked" case.
        try:
            reader.decrypt("")
        except Exception:
            pass
    return reader


def _total(reader) -> int:
    try:
        return len(reader.pages)
    except Exception:
        return 0


def parse_pages(spec: str | None, total: int) -> list[int]:
    """Turn a 1-based page spec into a sorted list of valid 0-based indices."""
    if not spec or spec.strip().lower() == "all":
        return list(range(total))
    chosen: set[int] = set()
    for chunk in spec.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        if "-" in chunk:
            left, right = chunk.split("-", 1)
            start = int(left) if left.strip() else 1
            end = int(right) if right.strip() else total
        else:
            start = end = int(chunk)
        if start > end:
            start, end = end, start
        for page in range(start, end + 1):
            if 1 <= page <= total:
                chosen.add(page - 1)
    return sorted(chosen)


def _write(writer, output: str) -> None:
    out = Path(output)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("wb") as fh:
        writer.write(fh)


def _sampled_text(reader, limit: int = 3) -> tuple[bool, int]:
    """(does a text layer likely exist, characters seen in the sample)."""
    seen = 0
    for page in reader.pages[:limit]:
        try:
            seen += len((page.extract_text() or "").strip())
        except Exception:
            continue
    return seen >= 20, seen


# ── subcommands ────────────────────────────────────────────────────────────────


def cmd_info(args) -> int:
    path = Path(args.input)
    if not path.is_file():
        sys.stderr.write(f"no such file: {path}\n")
        return 2
    reader = _reader(path)
    total = _total(reader)
    has_text, sampled = _sampled_text(reader)
    metadata = {str(k).lstrip("/"): str(v) for k, v in (reader.metadata or {}).items()}
    sizes = []
    for index, page in enumerate(reader.pages[:10]):
        box = page.mediabox
        sizes.append(
            {
                "page": index + 1,
                "width": round(float(box.width), 2),
                "height": round(float(box.height), 2),
                "rotation": int(page.get("/Rotate", 0) or 0),
            }
        )
    report = {
        "file": str(path),
        "pages": total,
        "encrypted": bool(reader.is_encrypted),
        "has_text": has_text,
        "sampled_text_chars": sampled,
        "metadata": metadata,
        "page_sizes": sizes,
    }
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"file:        {path}")
        print(f"pages:       {total}")
        print(f"encrypted:   {report['encrypted']}")
        print(f"text layer:  {'yes' if has_text else 'no / sampled nothing'}")
        for key in ("Title", "Author", "Producer", "Creator"):
            if metadata.get(key):
                print(f"{key + ':':<12} {metadata[key]}")
        for size in sizes[:3]:
            print(
                f"page {size['page']}: {size['width']}x{size['height']}pt"
                f" rotation={size['rotation']}"
            )
    return 0


def cmd_extract_text(args) -> int:
    reader = _reader(Path(args.input))
    total = _total(reader)
    pages = parse_pages(args.pages, total)
    if not pages:
        sys.stderr.write("no pages selected\n")
        return 2
    chunks = []
    for index in pages:
        try:
            text = reader.pages[index].extract_text() or ""
        except Exception as exc:  # a single bad page should not lose the rest
            text = f"[page {index + 1}: could not extract text: {exc}]"
        if len(pages) > 1:
            chunks.append(f"--- page {index + 1} ---\n{text}")
        else:
            chunks.append(text)
    body = "\n".join(chunks)
    if args.output:
        out = Path(args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(body, encoding="utf-8")
        print(f"wrote {out} ({len(body)} chars, {len(pages)} page(s))")
    else:
        print(body)
    return 0


def cmd_merge(args) -> int:
    pypdf = _pypdf()
    writer = pypdf.PdfWriter()
    for name in args.inputs:
        reader = _reader(Path(name))
        for page in reader.pages:
            writer.add_page(page)
    _write(writer, args.output)
    print(f"wrote {args.output} from {len(args.inputs)} file(s)")
    return 0


def cmd_split(args) -> int:
    path = Path(args.input)
    reader = _reader(path)
    total = _total(reader)
    pages = parse_pages(args.pages, total)
    if not pages:
        sys.stderr.write("no pages selected\n")
        return 2
    outdir = Path(args.output)
    outdir.mkdir(parents=True, exist_ok=True)
    stem = path.stem
    written = 0
    for index in pages:
        pypdf = _pypdf()
        writer = pypdf.PdfWriter()
        writer.add_page(reader.pages[index])
        target = outdir / f"{stem}-{index + 1:03d}.pdf"
        _write(writer, str(target))
        written += 1
    print(f"wrote {written} file(s) to {outdir}")
    return 0


def cmd_rotate(args) -> int:
    if args.angle not in (90, 180, 270):
        sys.stderr.write("--angle must be 90, 180 or 270\n")
        return 2
    pypdf = _pypdf()
    reader = _reader(Path(args.input))
    total = _total(reader)
    targets = set(parse_pages(args.pages, total))
    writer = pypdf.PdfWriter()
    for index, page in enumerate(reader.pages):
        if index in targets:
            page.rotate(args.angle)
        writer.add_page(page)
    _write(writer, args.output)
    print(f"rotated {len(targets)} page(s) by {args.angle} degrees -> {args.output}")
    return 0


def cmd_extract_pages(args) -> int:
    pypdf = _pypdf()
    reader = _reader(Path(args.input))
    total = _total(reader)
    pages = parse_pages(args.pages, total)
    if not pages:
        sys.stderr.write("no pages selected\n")
        return 2
    writer = pypdf.PdfWriter()
    for index in pages:
        writer.add_page(reader.pages[index])
    _write(writer, args.output)
    print(f"kept {len(pages)} page(s) -> {args.output}")
    return 0


def cmd_crop(args) -> int:
    try:
        left, bottom, right, top = (float(part) for part in args.box.split(","))
    except ValueError:
        sys.stderr.write("--box must be four comma-separated numbers: L,B,R,T\n")
        return 2
    pypdf = _pypdf()
    reader = _reader(Path(args.input))
    total = _total(reader)
    targets = set(parse_pages(args.pages, total))
    writer = pypdf.PdfWriter()
    for index, page in enumerate(reader.pages):
        if index in targets:
            from pypdf.generic import RectangleObject  # noqa: PLC0415

            page.cropbox = RectangleObject((left, bottom, right, top))
            page.mediabox = RectangleObject((left, bottom, right, top))
        writer.add_page(page)
    _write(writer, args.output)
    print(f"cropped {len(targets)} page(s) -> {args.output}")
    return 0


# ── CLI ────────────────────────────────────────────────────────────────────────


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pdf_ops.py",
        description="Inspect and restructure PDF files with pypdf.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    info = sub.add_parser("info", help="container facts and a text-layer hint")
    info.add_argument("input")
    info.add_argument("--json", action="store_true", help="machine-readable output")
    info.set_defaults(func=cmd_info)

    text = sub.add_parser("extract-text", help="extract page text")
    text.add_argument("input")
    text.add_argument("--pages", help='page selection, e.g. "1-3,7"')
    text.add_argument("-o", "--output", help="write here instead of stdout")
    text.set_defaults(func=cmd_extract_text)

    merge = sub.add_parser("merge", help="concatenate PDFs in the given order")
    merge.add_argument("inputs", nargs="+")
    merge.add_argument("-o", "--output", required=True)
    merge.set_defaults(func=cmd_merge)

    split = sub.add_parser("split", help="write one PDF per selected page")
    split.add_argument("input")
    split.add_argument("-o", "--output", required=True, help="output directory")
    split.add_argument("--pages", help="page selection (default: all)")
    split.set_defaults(func=cmd_split)

    rotate = sub.add_parser("rotate", help="rotate pages")
    rotate.add_argument("input")
    rotate.add_argument("-o", "--output", required=True)
    rotate.add_argument("--angle", type=int, required=True, choices=(90, 180, 270))
    rotate.add_argument("--pages", help="page selection (default: all)")
    rotate.set_defaults(func=cmd_rotate)

    pick = sub.add_parser("extract-pages", help="keep only the selected pages")
    pick.add_argument("input")
    pick.add_argument("-o", "--output", required=True)
    pick.add_argument("--pages", required=True)
    pick.set_defaults(func=cmd_extract_pages)

    crop = sub.add_parser("crop", help="set a crop box on selected pages")
    crop.add_argument("input")
    crop.add_argument("-o", "--output", required=True)
    crop.add_argument("--box", required=True, help="left,bottom,right,top in points")
    crop.add_argument("--pages", help="page selection (default: all)")
    crop.set_defaults(func=cmd_crop)

    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
