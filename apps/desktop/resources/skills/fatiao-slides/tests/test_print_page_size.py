#!/usr/bin/env python3
"""Test: a deck prints one slide per page at its own canvas size (issue #7 N2/R21).

Run:  python tests/test_print_page_size.py

The bug: the templates declare no `@page`, so Chrome's `--print-to-pdf` — the
default "Print / Save as PDF" path a user hits from the deck — fell back to US
Letter portrait (612x792pt). Every slide is authored on an absolutely-sized
1920x1080 canvas (`padding:72px 96px`, fixed column widths), so inside a Letter
sheet the body columns collapsed to 1-2 characters per line and top/bottom got
clipped. Measured on two independent real templates: 8 pages and 16 pages.

The fix lives in the two assets, not in the templates:
  * `assets/base.css` declares `@page{size:1920px 1080px;margin:0}` in its print
    block — the JS-less default;
  * `assets/runtime.js` reads the deck's resolved canvas (data-w/data-h, then a
    --deck-w/--deck-h custom property, then the 1920x1080 default) and appends a
    matching `@page` rule, because CSS `@page{size:…}` cannot take `var()`.

What runs here:
  * always: the two assets actually carry those rules (static, no browser);
  * with a Chromium: the real templates are printed with headless
    `--print-to-pdf` and the PDF is read back —
      - a default-canvas deck  -> Page size 1440x810pt, Pages == slide count;
      - the same deck with data-w="1080" data-h="1440" -> 810x1080pt, equal pages;
      - the same deck with runtime.js removed -> the base.css default, 1440x810pt;
      - a base.css with every `@page` stripped and no runtime -> US Letter, the
        bug, which is why the rule is load-bearing.

The Chromium is found by `scripts/review.py`'s discovery (Windows / macOS / Linux,
plus the `FATIAO_SLIDES_CHROME` override), and page count + page size come from
`pdfinfo` when poppler is installed and from the PDF's own page tree otherwise.

No network: Chrome is launched with `--host-resolver-rules=MAP * ~NOTFOUND` and
`--disable-remote-fonts`, the same offline flags `scripts/review.py` uses. With no
Chromium the browser half prints `SKIP …` and exits 0 — a print test that silently
passed without a real print would be worse than none.
"""

from __future__ import annotations

import atexit
import importlib.util
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent                      # the fatiao-slides skill directory
BASE_CSS = ROOT / "assets" / "base.css"
RUNTIME_JS = ROOT / "assets" / "runtime.js"
REVIEW = ROOT / "scripts" / "review.py"

# The print half needs a real multi-slide deck whose assets sit at `../../../assets/`
# (the old `templates/full-decks/<deck>/` layout). That library was retired in D13, so
# compose an equivalent fixture from the single-page blocks instead.
_FIXTURE_DIR = Path(tempfile.mkdtemp(prefix="ft-print-fixture-"))
atexit.register(shutil.rmtree, _FIXTURE_DIR, ignore_errors=True)
_FIXTURE_SLUGS = ["cover-split", "agenda", "hero-number", "table",
                  "comparison", "process-steps", "pros-cons", "cta-closing"]


def _section_of(slug: str) -> str:
    text = (ROOT / "templates" / "single-page" / f"{slug}.html").read_text(encoding="utf-8")
    match = re.search(r'<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>.*?</section>', text, re.S)
    assert match, f"no <section class=\"slide\"> in {slug}.html"
    return re.sub(r'\s*data-page="[^"]*"', "", match.group(0), count=1)


def _build_fixture() -> Path:
    sections = "\n".join(_section_of(s) for s in _FIXTURE_SLUGS)
    html = (
        '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>print fixture</title>\n'
        '<link rel="stylesheet" href="../../../assets/fonts.css">\n'
        '<link rel="stylesheet" href="../../../assets/base.css">\n'
        '<link rel="stylesheet" href="style.css">\n</head><body>\n<div class="deck">\n'
        + sections + '\n</div>\n<script src="../../../assets/runtime.js"></script>\n</body></html>\n'
    )
    (_FIXTURE_DIR / "index.html").write_text(html, encoding="utf-8")
    (_FIXTURE_DIR / "style.css").write_text(":root{--bg:#ffffff}\n", encoding="utf-8")
    return _FIXTURE_DIR / "index.html"


