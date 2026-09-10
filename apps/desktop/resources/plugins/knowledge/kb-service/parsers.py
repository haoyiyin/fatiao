"""Format parsers for the fatiao knowledge base.

`_read_file(path)` dispatches on file extension to the per-format handlers below.
All handlers return plain text (str). Heavy third-party imports are kept lazy so a
missing optional dependency only breaks the format that actually needs it. The
`ocr` and `audio` modules are added in later slices and are always lazy.
"""

import csv
import io
import json
import os


class UnsupportedFormat(Exception):
    def __init__(self, ext):
        self.ext = ext
        super().__init__(f"unsupported file extension: {ext or '(none)'}")


class ParseError(Exception):
    def __init__(self, msg, code="E_KB_PARSE_FAILED"):
        self.code = code
        super().__init__(msg)


def _decode_bytes(raw):
    """Decode bytes as utf-8, falling back to gb18030 (Chinese Windows files)."""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        try:
            return raw.decode("gb18030")
        except UnicodeDecodeError:
            return raw.decode("utf-8", errors="replace")


def read_text(path):
    with open(path, "rb") as fh:
        return _decode_bytes(fh.read())


def read_pdf(path):
    from pypdf import PdfReader

    reader = PdfReader(path)
    text = "\n".join((page.extract_text() or "") for page in reader.pages)
    if len(text.strip()) < 200:
        # Scanned PDF: needs OCR (added in a later slice).
        try:
            from ocr import pdf_to_text
        except ImportError:
            raise ParseError(
                "这份文件暂时无法识别", "E_KB_TESSERACT_FAILED"
            )
        try:
            return pdf_to_text(path)
        except RuntimeError as exc:
            raise ParseError("这份文件暂时无法识别", "E_KB_TESSERACT_FAILED") from exc
    return text


def read_docx(path):
    from docx import Document

    doc = Document(path)
    parts = [p.text for p in doc.paragraphs]
    for table in doc.tables:
        for row in table.rows:
            parts.append("\t".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def read_pptx(path):
    from pptx import Presentation

    prs = Presentation(path)
    parts = []
    for index, slide in enumerate(prs.slides, 1):
        parts.append(f"--- Slide {index} ---")
        for shape in slide.shapes:
            if not shape.has_text_frame:
                continue
            for para in shape.text_frame.paragraphs:
                text = "".join(run.text for run in para.runs)
                if text:
                    parts.append(text)
    return "\n".join(parts)


def read_xlsx(path):
    from openpyxl import load_workbook

    wb = load_workbook(path, read_only=True, data_only=True)
    parts = []
    for ws in wb.worksheets:
        parts.append(f"=== {ws.title} ===")
        for row in ws.iter_rows(values_only=True):
            parts.append("\t".join("" if v is None else str(v) for v in row))
    wb.close()
    return "\n".join(parts)


def read_csv(path):
    with open(path, "rb") as fh:
        text = _decode_bytes(fh.read())
    sample = text[:4096]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",\t;|")
    except csv.Error:
        dialect = csv.excel
    rows = ["\t".join(row) for row in csv.reader(io.StringIO(text), dialect)]
    return "\n".join(rows)


def read_html(path):
    from bs4 import BeautifulSoup

    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        soup = BeautifulSoup(fh.read(), "html.parser")
    lines = soup.get_text("\n").splitlines()
    return "\n".join(line.strip() for line in lines if line.strip())


def read_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    return json.dumps(data, ensure_ascii=False, indent=2)


def read_yaml(path):
    import yaml

    with open(path, "r", encoding="utf-8") as fh:
        data = yaml.safe_load(fh)
    if data is None:
        return ""
    if isinstance(data, (str, int, float, bool)):
        return str(data)
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)


def read_epub(path):
    import ebooklib
    from ebooklib import epub
    from bs4 import BeautifulSoup

    book = epub.read_epub(path)
    parts = []
    for item in book.get_items_of_type(ebooklib.ITEM_DOCUMENT):
        html = item.get_content().decode("utf-8", errors="replace")
        soup = BeautifulSoup(html, "html.parser")
        lines = soup.get_text("\n").splitlines()
        text = "\n".join(line.strip() for line in lines if line.strip())
        if text:
            parts.append(f"### {item.get_name()}\n{text}")
    return "\n\n".join(parts)


def read_rtf(path):
    from striprtf.striprtf import rtf_to_text

    return rtf_to_text(path)


def read_msg(path):
    import extract_msg

    msg = extract_msg.Message(path)
    parts = []
    if msg.subject:
        parts.append(f"Subject: {msg.subject}")
    if msg.body:
        parts.append(msg.body)
    attachments = []
    for att in msg.attachments or []:
        name = getattr(att, "longFilename", None) or getattr(att, "filename", None)
        if name:
            attachments.append(str(name))
    if attachments:
        parts.append("Attachments: " + ", ".join(attachments))
    return "\n\n".join(parts)


def read_ipynb(path):
    with open(path, "r", encoding="utf-8") as fh:
        nb = json.load(fh)
    parts = []
    for cell in nb.get("cells", []):
        source = cell.get("source", "")
        if isinstance(source, list):
            source = "".join(source)
        if source:
            parts.append(source)
    return "\n\n".join(parts)


def read_image(path):
    try:
        from ocr import image_to_text
    except ImportError:
        raise ParseError(
            "这张图片暂时无法识别", "E_KB_TESSERACT_FAILED"
        )
    try:
        return image_to_text(path)
    except RuntimeError as exc:
        raise ParseError("这张图片暂时无法识别", "E_KB_TESSERACT_FAILED") from exc


def read_audio(path):
    try:
        from audio import transcribe
    except ImportError as exc:
        raise ParseError("这段音频暂时无法识别", "E_KB_AUDIO_UNAVAILABLE") from exc
    try:
        text, lang = transcribe(path)
        return f"[{lang}] {text}"
    except ImportError as exc:
        raise ParseError("这段音频暂时无法识别", "E_KB_AUDIO_UNAVAILABLE") from exc
    except Exception as exc:
        raise ParseError("这段音频暂时无法识别", "E_KB_AUDIO_UNAVAILABLE") from exc


_READERS = {
    ".txt": read_text,
    ".md": read_text,
    ".pdf": read_pdf,
    ".docx": read_docx,
    ".pptx": read_pptx,
    ".xlsx": read_xlsx,
    ".xlsm": read_xlsx,
    ".csv": read_csv,
    ".html": read_html,
    ".htm": read_html,
    ".json": read_json,
    ".yaml": read_yaml,
    ".yml": read_yaml,
    ".epub": read_epub,
    ".rtf": read_rtf,
    ".msg": read_msg,
    ".ipynb": read_ipynb,
    ".png": read_image,
    ".jpg": read_image,
    ".jpeg": read_image,
    ".bmp": read_image,
    ".tiff": read_image,
    ".webp": read_image,
    ".mp3": read_audio,
    ".wav": read_audio,
    ".m4a": read_audio,
    ".flac": read_audio,
    ".ogg": read_audio,
}


def _read_file(path):
    ext = os.path.splitext(path)[1].lower()
    handler = _READERS.get(ext)
    if handler is None:
        raise UnsupportedFormat(ext)
    return handler(path)
