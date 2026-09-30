#!/usr/bin/env python3
"""Issue #7 R09 acceptance tests for the export regression (`scripts/regress.py`).

Run:  python tests/test_regress.py

Everything here is offline and dependency-free: the exported `.pptx` is written by this
test in the same shape the app's writer produces (verified against a real export), and the
render state is a synthetic `render.json`. No Chromium, no python-pptx, no LibreOffice.

Covered acceptance criteria from the issue:
  * a clean export reports nothing (0 blocker/major) and exits 0;
  * a block that moved in the export is reported with its `culprit_block_id` and the
    measured `delta_px` (a whole-factor or shifted box cannot hide);
  * exported text that no longer matches the page, or text that is missing from the
    export, is a blocker naming the block;
  * the line budget is enforced: a box that cannot hold the rendered line count, and a
    box where the font swap needs more lines than the page renders, are both blockers;
  * a leaf inside a matched container is covered, not reported missing (the exporter
    writes the outermost block's box);
  * an unchanged deck against its baseline is clean, while a font-size change is reported
    on the page with the culprit block (the issue's "96px -> 120px" acceptance);
  * a new block and a disappeared block are reported against the baseline;
  * a stale render (the deck changed after it was rendered) and a render.json that predates
    the line measurement are both refused instead of compared;
  * `--record` writes the export verdict (`pass`/`fail`) into `export-reviews.jsonl` in the
    shape `review.py finalize --after-export` consumes, and a recorded pass unblocks
    finalize while the unrecorded deck stays blocked.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
REG = SCRIPTS / "regress.py"
REVIEW = SCRIPTS / "review.py"

import review  # noqa: E402  shared_hash + page_findings are the real contract

FAILURES: list[str] = []
CHECKS = 0


def check(label: str, ok: bool, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if ok:
        print(f"PASS {label}")
    else:
        print(f"FAIL {label}" + (f" :: {detail}" if detail else ""))
        FAILURES.append(label)


def sha1_bytes(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()


def sha1_file(path: Path) -> str:
    return sha1_bytes(path.read_bytes())


# ── fixtures ────────────────────────────────────────────────────────────────

DECK = """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0}.deck{width:1920px;height:1080px}
.slide{position:absolute;inset:0}
h1{font-size:92px;line-height:1.15;margin:0}
p{font-size:22px;line-height:1.55;margin:0}
</style></head><body><div class="deck" data-w="1920" data-h="1080">
<section class="slide" data-page="1">
  <h1 data-slot="title">把一件事讲清楚</h1>
  <div><p data-slot="subtitle">这一页只回答:看完要记住什么。</p></div>