TEMPLATE = _build_fixture()

# 1920x1080 CSS px per the print sheet -> 1440x810 pt (1px = 0.75pt).
DEFAULT_PT = (1440.0, 810.0)
CUSTOM_PT = (810.0, 1080.0)             # data-w="1080" data-h="1440" (3:4)
LETTER_PT = (612.0, 792.0)

failures = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global failures
    if cond:
        print(f"PASS {name}")
    else:
        failures += 1
        print(f"FAIL {name} {detail}")


def skip(msg: str) -> None:
    print(f"SKIP {msg}")


# ── static: the two assets ship the rules, no browser needed ─────────────

base_css = BASE_CSS.read_text(encoding="utf-8")
runtime_js = RUNTIME_JS.read_text(encoding="utf-8")

check("base.css declares the default print sheet",
      re.search(r"@page\s*\{\s*size:\s*1920px\s+1080px\s*;\s*margin:\s*0\s*\}", base_css)
      is not None)
check("base.css keeps it inside the @media print block",
      bool(re.search(r"@media\s+print\s*\{[\s\S]*?@page\s*\{", base_css)))
check("base.css still breaks one page per slide",
      "page-break-after:always" in base_css and ".slide{" in base_css)
check("runtime.js injects an @page rule from the resolved canvas",
      "@page{size:" in runtime_js and "--deck-h" in runtime_js)
check("runtime.js marks the injected rule for tests / debugging",
      "data-deck-page-size" in runtime_js)
check("runtime.js resolves data-w/data-h before the 1920x1080 default",
      all(token in runtime_js for token in
          ("'data-w'", "'data-h'", "'--deck-w'", "'--deck-h'", "1920", "1080")))
check("runtime.js leaves fluid decks on the base.css default",
      bool(re.search(r"data-fit'\)\s*===\s*'fluid'\)\s*return", runtime_js)))

# ── find a Chromium; skip the print half without one ─────────────────────

def _review_module():
    """`scripts/review.py` — the skill's only browser-invoking module, and already the
    owner of "where is a Chromium on this machine?" The Linux-only list that used to
    live here returned None on Windows (Chrome sits in `%PROGRAMFILES%`), so this whole
    suite silently SKIPped on the very machines issue #7 N2 was measured on."""
    spec = importlib.util.spec_from_file_location("fatiao_print_review", REVIEW)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def find_chrome() -> Path | None:
    try:
        found = _review_module().find_chrome()
    except Exception:  # noqa: BLE001 - a broken sibling module must not kill the gate
        found = None
    if found is not None:
        return found
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                 "chrome", "msedge"):
        located = shutil.which(name)
        if not located:
            continue
        cand = Path(located)
        try:
            if cand.is_file() and cand.stat().st_size:
                return cand
        except OSError:
            continue
    return None


chrome = find_chrome()
if chrome is None:
    skip("no Chromium on this machine — print page-size tests not run "
         "(set FATIAO_SLIDES_CHROME=<path> to point at one)")
    print(f"\n{0} failure(s) (print half skipped)")
    raise SystemExit(0)

print(f"# chrome: {chrome}")
print(f"# pdfinfo: {'yes' if shutil.which('pdfinfo') else 'no (reading the page tree directly)'}")


