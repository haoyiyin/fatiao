---
name: ocr-and-documents
description: "Extract text from PDFs, scans, and images (pymupdf, marker-pdf, PaddleOCR)."
version: 3.0.0
author: Hermes Agent (PaddleOCR section derived from claude-office-skills smart-ocr, MIT)
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [PDF, Documents, Images, Screenshots, Research, Arxiv, Text-Extraction, OCR]
    related_skills: [pdf, fatiao-docs, fatiao-sheets, fatiao-slides]
---

# PDF & Document Extraction

For DOCX: see the `fatiao-docs` skill (documents are Markdown now; it also owns in-place .docx edits) or use `python-docx` for structured reads.
For PPTX: see the `fatiao-slides` skill (decks are paged HTML now; it owns .pptx read and in-place edit).
For PDF manipulation (merge, split, forms, watermarks, creation): see the `pdf` skill.
This skill covers **text extraction from PDFs, scanned documents, and images** (OCR).

> **Coming from a `read_file` EXTRACTION COVERAGE WARNING?** `read_file` auto-converts local PDFs but reads the text layer only; the warning footer lists the pages that yielded no text (scanned images). For a handful of pages, render + vision is fastest: `pdftoppm -jpeg -r 150 -f N -l N file.pdf /tmp/page` then `vision_analyze` each image. For bulk OCR of many pages, use marker-pdf below (Step 2).

## Step 0: What are you extracting from?

| Input | Engine | Where |
|-------|--------|-------|
| Anything with a URL | `web_extract` (Firecrawl) | Step 1 |
| Text-based PDF | pymupdf | below |
| Scanned PDF, equations, tables, forms, complex layout | marker-pdf | below |
| A standalone **image / screenshot / photo** (no PDF) | **PaddleOCR** | below |
| Arxiv paper | `web_extract` | below |

Rule of thumb: **PDF or scan → pymupdf first, marker-pdf when quality matters; a plain image → PaddleOCR; a URL → `web_extract`.**

## Step 1: Remote URL Available?

If the document has a URL, **always try `web_extract` first**:

```
web_extract(urls=["https://arxiv.org/pdf/2402.03300"])
web_extract(urls=["https://example.com/report.pdf"])
```

This handles PDF-to-markdown conversion via Firecrawl with no local dependencies.

Only use local extraction when: the file is local, web_extract fails, or you need batch processing.

## Step 2: Choose Local Extractor

| Feature | pymupdf (~25MB) | marker-pdf (~3-5GB) |
|---------|-----------------|---------------------|
| **Text-based PDF** | ✅ | ✅ |
| **Scanned PDF (OCR)** | ❌ | ✅ (90+ languages) |
| **Tables** | ✅ (basic) | ✅ (high accuracy) |
| **Equations / LaTeX** | ❌ | ✅ |
| **Code blocks** | ❌ | ✅ |
| **Forms** | ❌ | ✅ |
| **Headers/footers removal** | ❌ | ✅ |
| **Reading order detection** | ❌ | ✅ |
| **Images extraction** | ✅ (embedded) | ✅ (with context) |
| **Images → text (OCR)** | ❌ | ✅ |
| **EPUB** | ✅ | ✅ |
| **Markdown output** | ✅ (via pymupdf4llm) | ✅ (native, higher quality) |
| **Install size** | ~25MB | ~3-5GB (PyTorch + models) |
| **Speed** | Instant | ~1-14s/page (CPU), ~0.2s/page (GPU) |

**Decision**: Use pymupdf unless you need OCR, equations, forms, or complex layout analysis.

If the user needs marker capabilities but the system lacks ~5GB free disk:
> "This document needs OCR/advanced extraction (marker-pdf), which requires ~5GB for PyTorch and models. Your system has [X]GB free. Options: free up space, provide a URL so I can use web_extract, or I can try pymupdf which works for text-based PDFs but not scanned documents or equations."

---

## pymupdf (lightweight)

```bash
pip install pymupdf pymupdf4llm
```

**Via helper script**:
```bash
python scripts/extract_pymupdf.py document.pdf              # Plain text
python scripts/extract_pymupdf.py document.pdf --markdown    # Markdown
python scripts/extract_pymupdf.py document.pdf --tables      # Tables
python scripts/extract_pymupdf.py document.pdf --images out/ # Extract images
python scripts/extract_pymupdf.py document.pdf --metadata    # Title, author, pages
python scripts/extract_pymupdf.py document.pdf --pages 0-4   # Specific pages
```

**Inline**:
```bash
python3 -c "
import pymupdf
doc = pymupdf.open('document.pdf')
for page in doc:
    print(page.get_text())
"
```

---

## marker-pdf (high-quality OCR)

```bash
# Check disk space first
python scripts/extract_marker.py --check

pip install marker-pdf
```

**Via helper script**:
```bash
python scripts/extract_marker.py document.pdf                # Markdown
python scripts/extract_marker.py document.pdf --json         # JSON with metadata
python scripts/extract_marker.py document.pdf --output_dir out/  # Save images
python scripts/extract_marker.py scanned.pdf                 # Scanned PDF (OCR)
python scripts/extract_marker.py document.pdf --use_llm      # LLM-boosted accuracy
```

