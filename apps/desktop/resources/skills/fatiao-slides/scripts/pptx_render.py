#!/usr/bin/env python3
"""Render every slide of a .pptx to per-slide PNG images.

Pipeline: an office backend turns the deck into a PDF, then poppler (pdftoppm, or
pdftocairo as an alternate) splits the PDF into one PNG per slide.

The office backend is resolved once, by the shared helper
(fatiao-docs/scripts/office/soffice.py -> resolve_office_cli):
  * the engine CLI bundled with the app -- `dsoffice convert --input … --output …`
  * a user-installed LibreOffice -- `soffice --headless --convert-to pdf --outdir …`
Those two take *different arguments*, and the helper (run_office +
engine_convert_args) is what keeps the shapes apart; this script never builds a
`soffice` command line itself.

Output is JSON. When both tools are present:
  {"rendered": true, "files": ["render/slide-1.png", ...]}
When a tool is missing the script still exits 0 and reports:
  {"rendered": false, "missing": ["office-engine-or-soffice"], "guidance": "..."}
so callers can degrade gracefully (fall back to pptx_read.py --outline).
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

try:  # UTF-8 console + interpreter candidates; same directory as this script
    from runner import reconfigure_stdio
except ImportError:  # pragma: no cover - defensive only
    def reconfigure_stdio() -> None:  # type: ignore[misc]
        pass
import tempfile

_HERE = Path(__file__).resolve().parent
_SKILLS_ROOT = _HERE.parent.parent  # <skills>/<slug>/scripts -> <skills>

# What `missing` names when neither the bundled engine nor LibreOffice is around.
MISSING_OFFICE = "office-engine-or-soffice"


def _office_helper():
    """The shared `office.soffice` module (owned by the fatiao-docs skill), or None.

    A skill script only has its OWN scripts dir on sys.path, so the sibling
    fatiao-docs scripts dir has to be added before `import office`. Lazy (not at
    import time) so a missing helper degrades to `rendered: false` instead of a
    traceback.
    """
    try:
        from office import soffice

        return soffice
    except ImportError:
        pass
    sibling = _SKILLS_ROOT / "fatiao-docs" / "scripts"
    try:
        if (sibling / "office" / "soffice.py").is_file():
            sys.path.insert(0, str(sibling))
            from office import soffice

            return soffice
    except OSError:  # pragma: no cover - defensive
        pass
    return None


def find_tools():
    """Return (office_backend, splitter, missing).

    `office_backend` is the shared helper's `resolve_office_cli()` result, or None
    when neither the engine nor LibreOffice can be found.
    """
    office = _office_helper()
    backend = office.resolve_office_cli() if office is not None else None
    splitter = shutil.which("pdftoppm") or shutil.which("pdftocairo")
    missing = []
    if backend is None:
        missing.append(MISSING_OFFICE)
    if not splitter:
        missing.append("pdftoppm (or pdftocairo)")
    return backend, splitter, missing


def _to_pdf(pptx_path, work_dir, timeout=300):
    """Deck -> PDF through whichever office backend is resolved; returns the PDF path.

    Its own function so the dispatch can be asserted directly: the engine wants
    `convert --input X --output Y` (a path that must not exist yet) while
    LibreOffice wants `--convert-to pdf --outdir D` and names the output itself.
    """
    office = _office_helper()
    if office is None:
        raise SystemExit("the shared office helper (fatiao-docs skill) is not installed")
    backend = office.resolve_office_cli()
    if backend is None:
        raise SystemExit(office.office_cli_missing_message())

    pdf_path = os.path.join(work_dir, os.path.splitext(os.path.basename(pptx_path))[0] + ".pdf")
    if backend.kind == "engine":
        args = office.engine_convert_args(pptx_path, pdf_path)
    else:
        args = ["--headless", "--convert-to", "pdf", "--outdir", work_dir, pptx_path]

    proc = office.run_office(
        args, timeout=timeout, capture_output=True, text=True,
        encoding="utf-8", errors="replace", backend=backend)
    if proc.returncode != 0 or not os.path.exists(pdf_path):
        detail = (proc.stderr or "").strip() or f"exited {proc.returncode}"
        raise SystemExit(f"office PDF conversion failed: {detail}")
    return pdf_path


def render(pptx_path, out_dir, prefix, dpi):
    _, splitter, missing = find_tools()
    if missing:
        return {
            "rendered": False, "missing": missing,
            "guidance": "Install LibreOffice or the app's bundled office engine "
                        "(dsoffice), plus poppler-utils (pdftoppm/pdftocairo), to "
                        "render slides. Without them, verify decks with "
                        "pptx_read.py --outline instead.",
        }

    os.makedirs(out_dir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        pdf = _to_pdf(pptx_path, tmp)
        out_prefix = os.path.join(out_dir, prefix)
        proc = subprocess.run(
            [splitter, "-png", "-r", str(dpi), pdf, out_prefix],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=300)
        if proc.returncode != 0:
            raise SystemExit(f"{os.path.basename(splitter)} failed: "
                             f"{proc.stderr}")

    files = sorted(glob.glob(out_prefix + "*.png"))
    return {"rendered": True, "files": files}


def main(argv=None):
    reconfigure_stdio()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(
        description="Render each slide of a .pptx to a PNG via "
                    "soffice + pdftoppm/pdftocairo.",
        epilog=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pptx", help="path to the .pptx file")
    parser.add_argument("--outdir", default="render",
                        help="directory for PNGs (default: ./render)")
    parser.add_argument("--prefix", default="slide",
                        help="PNG filename prefix (default: slide)")
    parser.add_argument("--dpi", type=int, default=100,
                        help="render resolution (default: 100)")
    args = parser.parse_args(argv)

    result = render(args.pptx, args.outdir, args.prefix, args.dpi)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