def print_pdf(html: Path, pdf: Path) -> subprocess.CompletedProcess:
    """One headless print. Same offline flags review.py uses; no user-data-dir."""
    cmd = [
        str(chrome),
        "--headless=new",
        "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
        "--no-first-run", "--no-default-browser-check", "--disable-extensions",
        "--disable-background-networking", "--disable-sync", "--disable-translate",
        "--disable-remote-fonts",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--no-pdf-header-footer",
        f"--print-to-pdf={pdf}",
        html.resolve().as_uri(),
    ]
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=120)


def pdf_pages_size(pdf: Path) -> tuple[int, tuple[float, float]]:
    """Page count + size: `pdfinfo` when poppler is installed, else the PDF's own page tree.

    The fallback is what makes this regression runnable on Windows builds of Fatiao,
    where a Chromium is present but poppler is not — i.e. on the machines issue #7 N2
    was measured on, where the old hard `pdfinfo` requirement made the suite SKIP."""
    if shutil.which("pdfinfo"):
        out = subprocess.run(["pdfinfo", str(pdf)], capture_output=True, text=True,
                             encoding="utf-8", errors="replace").stdout
        pages_hit = re.search(r"^Pages:\s+(\d+)", out, re.M)
        size_hit = re.search(r"^Page size:\s+([\d.]+)\s*x\s*([\d.]+)", out, re.M)
        assert pages_hit and size_hit, out
        return int(pages_hit.group(1)), (float(size_hit.group(1)), float(size_hit.group(2)))
    parsed = pages_size_from_bytes(pdf.read_bytes())
    assert parsed, f"neither pdfinfo nor a readable page tree: {pdf}"
    return parsed


def pages_size_from_bytes(raw: bytes) -> tuple[int, tuple[float, float]] | None:
    """Read page count + MediaBox straight out of the bytes, without poppler.

    Chrome's `--print-to-pdf` writes an uncompressed page tree, so `/Type /Page` and
    `/MediaBox [0 0 1440 810]` appear verbatim (verified on a 10-page deck: 10 page
    objects, one distinct box). Anything this scan cannot prove — object streams, or
    pages that do not agree on one box — returns None so the caller fails instead of
    inventing a page size.
    """
    pages = len(re.findall(rb"/Type\s*/Page\b", raw))
    boxes = re.findall(rb"/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]", raw)
    if not pages or not boxes or len(set(boxes)) != 1:
        return None
    x0, y0, x1, y1 = (float(v) for v in boxes[0])
    return pages, (abs(x1 - x0), abs(y1 - y0))


def close(a: float, b: float, tol: float = 0.51) -> bool:
    return abs(a - b) <= tol


SLIDE_RE = re.compile(r"<section\b[^>]*\bclass=\"[^\"]*\bslide\b")
ASSETS_PREFIX = "../../../assets/"


def build_variant(dst: Path, *, deck_attrs: str = "", drop_runtime: bool = False,
                  base_css_path: Path | None = None) -> tuple[Path, int]:
    """Copy the real template, keep every asset, optionally retag .deck."""
    src = TEMPLATE.read_text(encoding="utf-8")
    slide_count = len(SLIDE_RE.findall(src))
    if deck_attrs:
        src, n = re.subn(r'<div class="deck">', f'<div class="deck" {deck_attrs}>', src, count=1)
        assert n == 1, "template lost its .deck element"
    if drop_runtime:
        src, n = re.subn(r'<script[^>]*runtime\.js[^>]*></script>\s*', "", src)
        assert n == 1, "template lost its runtime.js script tag"
    if base_css_path is not None:
        src = src.replace(ASSETS_PREFIX + "base.css",
                          base_css_path.resolve().as_uri())
    src = src.replace(ASSETS_PREFIX, (ROOT / "assets").resolve().as_uri() + "/")
    dst.mkdir(parents=True, exist_ok=True)
    (dst / "index.html").write_text(src, encoding="utf-8")
    shutil.copy(TEMPLATE.parent / "style.css", dst / "style.css")
    return dst / "index.html", slide_count


