"""OCR entry points: extract text from images and (scanned) PDFs.

`image_to_text` / `pdf_to_text` resolve the portable Tesseract install lazily, so
the heavy installer/engine only materializes when OCR is actually requested.
"""

import os
import sys
import tempfile
from pathlib import Path

import pytesseract
from PIL import Image, ImageDraw

from ensure_tesseract import ensure_tesseract

_TESSERACT_CMD = None


def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )


def ensure_tesseract_path(data_root=None):
    global _TESSERACT_CMD
    if _TESSERACT_CMD is None:
        _TESSERACT_CMD = ensure_tesseract(data_root or _default_data_root())
        pytesseract.pytesseract.tesseract_cmd = _TESSERACT_CMD
    return _TESSERACT_CMD


def image_to_text(img_path):
    ensure_tesseract_path()
    with Image.open(img_path) as img:
        return pytesseract.image_to_string(img, lang="chi_sim+eng").strip()


def pdf_to_text(pdf_path):
    import pymupdf

    ensure_tesseract_path()
    pages = []
    with pymupdf.open(pdf_path) as doc:
        for page in doc:
            pix = page.get_pixmap(dpi=200)
            img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            pages.append(pytesseract.image_to_string(img, lang="chi_sim+eng").strip())
    return "\n\n".join(pages)


def _selfcheck():
    try:
        exe = ensure_tesseract_path()
    except Exception as exc:  # noqa: BLE001 - report skip, don't fail on network outage
        print(f"SKIP: tesseract unavailable: {exc}")
        return 0

    print(f"PASS: tesseract at {exe}")

    img_path = Path(tempfile.gettempdir()) / "fatiao_ocr_selfcheck.png"
    img = Image.new("RGB", (900, 120), "white")
    draw = ImageDraw.Draw(img)
    draw.text((20, 40), "Fatiao OCR 测试 123", fill="black")
    img.save(img_path)

    text = image_to_text(str(img_path))
    print(f"OCR: {text!r}")
    if "Fatiao" not in text or "123" not in text:
        print("FAIL: ASCII fragments missing from OCR output")
        return 1
    print("PASS: OCR recognized ASCII fragments (Fatiao, 123)")
    return 0


if __name__ == "__main__":
    if "--selfcheck" in sys.argv:
        sys.exit(_selfcheck())
    print(ensure_tesseract_path(os.environ.get("FATIAO_KB_DATA_ROOT")))
