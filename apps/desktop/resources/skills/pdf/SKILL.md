---
name: pdf
description: "Work with PDF files: inspect metadata and page geometry, pull out text and tables, render pages as images, merge / split / rotate / crop, inspect and fill AcroForm fields, and generate a new PDF from Markdown, HTML, or Python. Use whenever a .pdf is an input or the user asks for a PDF deliverable."
author: haoyiyin
license: AGPL-3.0-only
---

# Working with PDFs

A PDF is a container: a page tree, one content stream per page, optional form
fields, and often a text layer that is either missing (scans) or unusable
(drawn glyph by glyph). Before choosing a tool, establish what the file actually
contains. Guessing is the usual cause of an empty extraction.

## Start with the facts

Read the container before touching its contents:

- page count and page size, orientation, rotation;
- whether the file is encrypted and which handler it uses;
- document metadata (title, author, producer) — useful, but treat it as
  unverified, since it is whatever the producing app wrote;
- whether pages carry text at all.

The bundled helper does the first three and reports the flags that decide the
next step:

```bash
python3 scripts/pdf_ops.py info input.pdf
python3 scripts/pdf_ops.py info input.pdf --json      # machine-readable
```

`has_text` in the JSON is a cheap sampling hint, not a guarantee: a page can
contain a text layer of stray spaces. Always sanity-check an extraction on one
page before running it over the whole document.

## Extracting text

Three routes, cheapest first:

1. **`pdftotext` (poppler)** — fastest, good layout fidelity with `-layout`,
   keeps page breaks with `-f`/`-l`. Best default for born-digital documents.
   ```bash
   pdftotext -layout input.pdf -            # text to stdout
   pdftotext -layout -f 3 -l 3 input.pdf -  # a single page
   ```
2. **`pypdf`** — pure Python, page objects and `extract_text()`; use it when you
   are already scripting around the file (see `scripts/pdf_ops.py extract-text`).
3. **`pdfplumber`** — the choice for tables and coordinates; it exposes word
   boxes and ruling lines, at a higher CPU cost.

If a page returns almost nothing through every route, it is probably a scan.
Do not invent content: report that the page has no text layer and offer OCR
(`ocrmypdf`) or an image render instead.

```bash
python3 scripts/pdf_ops.py extract-text input.pdf              # prints
python3 scripts/pdf_ops.py extract-text input.pdf -o out.txt   # writes
python3 scripts/pdf_ops.py extract-text input.pdf --pages 1-3 -o head.txt
```

### Tables

Tables are geometry, not text. Prefer `pdfplumber`'s table extraction and
verify the result against the rendered page:

```python
import pdfplumber

with pdfplumber.open("input.pdf") as pdf:
    for page in pdf.pages:
        for table in page.extract_tables():
            for row in table:
                print(row)
```

Ruling-line tables extract well; whitespace-aligned tables often do not. When
extraction is wrong, fall back to rendering the page and reading it visually.

## Rendering pages to PNG

Needed for scans, charts, and visual verification of a table extraction.

- **`pdftoppm` (poppler)** — batch friendly:
  ```bash
  pdftoppm -png -r 150 -f 1 -l 1 input.pdf page
  ```
- **`pypdfium2`** — Python, no external binary:
  ```python
  import pypdfium2 as pdfium
  pdf = pdfium.PdfDocument("input.pdf")
  pdf[0].render(scale=2).to_pil().save("page-1.png")
  ```

Rasterize at 150 dpi for reading, 300 dpi before OCR.

## Merging, splitting, rotating, cropping

`scripts/pdf_ops.py` covers the structural edits; it writes a new file and
never mutates the input in place:

```bash
python3 scripts/pdf_ops.py merge a.pdf b.pdf -o combined.pdf
python3 scripts/pdf_ops.py split input.pdf -o outdir/          # one file per page
python3 scripts/pdf_ops.py extract-pages input.pdf --pages 1-3,7 -o picked.pdf
python3 scripts/pdf_ops.py rotate input.pdf --angle 90 -o turned.pdf
python3 scripts/pdf_ops.py rotate input.pdf --angle 180 --pages 2 -o one.pdf
```

Crop is geometry, so it is expressed as a box and applied through pypdf's
`CropBox`/`MediaBox`; ordinary content outside the box is hidden, not deleted:

```python
from pypdf import PdfReader, PdfWriter

writer = PdfWriter()
for page in PdfReader("input.pdf").pages:
    page.cropbox.lower_left = (0, 0)
    page.cropbox.upper_right = (400, 600)
    writer.add_page(page)
writer.write("cropped.pdf")
```

`merge` preserves the order given on the command line; page numbering after
`split` is zero-based to match the source index.

## AcroForm fields

Interactive forms carry named fields. Inspect them before filling anything —
the field names are the contract, not the visible captions:

```bash
python3 scripts/pdf_forms.py list-fields form.pdf
python3 scripts/pdf_forms.py fill form.pdf --data values.json -o filled.pdf
```

`values.json` is a flat object of `{"fieldName": value}`. Checkbox and radio
groups take the on-state name (listed by `list-fields`), not `true`/`false`.
Text fields take strings. After filling, verify by extracting text or rendering
the page: some viewers print the overlay but not the stored field.

## Creating a PDF

| Input | Tool | Notes |
|---|---|---|
| Markdown / HTML | `weasyprint` | full CSS layout, best typography |
| Markdown (simple) | `pandoc --pdf-engine=weasyprint` | fastest when pandoc is present |
| Programmatic tables / reports | `reportlab` | explicit control, no browser engine |
| Any document already in Fatiao | the editor's **导出** | docx / xlsx / pptx / pdf in one step |

```python
from weasyprint import HTML

HTML(filename="report.html").write_pdf("report.pdf")
```

```python
from reportlab.pdfgen import canvas

c = canvas.Canvas("report.pdf")
c.drawString(72, 720, "Generated report")
c.showPage()
c.save()
```

For anything the user will edit afterwards, produce Markdown and let the editor
export; generate a PDF directly only when a PDF is the requested artifact.

## Checklist

- Inspect first (`info`): pages, encryption, text layer.
- One page before the whole document.
- Never overwrite the input; write a new path.
- A scan with no text layer is a finding, not an empty string to report.
- Verify a filled form or an extracted table by re-reading the output.
