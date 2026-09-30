#!/usr/bin/env python3
"""R09: read the exported artifact back and compare it with the render measurements.

`review.py` proves the *HTML* is right; Office measures with its own line boxes and
substitutes fonts, so the exported file needs its own check. This module reads the
`.pptx` the app exported (zip + XML, **no python-pptx**: the target machine may only
have the library for reading/editing, and a regression that cannot run is not a gate),
re-measures the HTML blocks from `render.json`, and reports every block whose export
geometry, text or line box moved:

    regress.json   machine-readable issues in the review contract
                   ({slide, severity, description, suggested_fix, delta_px, culprit_block_id})
    regress.html   contact sheet: the rendered page with the exported boxes drawn on top

Two independent legs:

* **export vs render** (always): geometry delta in model px, text equality, and a line
  budget (`rendered lines` and `box capacity` against the HTML's measured line boxes) -
  the CJK font-substitution failure shows up here first.
* **render vs baseline** (`--baseline`): the regression the issue asks for - save the
  approved state once (`--save-baseline`), and any later page whose block moved by more
  than the threshold is reported with its culprit.

`--record` appends the export verdict to `export-reviews.jsonl`, which is what
`review.py finalize --after-export` waits for. Exit 0 only when nothing blocker/major
was found.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
import time
import unicodedata
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import review  # noqa: E402  sibling module: render state, issue contract, launcher
from runner import reconfigure_stdio  # noqa: E402  sibling module: console hygiene

A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"

EMU_PER_MODEL_PX = 9525          # 1280 model px = 960 pt = 12_192_000 EMU (MODEL_PX_TO_PT_100)
MODEL_CANVAS_W = 1280.0
DEFAULT_THRESHOLD = 4.0          # model px; the issue's default
WRAP_SLACK = 1.06                # the estimate assumes the renderer packs 6% tighter
LATIN_ADVANCE = 0.52             # em; CJK/fullwidth glyphs count as 1 em


# ── pptx (zip + XML) ────────────────────────────────────────────────────────

def _emu(value: str | None) -> float | None:
    try:
        return float(value) / EMU_PER_MODEL_PX
    except (TypeError, ValueError):
        return None


def _paragraph_runs(sp: ET.Element) -> tuple[list[str], float | None, float | None, str | None]:
    """(lines, font px, line-spacing factor, typeface) for one shape."""
    paras: list[str] = []
    size: float | None = None
    lnspc: float | None = None
    family: str | None = None
    for p in sp.iter(A + "p"):
        text = "".join(t.text or "" for t in p.iter(A + "t"))
        if text.strip():
            paras.append(text)
        for rpr in p.iter(A + "rPr"):
            raw = rpr.get("sz")
            if raw:
                try:
                    pt = float(raw) / 100.0
                except ValueError:
                    pt = 0.0
                if pt > 0:
                    px = pt / 0.75          # the export writes 1280-model px as pt*0.75
                    size = px if size is None else max(size, px)
            latin = rpr.find(A + "latin")
            if latin is not None and latin.get("typeface"):
                family = family or latin.get("typeface")
        pct = p.find(f"{A}pPr/{A}lnSpc/{A}spcPct")
        if pct is not None and pct.get("val"):
            try:
                value = float(pct.get("val")) / 100000.0
            except ValueError:
                value = 0.0
            if value > 0:
                lnspc = value if lnspc is None else max(lnspc, value)
        pts = p.find(f"{A}pPr/{A}lnSpc/{A}spcPts")
        if pts is not None and pts.get("val") and size:
            try:
                lnspc = (float(pts.get("val")) / 100.0) / (size * 0.75)
            except ValueError:
                pass
    return paras, size, lnspc, family


def _xfrm(shape: ET.Element) -> dict[str, float] | None:
    xfrm = shape.find(f"{P}spPr/{A}xfrm")
    if xfrm is None:
        xfrm = shape.find(f".//{A}xfrm")
    if xfrm is None:
        return None
    off, ext = xfrm.find(A + "off"), xfrm.find(A + "ext")
    if off is None or ext is None:
        return None
    box = {"x": _emu(off.get("x")), "y": _emu(off.get("y")),
           "w": _emu(ext.get("cx")), "h": _emu(ext.get("cy"))}
    if None in box.values():
        return None
    return box  # type: ignore[return-value]


def _walk_shapes(node: ET.Element, out: list[dict]) -> None:
    """Top-level shapes; groups are recursed without applying their transform (our own
    exporter writes none, and an unapplied group offset would only cost a false delta)."""
    for shape in node:
        tag = shape.tag.split("}")[-1]
        if tag == "sp":
            box = _xfrm(shape)
            if box is None:
                continue
            paras, size, lnspc, family = _paragraph_runs(shape)
            out.append({"kind": "text" if paras else "shape", **box, "paras": paras,
                        "text": " ".join(paras), "size_px": size, "lnspc": lnspc,
                        "family": family})
        elif tag == "grpSp":
            _walk_shapes(shape, out)
        elif tag in ("pic", "graphicFrame", "cxnSp", "grpSpPr"):
            box = _xfrm(shape)
            if box is not None:
                kind = {"pic": "image", "graphicFrame": "table-or-chart", "cxnSp": "line"}.get(tag, "shape")
                out.append({"kind": kind, **box, "paras": [], "text": "",
                            "size_px": None, "lnspc": None, "family": None})


def read_pptx(path: Path) -> dict:
    if not path.is_file():
        raise SystemExit(f"FAIL no such export: {path}")
    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile:
        raise SystemExit(f"FAIL {path} is not a .pptx (not a zip archive)")
    names = zf.namelist()
    if "ppt/presentation.xml" not in names:
        raise SystemExit(f"FAIL {path} has no ppt/presentation.xml - not a PowerPoint file")
    root = ET.fromstring(zf.read("ppt/presentation.xml"))
    size = root.find(P + "sldSz")
    canvas = None
    if size is not None:
        cx, cy = _emu(size.get("cx")), _emu(size.get("cy"))
        if cx and cy:
            canvas = {"w": round(cx, 2), "h": round(cy, 2)}
    slide_names = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
                         key=lambda n: int(re.findall(r"\d+", n)[-1]))
    slides = []
    for index, name in enumerate(slide_names, 1):
        tree = ET.fromstring(zf.read(name))
        sp_tree = tree.find(f"{P}cSld/{P}spTree")
        shapes: list[dict] = []
        if sp_tree is not None:
            _walk_shapes(sp_tree, shapes)
        slides.append({"slide": index, "shapes": shapes})
    return {"slides": slides, "canvas": canvas, "bytes": path.stat().st_size,
            "sha1": hashlib.sha1(path.read_bytes()).hexdigest()}


# ── html side (render.json) ─────────────────────────────────────────────────

def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text or "")).strip()


def html_blocks(render: dict) -> dict[int, list[dict]]:
    """Every text-bearing block, in model px.

    Containers are kept for the baseline leg, but only *leaf* blocks (no element
    children) - or blocks that own a `data-slot` - are required to exist in the export:
    a container's text is the concatenation of its children, which the exporter writes as
    the children's own text boxes (skipping the container is correct, not a loss).
    """
    canvas = render.get("canvas") or {}
    factor = MODEL_CANVAS_W / float(canvas.get("w") or MODEL_CANVAS_W)
    pages: dict[int, list[dict]] = {}
    for page in render.get("pages", []):
        blocks = []
        for b in page.get("blocks", []):
            if not b.get("has_text"):
                continue
            rect = b.get("rect") or {}
            if not rect:
                continue
            slot = b.get("slot")
            blocks.append({
                "id": slot or f"block#{b.get('i')}",
                "i": b.get("i"), "parent": b.get("parent", -1),
                "tag": b.get("tag"), "cls": b.get("cls"),
                "text": _norm(b.get("text")),
                "x": float(rect.get("x") or 0) * factor,
                "y": float(rect.get("y") or 0) * factor,
                "w": float(rect.get("w") or 0) * factor,
                "h": float(rect.get("h") or 0) * factor,
                "font_size": float(b.get("font_size") or 0) * factor,
                "line_boxes": b.get("line_boxes"),
                "clipped": bool(b.get("clipped")),
                "strict": bool(slot) or not b.get("child_count"),
            })
        pages[int(page.get("page") or 0)] = blocks
    return pages


def estimate_lines(text: str, font_px: float, width_px: float) -> int | None:
    """Lines the exported box needs for `text` after the font swap (heuristic).

    Latin glyphs average ~0.52 em, CJK/fullwidth exactly 1 em. The estimate only feeds
    the wrap *screening*; `record --kind export` remains the human verdict.
    """
    if not text or font_px <= 0 or width_px <= 0:
        return None
    ems = 0.0
    for ch in text:
        if unicodedata.east_asian_width(ch) in ("W", "F"):
            ems += 1.0
        elif ch == " ":
            ems += 0.28
        else:
            ems += LATIN_ADVANCE
    return max(1, math.ceil(ems * font_px / (width_px * WRAP_SLACK)))


def _issue(slide: int, severity: str, kind: str, description: str, fix: str,
           delta: float | None = None, culprit: str | None = None,
           block: dict | None = None, shape: dict | None = None) -> dict:
    out = {"slide": slide, "severity": severity, "kind": kind,
           "description": description, "suggested_fix": fix,
           "culprit_block_id": culprit}
    if delta is not None:
        out["delta_px"] = round(delta, 2)
    if block:
        out["html"] = {k: round(block[k], 1) for k in ("x", "y", "w", "h")}
    if shape:
        out["export"] = {k: round(shape[k], 1) for k in ("x", "y", "w", "h")}
    return out


def _common_prefix(a: str, b: str) -> int:
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n


def _best_similar(text: str, pool: list[dict]) -> dict | None:
    """The exported box that most likely *is* this block with different text.

    A copy edit (an added full stop, a reworded clause) loses the exact match; without
    this the block would read as `missing-in-export`, which is the same blocker but a
    worse message. Two thirds of a shared prefix (at least four characters) is enough -
    and a genuinely dropped block that happens to share that much text is still a
    blocker, just labelled `text-changed`.
    """
    if len(text) < 4:
        return None
    best: dict | None = None
    best_n = 0
    for shape in pool:
        other = _norm(shape["text"])
        n = _common_prefix(text, other)
        if n > best_n:
            best, best_n = shape, n
    if best is None:
        return None
    need = max(4, int(min(len(text), len(_norm(best["text"]))) * 0.6))
    return best if best_n >= need else None


def _covered(block: dict, matched: set[int], by_index: dict[int, dict]) -> bool:
    """True when this block or any ancestor matched an exported text box.

    An exporter does not write one box per element: it writes the outermost block whose
    text is that string (a container holding a single paragraph writes the container box).
    A leaf inside such a container is covered, not missing.
    """
    index = block.get("i")
    seen = 0
    while index is not None and seen < 64:
        if index in matched:
            return True
        nxt = by_index.get(index)
        if nxt is None:
            return False
        index = nxt.get("parent", -1)
        if index is None or index < 0:
            return False
        seen += 1
    return False


def compare_export(pages: dict[int, list[dict]], pptx: dict, threshold: float,
                   ignore_wrap: bool) -> tuple[list[dict], list[dict]]:
    """Geometry, text and line budget, in model px.

    Matching runs in document order and takes the outermost block whose text equals the
    exported string - that is the box the exporter wrote. The by-design slack: it widens
    the text box away from the anchor side by `max(3.2, 0.6 x font)` model px so a
    substituted font still fits (left-aligned grows right, centred both ways,
    right-aligned grows left); the glyphs stay put, so a wider box is correct while one
    that starts further right, ends further left, is narrower, or moves vertically is a
    finding.
    """
    issues: list[dict] = []
    notes: list[dict] = []
    by_page = {s["slide"]: s for s in pptx["slides"]}
    for page in sorted(pages):
        blocks = pages[page]
        by_index = {b["i"]: b for b in blocks if b.get("i") is not None}
        slide = by_page.get(page)
        if slide is None:
            issues.append(_issue(page, "blocker", "export-missing-page",
                                 f"slide {page} has no page in the export",
                                 "re-export the deck and check the exporter dropped a page"))
            continue
        pool = [s for s in slide["shapes"] if s["kind"] == "text" and s["text"]]
        matched: list[tuple[dict, dict]] = []
        consumed: set[int] = set()
        for block in sorted(blocks, key=lambda b: b.get("i") if b.get("i") is not None else 0):
            shape = next((s for s in pool if _norm(s["text"]) == block["text"]), None)
            if shape is None:
                continue
            pool.remove(shape)
            matched.append((block, shape))
            if block.get("i") is not None:
                consumed.add(block["i"])
        for block in blocks:
            if block.get("i") in consumed or not block["strict"]:
                continue
            near = _best_similar(block["text"], pool)
            if near is not None:
                pool.remove(near)
                matched.append((block, near))
                consumed.add(block["i"])
                issues.append(_issue(page, "blocker", "text-changed",
                                     f"exported text differs from the page for {block['id']!r}: "
                                     f"{block['text'][:40]!r} vs {_norm(near['text'])[:40]!r}",
                                     "re-export and compare the two strings; a truncated run or a "
                                     "dropped entity shows up here",
                                     culprit=block["id"], block=block, shape=near))
        for block, shape in matched:
            if not block["strict"]:
                continue          # a container's rect is a layout box, not a written text box
            slack = max(3.2, 0.6 * (shape.get("size_px") or block["font_size"] or 12))
            tol = threshold
            # The two measurement paths (this render vs the exporter's own hidden window)
            # legitimately disagree on width: absolute CSS constraints (`max-width: 62ch`)
            # and the exporter's forced styles re-derive the box, while x/y/h are stable.
            # So width is only a finding when the box got NARROWER than the rendered text
            # (that wraps or clips); a wider box is the anchor padding by design.
            narrow = max(tol, 0.15 * block["w"])
            over_left = block["x"] - shape["x"]                 # box starts left of the text
            under_left = shape["x"] - block["x"]                # box starts right of the text
            under_right = (block["x"] + block["w"]) - (shape["x"] + shape["w"])   # ends early
            dy = abs(shape["y"] - block["y"])
            dh = abs(shape["h"] - block["h"])
            violations = {
                "starts left": over_left - slack, "starts right": under_left,
                "ends early": under_right - narrow,
                "moved down/up": dy - tol, "height": dh - tol,
            }
            worst = max(violations.values())
            if worst > tol:
                what = max(violations, key=violations.get)
                issues.append(_issue(page, "major", "off-by",
                                     f"{block['id']!r} does not line up with the export "
                                     f"({what} by {worst:.1f}px; threshold {threshold:g}px, "
                                     f"anchor slack {slack:.1f}px)",
                                     "a whole-factor error here means the model px -> pt "
                                     "conversion drifted; a shifted box means the text was "
                                     "measured from different content",
                                     delta=worst, culprit=block["id"], block=block, shape=shape))
            if ignore_wrap or not block["text"]:
                continue
            needed = block.get("line_boxes")
            capacity = None
            if shape.get("size_px") and shape.get("lnspc") and shape["h"] > 0:
                capacity = int(math.floor(shape["h"] / (shape["size_px"] * shape["lnspc"]) + 0.02))
            est = estimate_lines(block["text"], shape.get("size_px") or block["font_size"],
                                 block["w"])
            if needed and capacity is not None and capacity < needed:
                issues.append(_issue(page, "blocker", "text-wrap",
                                     f"{block['id']!r}: the exported box fits {capacity} line(s) "
                                     f"at the written size/spacing but the page renders {needed}",
                                     "shorten the copy, drop the font size, or move the text to a "
                                     "block that can grow (the export cannot grow a fixed box)",
                                     culprit=block["id"], block=block, shape=shape))
            elif est and needed and est > needed:
                issues.append(_issue(page, "blocker", "text-wrap",
                                     f"{block['id']!r}: after the font swap the export needs ~{est} "
                                     f"line(s) where the page renders {needed}",
                                     "shorten the copy or reduce the font size; the exported PDF/PPTX "
                                     "re-wraps and can overflow the box",
                                     culprit=block["id"], block=block, shape=shape))
        for block in blocks:
            if not _covered(block, consumed, by_index) and block["strict"]:
                issues.append(_issue(page, "blocker", "missing-in-export",
                                     f"text block {block['id']!r} is not in the export: "
                                     f"{block['text'][:60]!r}",
                                     "re-export; if the text really is gone the exporter "
                                     "dropped it (check fonts/substitution)",
                                     culprit=block["id"], block=block))
        for leftover in pool:
            notes.append({"slide": page, "kind": "extra-in-export",
                          "description": f"exported text not matched to a text block: "
                                         f"{_norm(leftover['text'])[:60]!r}"})
    return issues, notes


def capture_baseline(pages: dict[int, list[dict]]) -> dict:
    return {"slides": {str(p): [{"id": b["id"], "text": b["text"],
                                 "rect": {k: round(b[k], 2) for k in ("x", "y", "w", "h")},
                                 "font_size": round(b["font_size"], 2),
                                 "line_boxes": b["line_boxes"]} for b in pages[p]]
                       for p in sorted(pages)}}


def compare_baseline(pages: dict[int, list[dict]], baseline: dict, threshold: float) -> list[dict]:
    """Render vs approved state, block by block.

    Blocks are matched by id (`data-slot` when present, else the element index) because
    ids are stable across renders of the same deck and several blocks can share one
    string (a wrapper and its only child).
    """
    issues: list[dict] = []
    base_slides = baseline.get("slides", {})
    for page in sorted(pages):
        old = base_slides.get(str(page), [])
        by_id = {entry.get("id"): entry for entry in old}
        seen: set[str] = set()
        for block in pages[page]:
            entry = by_id.get(block["id"])
            if entry is None:
                issues.append(_issue(page, "major", "changed",
                                     f"{block['id']!r} is new since the baseline: "
                                     f"{block['text'][:50]!r}",
                                     "confirm the change is intended, then re-save the baseline",
                                     culprit=block["id"], block=block))
                continue
            seen.add(block["id"])
            if entry.get("text") != block["text"]:
                issues.append(_issue(page, "major", "changed",
                                     f"{block['id']!r} copy changed since the baseline: "
                                     f"{str(entry.get('text'))[:34]!r} -> {block['text'][:34]!r}",
                                     "confirm the reword is intended, then re-save the baseline",
                                     culprit=block["id"], block=block))
            rect = entry.get("rect") or {}
            delta = max(abs(block["x"] - float(rect.get("x", 0))),
                        abs(block["y"] - float(rect.get("y", 0))),
                        abs(block["w"] - float(rect.get("w", 0))),
                        abs(block["h"] - float(rect.get("h", 0))))
            font = abs(block["font_size"] - float(entry.get("font_size") or 0))
            if delta > threshold or font > 0.5:
                issues.append(_issue(page, "major", "off-by",
                                     f"{block['id']!r} regressed against the baseline: "
                                     f"{delta:.1f}px / font {font:.1f}px "
                                     f"(threshold {threshold:g}px)",
                                     "check what changed on this block (font size, padding, "
                                     "copy) and re-approve only if intended",
                                     delta=max(delta, font), culprit=block["id"], block=block))
        for entry in old:
            if entry.get("id") in seen:
                continue
            issues.append(_issue(page, "major", "changed",
                                 f"baseline block {entry.get('id')!r} disappeared: "
                                 f"{str(entry.get('text'))[:40]!r}",
                                 "confirm the removal is intended, then re-save the baseline",
                                 culprit=entry.get("id")))
    return issues


# ── report ──────────────────────────────────────────────────────────────────

def write_contact_sheet(path: Path, pages: dict[int, list[dict]], pptx: dict,
                        issues: list[dict], review_dir: Path, render: dict) -> None:
    by_page: dict[int, list[dict]] = {}
    for issue in issues:
        by_page.setdefault(int(issue["slide"]), []).append(issue)
    pngs = {int(p.get("page") or 0): p.get("png") for p in render.get("pages", [])}
    parts = ["<!doctype html><meta charset='utf-8'><title>export regression</title>",
             "<style>body{font:14px system-ui;margin:24px;background:#111;color:#eee}"
             "figure{margin:0 0 28px}h2{font-size:15px;margin:0 0 6px}"
             "svg.overlay{position:absolute;inset:0}figure>div{position:relative;width:640px}"
             "img{width:640px;display:block;border:1px solid #333}"
             "table{border-collapse:collapse;margin:8px 0}td,th{border:1px solid #333;padding:3px 6px;text-align:left}"
             ".blocker{color:#ff6b6b}.major{color:#ffb86b}.minor{color:#8be9fd}</style>"]
    for page in sorted(pages):
        page_issues = by_page.get(page, [])
        parts.append(f"<figure><h2>slide {page}</h2>")
        png = pngs.get(page)
        if png:
            parts.append("<div>")
            parts.append(f"<img src='{review_dir.as_posix()}/{png}' alt='slide {page}'>")
            boxes = []
            slide = next((s for s in pptx["slides"] if s["slide"] == page), None)
            for shape in (slide or {}).get("shapes", []):
                if shape["kind"] != "text":
                    continue
                boxes.append(f"<rect x='{shape['x'] * 0.5:g}' y='{shape['y'] * 0.5:g}' "
                             f"width='{shape['w'] * 0.5:g}' height='{shape['h'] * 0.5:g}' "
                             "fill='none' stroke='#4dabf7' stroke-width='1'/>")
            parts.append("<svg class='overlay' viewBox='0 0 640 360'>" + "".join(boxes) + "</svg>")
            parts.append("</div>")
        if page_issues:
            parts.append("<table><tr><th>severity</th><th>kind</th><th>block</th>"
                         "<th>delta_px</th><th>description</th></tr>")
            for issue in page_issues:
                parts.append(f"<tr><td class='{issue['severity']}'>{issue['severity']}</td>"
                             f"<td>{issue['kind']}</td>"
                             f"<td>{issue.get('culprit_block_id') or ''}</td>"
                             f"<td>{issue.get('delta_px', '')}</td>"
                             f"<td>{issue['description']}</td></tr>")
            parts.append("</table>")
        else:
            parts.append("<p>no export finding</p>")
        parts.append("</figure>")
    path.write_text("\n".join(parts), encoding="utf-8")


def _print_issues(issues: list[dict]) -> None:
    for issue in issues:
        where = f" ({issue.get('culprit_block_id')})" if issue.get("culprit_block_id") else ""
        delta = f" delta={issue['delta_px']}px" if issue.get("delta_px") is not None else ""
        print(f"  slide {issue['slide']}: {issue['severity']} {issue['kind']}{where}{delta}")
        print(f"    {issue['description']}")
        print(f"    prescription: {issue['suggested_fix']}")


def cmd_regress(args: argparse.Namespace) -> int:
    review_dir = args.out or args.review
    deck = Path(args.deck)
    if not deck.is_file():
        print(f"FAIL no such deck: {deck}", file=sys.stderr)
        return 1
    try:
        render = review.load_render(review_dir)
    except SystemExit as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if review.sha1_file(deck) != render.get("deck_sha"):
        print(f"FAIL {deck} changed since the last render - re-run: "
              f"{review.prescribe(f'review render {deck} --out {review_dir}')}", file=sys.stderr)
        return 1
    pages = html_blocks(render)
    if not pages:
        print("FAIL the render has no pages - nothing to compare", file=sys.stderr)
        return 1
    measured = [b for blocks in pages.values() for b in blocks]
    if measured and any(b.get("line_boxes") is None for b in measured):
        print("FAIL this render.json predates the R09 line measurement - re-run: "
              f"{review.prescribe(f'review render {deck} --out {review_dir}')}", file=sys.stderr)
        return 1

    issues: list[dict] = []
    notes: list[dict] = []
    pptx: dict | None = None
    if args.export:
        pptx = read_pptx(Path(args.export))
        export_issues, notes = compare_export(pages, pptx, args.threshold, args.ignore_wrap)
        issues.extend(export_issues)
        if pptx.get("canvas") and abs(pptx["canvas"]["w"] - MODEL_CANVAS_W) > 1:
            notes.append({"slide": 0, "kind": "export-canvas",
                          "description": f"export canvas is {pptx['canvas']['w']}x{pptx['canvas']['h']} "
                                         f"model px, expected {MODEL_CANVAS_W:g} - the converter "
                                         f"scaled the deck"})
    baseline: dict | None = None
    if args.baseline:
        path = Path(args.baseline)
        if not path.is_file():
            print(f"FAIL no such baseline: {path} (create it with --save-baseline)", file=sys.stderr)
            return 1
        baseline = json.loads(path.read_text(encoding="utf-8"))
        issues.extend(compare_baseline(pages, baseline, args.threshold))
    if not args.export and not args.baseline and not args.save_baseline:
        print("FAIL pass --export <file.pptx> (export vs render), --baseline <regress.json> "
              "(render vs approved state), or --save-baseline <path> (approve the current state)",
              file=sys.stderr)
        return 1

    if args.save_baseline:
        Path(args.save_baseline).write_text(
            json.dumps(capture_baseline(pages), ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"wrote {args.save_baseline} (approved state)")

    hard = [i for i in issues if i["severity"] in ("blocker", "major")]
    report = {"deck": str(deck), "deck_sha": render.get("deck_sha"),
              "shared_hash": render.get("shared_hash"),
              "export": str(args.export) if args.export else None,
              "export_sha1": pptx.get("sha1") if pptx else None,
              "baseline": str(args.baseline) if args.baseline else None,
              "threshold": args.threshold, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
              "slides_compared": sorted(pages), "issues": issues, "notes": notes,
              "summary": {"blocker": sum(1 for i in issues if i["severity"] == "blocker"),
                          "major": sum(1 for i in issues if i["severity"] == "major")}}
    json_path = review_dir / "regress.json"
    json_path.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    sheet = review_dir / "regress.html"
    if pptx is not None:
        write_contact_sheet(sheet, pages, pptx, issues, review_dir.resolve(), render)

    print(f"{'FAIL' if hard else 'OK'}: export regression "
          f"{len(hard)} blocker/major, {len(notes)} note(s) -> {json_path}")
    if notes:
        for note in notes:
            print(f"  [note] {note['kind']}: {note['description']}")
    _print_issues(hard)
    if args.record:
        row = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "kind": "export", "slide": 0,
               "verdict": "fail" if hard else "pass",
               "summary": (f"regress.py: {len(hard)} blocker/major issue(s) against "
                           f"{Path(args.export).name if args.export else 'the baseline'}"
                           if hard else
                           f"regress.py: export matches the render on {len(pages)} page(s)"
                           + (f" and the baseline" if baseline else "")),
               "issues": issues, "shared_hash": render.get("shared_hash"),
               "deck_sha": render.get("deck_sha"), "render_sha1": None}
        review.append_review(review_dir, "export-reviews.jsonl", row)
        print(f"recorded export review ({row['verdict']}) -> {review_dir / 'export-reviews.jsonl'}")
    return 1 if hard else 0


def main(argv: list[str] | None = None) -> int:
    reconfigure_stdio()
    ap = argparse.ArgumentParser(
        prog="regress.py",
        description="R09: compare the exported artifact (and the approved baseline) with the "
                    "render measurements")
    ap.add_argument("deck", help="the deck that was rendered and exported")
    ap.add_argument("--export", help="the .pptx/.zip the app exported from this deck")
    ap.add_argument("--review", type=Path, default=Path(".review"),
                    help="review state directory (default .review)")
    ap.add_argument("--out", type=Path, help="where to write regress.json/html (default --review)")
    ap.add_argument("--baseline", help="a baseline saved earlier with --save-baseline")
    ap.add_argument("--save-baseline", help="write the current measurements as the approved state")
    ap.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD,
                    help=f"max allowed move in model px (default {DEFAULT_THRESHOLD:g})")
    ap.add_argument("--ignore-wrap", action="store_true",
                    help="skip the line-budget screening (it is a heuristic)")
    ap.add_argument("--record", action="store_true",
                    help="append the export verdict to export-reviews.jsonl "
                         "(what finalize --after-export waits for)")
    args = ap.parse_args(argv)
    return cmd_regress(args)


if __name__ == "__main__":
    raise SystemExit(main())