</section>
</div>
<script>/* runtime */</script></body></html>
"""


def write_deck(path: Path, text: str = DECK) -> str:
    path.write_text(text, encoding="utf-8")
    return sha1_file(path)


def block(i: int, text: str, rect: dict, *, slot: str | None = None, kids: int = 0,
          font: float = 22.0, lines: int | None = 1, parent: int = -1) -> dict:
    return {"i": i, "parent": parent, "depth": 0, "tag": "p", "cls": "lede",
            "text": text, "has_text": bool(text), "rect": rect, "scroll": rect, "client": rect,
            "overflow": "visible/visible", "font_size": font, "child_count": kids,
            "clipped": False, "slot": slot, "line_boxes": lines}


def write_render(review_dir: Path, deck_path: Path, blocks: list[dict], *,
                 canvas: tuple[int, int] = (1920, 1080), page: int = 1,
                 with_line_boxes: bool = True) -> dict:
    review_dir.mkdir(parents=True, exist_ok=True)
    (review_dir / "pages").mkdir(exist_ok=True)
    png = review_dir / "pages" / f"page-{page}.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes([page]) * 32)
    if not with_line_boxes:
        for b in blocks:
            b["line_boxes"] = None
    deck_html = deck_path.read_text(encoding="utf-8")
    state = {
        "deck": str(deck_path), "deck_sha": sha1_file(deck_path),
        "shared_hash": review.shared_hash(deck_html),
        "canvas": {"w": canvas[0], "h": canvas[1]}, "chromium": "/nonexistent/chrome",
        "rendered_at": "2026-09-29T00:00:00", "seconds": 1.0,
        "pages": [{"page": page, "png": f"pages/page-{page}.png", "png_sha1": sha1_file(png),
                   "png_bytes": png.stat().st_size, "fonts_ready": True, "font_status": "loaded",
                   "scale": 1.0, "slide": {"x": 0, "y": 0, "w": canvas[0], "h": canvas[1]},
                   "blocks": blocks, "truncated": False, "element_count": len(blocks),
                   "overflow_blocks": [], "measure_seconds": 1.0, "findings": []}],
    }
    page = state["pages"][0]
    page["findings"] = review.page_findings(page, (canvas[0], canvas[1]))
    (review_dir / "render.json").write_text(json.dumps(state), encoding="utf-8")
    return state


def shape(x: float, y: float, w: float, h: float, text: str, *, size: float = 22.0,
          lnspc: float = 1.55, paras: list[str] | None = None) -> dict:
    return {"x": x, "y": y, "w": w, "h": h, "text": text, "size": size, "lnspc": lnspc,
            "paras": paras or [text]}


def write_pptx(path: Path, slides: list[list[dict]], *, emu_per_px: float = 9525.0) -> None:
    """Write a minimal but structurally real .pptx the way the app's writer does."""
    emu = lambda v: str(int(round(v * emu_per_px)))  # noqa: E731
    xml_slides: list[str] = []
    shape_id = 0
    for slide in slides:
        shapes = []
        for s in slide:
            shape_id += 1
            runs = "".join(
                f'<a:p><a:pPr><a:lnSpc><a:spcPct val="{int(s["lnspc"] * 100000)}"/></a:lnSpc></a:pPr>'
                f'<a:r><a:rPr lang="en-US" sz="{int(s["size"] * 75)}"><a:latin typeface="Inter"/>'
                f'</a:rPr><a:t xml:space="preserve">{escape(p)}</a:t></a:r></a:p>'
                for p in s["paras"] if p.strip())
            shapes.append(
                f'<p:sp>'
                f'<p:nvSpPr><p:cNvPr id="{shape_id}" name="Text {shape_id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                f'<p:spPr><a:xfrm>'
                f'<a:off x="{emu(s["x"])}" y="{emu(s["y"])}"/>'
                f'<a:ext cx="{emu(s["w"])}" cy="{emu(s["h"])}"/>'
                f'</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
                f'<a:txBody>'
                f'<a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"/>'
                f'<a:lstStyle/>{runs or "<a:p/>"}</a:txBody></p:sp>')
        xml_slides.append("".join(shapes))
    ns = (' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
          ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"')
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("ppt/presentation.xml",
                   f'<p:presentation{ns}><p:sldSz cx="12192000" cy="6858000"/></p:presentation>')
        for i, shapes in enumerate(xml_slides, 1):
            z.writestr(f"ppt/slides/slide{i}.xml",
                       f'<p:sld{ns}><p:cSld><p:spTree>{shapes}</p:spTree></p:cSld></p:sld>')


def run(*args: str, cwd: Path | None = None) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(REG), *args],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          cwd=str(cwd) if cwd else None)


def load_report(review_dir: Path) -> dict:
    return json.loads((review_dir / "regress.json").read_text(encoding="utf-8"))


def kinds(report: dict) -> list[str]:
    return [i["kind"] for i in report["issues"]]


# ── the export leg ──────────────────────────────────────────────────────────