with tempfile.TemporaryDirectory() as tmp:
    tmpdir = Path(tmp)
    slides_seen = 0

    # 1. default canvas, real template, runtime present -> base.css + injected agree
    html, n = build_variant(tmpdir / "default")
    res = print_pdf(html, tmpdir / "default.pdf")
    check("default variant printed", res.returncode == 0, res.stderr[-300:])
    pages, size = pdf_pages_size(tmpdir / "default.pdf")
    check("default 1920x1080 deck prints at 16:9 pt", close(size[0], DEFAULT_PT[0]) and close(size[1], DEFAULT_PT[1]),
          f"{size} != {DEFAULT_PT}")
    check("default deck prints one page per slide", pages == n, f"pages={pages} slides={n}")
    print(f"# default : Page size {size[0]:g} x {size[1]:g} pts, Pages {pages} (slides {n})")
    slides_seen = n

    if shutil.which("pdfinfo"):
        # On a box WITH poppler the stdlib reader is dead weight unless it is pinned to
        # the same answer: it is the only reader on Windows, where the print regression
        # now actually runs, and a wrong page size there would pass silently otherwise.
        from_bytes = pages_size_from_bytes((tmpdir / "default.pdf").read_bytes())
        check("the no-poppler reader agrees with pdfinfo on the same bytes",
              from_bytes == (pages, size), f"{from_bytes} != {(pages, size)}")

    # 2. custom canvas via the documented escape hatch: data-w / data-h
    html, n = build_variant(tmpdir / "custom", deck_attrs='data-w="1080" data-h="1440"')
    res = print_pdf(html, tmpdir / "custom.pdf")
    check("custom-canvas variant printed", res.returncode == 0, res.stderr[-300:])
    pages, size = pdf_pages_size(tmpdir / "custom.pdf")
    check("1080x1440 deck prints at 3:4 pt", close(size[0], CUSTOM_PT[0]) and close(size[1], CUSTOM_PT[1]),
          f"{size} != {CUSTOM_PT}")
    check("custom-canvas deck prints one page per slide", pages == n, f"pages={pages} slides={n}")
    print(f"# custom  : Page size {size[0]:g} x {size[1]:g} pts, Pages {pages} (slides {n})")

    # 3. no JavaScript: @page can only come from base.css, so the default must win
    html, n = build_variant(tmpdir / "nojs", drop_runtime=True)
    print_pdf(html, tmpdir / "nojs.pdf")
    pages, size = pdf_pages_size(tmpdir / "nojs.pdf")
    check("a JS-less deck still prints at the base.css default",
          close(size[0], DEFAULT_PT[0]) and close(size[1], DEFAULT_PT[1]), f"{size}")
    check("a JS-less deck keeps one page per slide", pages == n, f"pages={pages} slides={n}")
    print(f"# nojs    : Page size {size[0]:g} x {size[1]:g} pts, Pages {pages} (slides {n})")

    # 4. reverse: strip @page and the runtime -> US Letter, the exact bug (N2).
    bare = tmpdir / "letter-assets"
    bare.mkdir()
    stripped = re.sub(r"@page\s*\{[^}]*\}", "", BASE_CSS.read_text(encoding="utf-8"))
    (bare / "base.css").write_text(stripped, encoding="utf-8")
    html, n = build_variant(tmpdir / "letter", drop_runtime=True, base_css_path=bare / "base.css")
    print_pdf(html, tmpdir / "letter.pdf")
    pages, size = pdf_pages_size(tmpdir / "letter.pdf")
    check("without any @page rule Chrome falls back to US Letter (the bug)",
          close(size[0], LETTER_PT[0]) and close(size[1], LETTER_PT[1]), f"{size}")
    print(f"# no-@page : Page size {size[0]:g} x {size[1]:g} pts, Pages {pages}  <- the collapse we fixed")

    assert slides_seen  # a template with no slides would make every count trivially true

print(f"\n{'FAILED ' + str(failures) if failures else 'OK — print_page_size'}")
sys.exit(1 if failures else 0)