**CLI** (installed with marker-pdf):
```bash
marker_single document.pdf --output_dir ./output
marker /path/to/folder --workers 4    # Batch
```

---

## PaddleOCR (standalone images, screenshots, 100+ languages)

Use this when the input is an **image** (`.png/.jpg/.webp`, a screenshot, a photo of a page/business card/receipt) rather than a PDF. For scanned **PDFs** marker-pdf is usually better (it preserves document structure); reach for PaddleOCR when you need per-line boxes, confidence scores, or a language marker-pdf's default OCR set does not cover.

```bash
# CPU
pip install paddlepaddle paddleocr
# GPU (CUDA 11.x)
pip install paddlepaddle-gpu paddleocr
# helpers used below
pip install pdf2image Pillow
```

```python
from paddleocr import PaddleOCR

ocr = PaddleOCR(use_angle_cls=True, lang='en')   # 'ch', 'cht', 'japan', 'korean',
                                                 # 'french', 'german', 'spanish',
                                                 # 'russian', 'arabic', 'vi', ...
result = ocr.ocr('image.png', cls=True)          # -> [[ [box, (text, confidence)], ... ]]

for line in result[0]:
    box  = line[0]      # [[x1,y1],[x2,y2],[x3,y3],[x4,y4]]
    text = line[1][0]   # recognized string
    conf = line[1][1]   # 0..1
    print(f"{text} ({conf:.2f})")
```

**Scanned PDF → images → PaddleOCR** (when you want lines+confidence, not a markdown doc):
```python
from pdf2image import convert_from_path
for i, img in enumerate(convert_from_path('scanned.pdf')):
    img.save(f'/tmp/p{i}.png')
    res = ocr.ocr(f'/tmp/p{i}.png')
    print(f'--- page {i+1} ---')
    print('\n'.join(l[1][0] for l in res[0]))
```

**Reconstruct reading order** — sort by box position and group near-equal `y`:
```python
lines = sorted(
    ({'t': l[1][0], 'y': min(p[1] for p in l[0]), 'x': min(p[0] for p in l[0])} for l in result[0]),
    key=lambda r: (r['y'], r['x']),
)
```

**Preprocess before OCR** when the scan is noisy (grayscale + contrast + sharpen):
```python
from PIL import Image, ImageEnhance, ImageFilter
img = Image.open('scan.jpg').convert('L')
img = ImageEnhance.Contrast(img).enhance(2.0).filter(ImageFilter.SHARPEN)
img.save('/tmp/clean.png')
```

Limitations: handwriting accuracy varies; very small text may be missed; complex backgrounds and strong rotation hurt recall (angle classification helps); GPU is recommended for bulk. Tune with `det_db_thresh` / `det_db_box_thresh` / `det_limit_side_len` when detection is too aggressive or too lax. Full model/language list: <https://github.com/PaddlePaddle/PaddleOCR>.

---

## Arxiv Papers

```
# Abstract only (fast)
web_extract(urls=["https://arxiv.org/abs/2402.03300"])

# Full paper
web_extract(urls=["https://arxiv.org/pdf/2402.03300"])

# Search
web_search(query="arxiv GRPO reinforcement learning 2026")
```

## Split, Merge & Search

pymupdf handles these natively — use `execute_code` or inline Python:

```python
# Split: extract pages 1-5 to a new PDF
import pymupdf
doc = pymupdf.open("report.pdf")
new = pymupdf.open()
for i in range(5):
    new.insert_pdf(doc, from_page=i, to_page=i)
new.save("pages_1-5.pdf")
```

```python
# Merge multiple PDFs
import pymupdf
result = pymupdf.open()
for path in ["a.pdf", "b.pdf", "c.pdf"]:
    result.insert_pdf(pymupdf.open(path))
result.save("merged.pdf")
```

```python
# Search for text across all pages
import pymupdf
doc = pymupdf.open("report.pdf")
for i, page in enumerate(doc):
    results = page.search_for("revenue")
    if results:
        print(f"Page {i+1}: {len(results)} match(es)")
        print(page.get_text("text"))
```

No extra dependencies needed — pymupdf covers split, merge, search, and text extraction in one package.

---

## Notes

- `web_extract` is always first choice for URLs
- pymupdf is the safe default — instant, no models, works everywhere
- marker-pdf is for OCR, scanned docs, equations, complex layouts — install only when needed
- PaddleOCR is for **plain images** (screenshots, photos) and per-line boxes/confidence
- Both helper scripts accept `--help` for full usage
- marker-pdf downloads ~2.5GB of models to `~/.cache/huggingface/` on first use
- For Word docs: `pip install python-docx` (better than OCR — parses actual structure)
- For PowerPoint: see the `fatiao-slides` skill (uses python-pptx for reading)
- PaddleOCR section adapted from claude-office-skills `smart-ocr` (MIT); see `THIRD_PARTY_LICENSES.md`