def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="fatiao-regress-"))
    deck = tmp / "deck.html"
    write_deck(deck)

    # html-side rects are in canvas px (1920 wide) -> model px = x * 1280/1920
    f = 1280 / 1920
    title = {"x": 96, "y": 461, "w": 961, "h": 529}
    subtitle = {"x": 1137, "y": 835, "w": 354, "h": 68}
    wrap = {"x": 96, "y": 100, "w": 400, "h": 34}
    blocks = [
        block(0, "把一件事讲清楚", title, slot="title", font=92.0, lines=5),
        block(1, "这一页只回答:看完要记住什么。", subtitle, slot="subtitle", font=22.0, lines=2),
        block(2, "容器", {"x": 96, "y": 100, "w": 400, "h": 34}, kids=1, parent=-1),
        block(3, "一段在导出里会重排的文字", wrap, font=22.0, lines=1, parent=2),
    ]
    model_w = lambda r: r["w"] * f  # noqa: E731

    # 1. clean export ------------------------------------------------------
    # the writer widens away from the anchor by max(3.2, 0.6 x size) and keeps x/y/h
    clean_dir = tmp / ".clean"
    write_render(clean_dir, deck, [dict(b) for b in blocks])
    clean_pptx = tmp / "clean.pptx"
    write_pptx(clean_pptx, [[
        shape(96 * f, 461 * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚", size=92.0 * f, lnspc=1.15),
        shape(1137 * f, 835 * f, model_w(subtitle) + 13.2, 68 * f, "这一页只回答:看完要记住什么。", size=22.0 * f),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(clean_pptx), "--review", str(clean_dir))
    check("a clean export exits 0 with no finding", res.returncode == 0 and "0 blocker" in res.stdout,
          res.stdout + res.stderr)
    report = load_report(clean_dir)
    check("the report counts the compared slides and blocks",
          report["slides_compared"] == [1] and report["summary"]["blocker"] == 0,
          json.dumps(report["summary"]))
    check("a leaf inside a matched container is not reported missing",
          "missing-in-export" not in kinds(report), str(kinds(report)))

    # 2. a moved box -------------------------------------------------------
    moved_dir = tmp / ".moved"
    write_render(moved_dir, deck, [dict(b) for b in blocks])
    moved_pptx = tmp / "moved.pptx"
    write_pptx(moved_pptx, [[
        shape(96 * f, (461 + 40) * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚", size=92.0 * f, lnspc=1.15),
        shape(1137 * f, 835 * f, model_w(subtitle) + 13.2, 68 * f, "这一页只回答:看完要记住什么。", size=22.0 * f),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(moved_pptx), "--review", str(moved_dir))
    report = load_report(moved_dir)
    moved = [i for i in report["issues"] if i["kind"] == "off-by"]
    check("a shifted box is a finding naming its block",
          res.returncode == 1 and moved and moved[0]["culprit_block_id"] == "title",
          json.dumps(moved[:1]))
    check("the finding carries the measured delta in model px",
          moved and 20 <= moved[0].get("delta_px", 0) <= 40, json.dumps(moved[:1]))

    # 3. changed / missing text -------------------------------------------
    text_dir = tmp / ".text"
    write_render(text_dir, deck, [dict(b) for b in blocks])
    text_pptx = tmp / "text.pptx"
    write_pptx(text_pptx, [[
        shape(96 * f, 461 * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚。", size=92.0 * f, lnspc=1.15),
        shape(1137 * f, 835 * f, model_w(subtitle) + 13.2, 68 * f, "这一页只回答:看完要记住什么。", size=22.0 * f),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(text_pptx), "--review", str(text_dir))
    report = load_report(text_dir)
    check("exported text that changed is a blocker naming the block",
          "text-changed" in kinds(report) and report["summary"]["blocker"] >= 1
          and any(i.get("culprit_block_id") == "title" for i in report["issues"] if i["kind"] == "text-changed"),
          json.dumps(report["issues"][:2]))

    gone_dir = tmp / ".gone"
    write_render(gone_dir, deck, [dict(b) for b in blocks])
    gone_pptx = tmp / "gone.pptx"
    write_pptx(gone_pptx, [[
        shape(96 * f, 461 * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚", size=92.0 * f, lnspc=1.15),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(gone_pptx), "--review", str(gone_dir))
    report = load_report(gone_dir)
    check("a block with no exported box is a blocker",
          "missing-in-export" in kinds(report)
          and any(i.get("culprit_block_id") == "subtitle" for i in report["issues"]),
          json.dumps(kinds(report)))

    # 4. the line budget ---------------------------------------------------
    tight_dir = tmp / ".tight"
    write_render(tight_dir, deck, [dict(b) for b in blocks])
    tight_pptx = tmp / "tight.pptx"
    # box holds floor(h / (size*lnspc)) = floor(68*0.667 / (22*0.667*1.55)) = 2 lines, the page
    # renders 2 - shrink the box to one line's worth and it must be a blocker.
    write_pptx(tight_pptx, [[
        shape(96 * f, 461 * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚", size=92.0 * f, lnspc=1.15),
        shape(1137 * f, 835 * f, model_w(subtitle) + 13.2, 22 * f * 1.55, "这一页只回答:看完要记住什么。", size=22.0 * f),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(tight_pptx), "--review", str(tight_dir))
    report = load_report(tight_dir)
    check("a box that cannot hold the rendered lines is a blocker",
          "text-wrap" in kinds(report) and res.returncode == 1, json.dumps(kinds(report)))

    swap_dir = tmp / ".swap"
    write_render(swap_dir, deck, [dict(b) for b in blocks])
    swap_pptx = tmp / "swap.pptx"
    # same box, but a bigger written font: the estimate needs more lines than the page renders
    write_pptx(swap_pptx, [[
        shape(96 * f, 461 * f, model_w(title) + 55.2, 529 * f, "把一件事讲清楚", size=92.0 * f, lnspc=1.15),
        shape(1137 * f, 835 * f, model_w(subtitle) + 13.2, 68 * f, "这一页只回答:看完要记住什么。",
              size=48.0 * f, lnspc=1.55),
        shape(96 * f, 100 * f, model_w(wrap) + 13.2, 34 * f, "一段在导出里会重排的文字", size=22.0 * f),
    ]])
    res = run(str(deck), "--export", str(swap_pptx), "--review", str(swap_dir))
    report = load_report(swap_dir)
    check("the font-swap re-wrap estimate is a blocker",
          "text-wrap" in kinds(report), json.dumps(kinds(report)))
    res = run(str(deck), "--export", str(swap_pptx), "--review", str(swap_dir), "--ignore-wrap")
    report = load_report(swap_dir)
    check("--ignore-wrap drops the screening", "text-wrap" not in kinds(report), json.dumps(kinds(report)))

    # 5. refusals ----------------------------------------------------------
    stale_dir = tmp / ".stale"
    write_render(stale_dir, deck, [dict(b) for b in blocks])
    deck.write_text(DECK.replace("把一件事讲清楚", "改过的标题"), encoding="utf-8")
    res = run(str(deck), "--export", str(clean_pptx), "--review", str(stale_dir))
    check("a deck changed after the render is refused",
          res.returncode == 1 and "changed since the last render" in (res.stdout + res.stderr),
          res.stdout + res.stderr)
    write_deck(deck)

    old_dir = tmp / ".old"
    write_render(old_dir, deck, [dict(b) for b in blocks], with_line_boxes=False)
    res = run(str(deck), "--export", str(clean_pptx), "--review", str(old_dir))
    check("a render.json without line boxes is refused, not silently skipped",
          res.returncode == 1 and "line measurement" in (res.stdout + res.stderr),
          res.stdout + res.stderr)

    res = run(str(deck), "--review", str(clean_dir))
    check("with neither --export nor --baseline nothing is compared",
          res.returncode == 1 and "pass --export" in (res.stdout + res.stderr), res.stdout + res.stderr)

    bad = tmp / "bad.pptx"
    bad.write_bytes(b"not a zip")
    res = run(str(deck), "--export", str(bad), "--review", str(clean_dir))
    check("a file that is not a pptx is refused with one line",
          res.returncode == 1 and "not a .pptx" in (res.stdout + res.stderr)
          and "Traceback" not in res.stderr, res.stdout + res.stderr)

    # 6. the baseline leg --------------------------------------------------
    base_dir = tmp / ".base"
    write_render(base_dir, deck, [dict(b) for b in blocks])
    baseline = tmp / "baseline.json"
    res = run(str(deck), "--review", str(base_dir), "--save-baseline", str(baseline))
    check("--save-baseline writes the approved state",
          res.returncode == 0 and baseline.is_file(), res.stdout + res.stderr)
    res = run(str(deck), "--review", str(base_dir), "--baseline", str(baseline))
    check("an unchanged render passes its own baseline", res.returncode == 0, res.stdout + res.stderr)

    bumped = tmp / ".bumped"
    bumped_blocks = [dict(b) for b in blocks]
    bumped_blocks[0] = block(0, "把一件事讲清楚", {"x": 96, "y": 461, "w": 961, "h": 690},
                             slot="title", font=120.0, lines=6)
    write_render(bumped, deck, bumped_blocks)
    res = run(str(deck), "--review", str(bumped), "--baseline", str(baseline))
    report = load_report(bumped)
    off = [i for i in report["issues"] if i["kind"] == "off-by"]
    check("a font-size change is reported against the baseline with the culprit block",
          res.returncode == 1 and off and off[0]["culprit_block_id"] == "title", json.dumps(off[:1]))
    check("both the moved box and the font change are measured",
          off and off[0]["delta_px"] > 100 and "font" in off[0]["description"], json.dumps(off[:1]))

    grown = tmp / ".grown"
    write_render(grown, deck, [dict(b) for b in blocks] + [
        block(9, "新加的一段", {"x": 96, "y": 700, "w": 300, "h": 30}, font=22.0, lines=1)])
    res = run(str(deck), "--review", str(grown), "--baseline", str(baseline))
    report = load_report(grown)
    check("a block that is new since the baseline is reported",
          res.returncode == 1 and any(i.get("culprit_block_id") == "block#9"
                                      and i["kind"] == "changed" for i in report["issues"]),
          json.dumps(kinds(report)))

    shrunk = tmp / ".shrunk"
    write_render(shrunk, deck, [dict(b) for b in blocks[:-1]])
    res = run(str(deck), "--review", str(shrunk), "--baseline", str(baseline))
    report = load_report(shrunk)
    check("a block that disappeared is reported",
          any(i["kind"] == "changed" and "disappeared" in i["description"] for i in report["issues"]),
          json.dumps([i["description"] for i in report["issues"]][:2]))

    # 7. the R07 handshake ------------------------------------------------
    rec_dir = tmp / ".record"
    write_render(rec_dir, deck, [dict(b) for b in blocks])
    res = run(str(deck), "--export", str(clean_pptx), "--review", str(rec_dir), "--record")
    rows = [json.loads(l) for l in (rec_dir / "export-reviews.jsonl").read_text().splitlines() if l.strip()]
    check("--record appends a passing export review", rows and rows[-1]["kind"] == "export"
          and rows[-1]["verdict"] == "pass" and rows[-1]["slide"] == 0, json.dumps(rows[-1:]))

    res = run(str(deck), "--export", str(moved_pptx), "--review", str(rec_dir), "--record")
    rows = [json.loads(l) for l in (rec_dir / "export-reviews.jsonl").read_text().splitlines() if l.strip()]
    check("--record records a failing export verdict with its issues",
          rows[-1]["verdict"] == "fail" and rows[-1]["issues"], json.dumps(rows[-1])[:300])

    # finalize needs page reviews too: write them the way `record --kind page` would
    reviewed_dir = tmp / ".finalize"
    state = write_render(reviewed_dir, deck, [dict(b) for b in blocks])
    page = state["pages"][0]
    page_row = {"ts": "2026-09-29T00:00:01", "kind": "page", "slide": 1, "verdict": "pass",
                "summary": "looked at it", "issues": [], "shared_hash": state["shared_hash"],
                "deck_sha": state["deck_sha"], "render_sha1": page["png_sha1"]}
    (reviewed_dir / "reviews.jsonl").write_text(json.dumps(page_row) + "\n", encoding="utf-8")

    def finalize(*extra: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(REVIEW), "finalize", "--out", str(reviewed_dir), *extra],
                              capture_output=True, text=True, encoding="utf-8", errors="replace")

    res = finalize("--after-export")
    check("finalize --after-export blocks while the export is unreviewed",
          res.returncode == 1 and "unreviewed" in res.stdout, res.stdout[-300:])
    run(str(deck), "--export", str(clean_pptx), "--review", str(reviewed_dir), "--record")
    res = finalize("--after-export")
    check("a recorded regress pass unblocks finalize --after-export",
          res.returncode == 0 and "export: pass" in res.stdout, res.stdout[-400:])

    print(f"\ntest_regress: {CHECKS - len(FAILURES)}/{CHECKS} checks passed")
    if FAILURES:
        print("failed: " + "; ".join(FAILURES))
        return 1
    print("OK — regress")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
