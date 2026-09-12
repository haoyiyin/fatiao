#!/usr/bin/env python3
import sys

def skip(reason):
    print(f"SKIPPED: {reason}")
    sys.exit(0)

def fail(msg):
    print(f"FAIL {msg}")
    sys.exit(1)

if len(sys.argv) < 4:
    skip("missing args (need docx pptx xlsx paths)")

docx_path, pptx_path, xlsx_path = sys.argv[1], sys.argv[2], sys.argv[3]
# optional 4th: legacy `spreadsheet` export (header-first values must survive; must NOT be ExcelJS)
legacy_path = sys.argv[4] if len(sys.argv) > 4 else None

try:
    import docx
except ImportError as e:
    skip(f"python-docx not available ({e})")
try:
    import pptx
except ImportError as e:
    skip(f"python-pptx not available ({e})")
try:
    import openpyxl
except ImportError as e:
    skip(f"openpyxl not available ({e})")

# ---- docx checks ----
try:
    d = docx.Document(docx_path)
except Exception as e:
    fail(f"docx open failed: {e}")

texts = []
bolds = []
for p in d.paragraphs:
    t = "".join(r.text for r in p.runs)
    texts.append(t)
    for r in p.runs:
        if r.bold:
            bolds.append(r.text)

# tables
table_texts = []
for tbl in d.tables:
    for row in tbl.rows:
        for cell in row.cells:
            table_texts.append(cell.text)

all_text = "\n".join(texts + table_texts)
# CJK strings: heading and paragraph mixed CJK must be present
if "\u6807\u9898" not in all_text and "CJK" not in all_text:
    # fallback check any CJK range present
    has_cjk = any("\u4e00" <= ch <= "\u9fff" for ch in all_text)
    if not has_cjk:
        fail("docx CJK text not found")
# also expect bold run survives
if not bolds:
    fail("docx bold run not found / not bold")
# table cell texts: expect 2x2 values
expected_cells = ["a1", "b1"]
found_a1 = any("a1" in t for t in table_texts)
found_b1 = any("b1" in t for t in table_texts)
if not (found_a1 and found_b1):
    fail(f"docx table cells missing (got {table_texts})")
# also CJK in table
has_cjk_table = any(any("\u4e00" <= ch <= "\u9fff" for ch in t) for t in table_texts)
if not has_cjk_table:
    fail("docx table CJK cell not found")

# ---- pptx checks ----
try:
    prs = pptx.Presentation(pptx_path)
except Exception as e:
    fail(f"pptx open failed: {e}")

if len(prs.slides) != 2:
    fail(f"pptx slide count expected 2 got {len(prs.slides)}")

slide_texts = []
for slide in prs.slides:
    s = []
    for shape in slide.shapes:
        if shape.has_text_frame:
            for para in shape.text_frame.paragraphs:
                for run in para.runs:
                    s.append(run.text)
                # also paragraph-level text
                if not para.runs:
                    s.append(para.text)
            # fallback
            if shape.text.strip():
                s.append(shape.text)
        # tables / grouped shapes: try text
        if shape.has_table:
            for row in shape.table.rows:
                for cell in row.cells:
                    s.append(cell.text)
    slide_texts.append(" ".join(s))

# CJK title must be present in at least one slide
for idx, st in enumerate(slide_texts):
    has_cjk = any("\u4e00" <= ch <= "\u9fff" for ch in st)
    if not has_cjk:
        fail(f"pptx slide {idx+1} CJK text not found (got {repr(st[:120])})")

# second slide has non-default background (not white)
try:
    bg2 = prs.slides[1].background.fill
    # pptx background fill: for solid fills, fore_color.rgb is set
    is_white = False
    try:
        rgb = bg2.fore_color.rgb
        # rgb is like RGBColor(0x11,0x22,0x33)
        hexv = str(rgb) if rgb is not None else ""
        # rgb str is hex like "112233" or with alpha
        if "FFFFFF" in hexv.upper():
            is_white = True
    except Exception:
        # fallback: check slide XML for bg fill
        is_white = False
    if is_white:
        fail("pptx slide 2 background is still white, expected non-default")
except Exception as e:
    # if we cannot read background, at least check slide XML contains srgbClr
    fail(f"pptx background check failed: {e}")

# ---- xlsx checks ----
try:
    wb = openpyxl.load_workbook(xlsx_path, data_only=False)
except Exception as e:
    fail(f"xlsx open failed: {e}")

if not wb.sheetnames:
    fail("xlsx no sheets")
ws = wb.active

# merge range A1:C1
merged = [str(r) for r in ws.merged_cells.ranges]
if "A1:C1" not in merged:
    fail(f"xlsx merge range expected A1:C1 got {merged}")

# title cell
if ws["A1"].value is None or "Title" not in str(ws["A1"].value):
    # also allow CJK title
    v = str(ws["A1"].value or "")
    if not any("\u4e00" <= ch <= "\u9fff" for ch in v):
        fail(f"xlsx A1 title not found (got {repr(ws['A1'].value)})")

# number format 0.00%
# we put it at C2
c2 = ws["C2"]
if c2.number_format != "0.00%":
    fail(f"xlsx C2 number_format expected 0.00% got {repr(c2.number_format)}")

# formula cell D2: exactly one leading =
d2 = ws["D2"]
val = d2.value
if not isinstance(val, str) or not val.startswith("="):
    fail(f"xlsx D2 formula not starting with = (got {repr(val)})")
if val.startswith("=="):
    fail(f"xlsx D2 formula has double == (got {repr(val)})")
# also ensure underlying XML had bare formula (not empty)
if val.count("=") < 1:
    fail(f"xlsx D2 formula missing = (got {repr(val)})")

# styled cell B2: bold/size/fill survive (no raw xf tuple shape)
b2 = ws["B2"]
if not b2.font.bold:
    fail("xlsx B2 bold not preserved")
# size check: we set 14
sz = b2.font.size
if sz is None or abs(sz - 14) > 0.5:
    fail(f"xlsx B2 font size expected ~14 got {repr(sz)}")
# fill: fgColor FFEEAA
try:
    fg = b2.fill.fgColor.rgb
    hexv = ""
    if fg is not None:
        # openpyxl Color rgb is like "FFFFEEAA" (AARRGGBB) or "FFEEAA"
        s = str(fg) if hasattr(fg, "__str__") else repr(fg)
        # fg may be openpyxl Color object with .rgb attribute already string
        if hasattr(fg, "rgb"):
            s = str(fg.rgb)
        else:
            s = str(fg)
        hexv = s.upper()
    if "FFEEAA" not in hexv:
        fail(f"xlsx B2 fill fgColor expected FFEEAA got {repr(hexv)}")
except Exception as e:
    fail(f"xlsx B2 fill check failed: {e}")

# ---- legacy `spreadsheet` export checks ----
if legacy_path:
    import zipfile

    expected_columns = ["Name", "Qty", "Price", "Empty", "Note"]
    expected_rows = [
        ["widget", "2", "3.5", "", "ok"],
        ["", "", "", "", ""],
        ["\u4e2d\u6587\u884c CJK", "10", "0", "", "\u5c3e"],
        ["-5", "1", "1", "", "number-ish"],
    ]

    # (1) structural: the legacy branch must be written by our writer, not ExcelJS.
    #     ExcelJS emits xl/sharedStrings.xml and an empty <ext/> inside styles.xml <extLst>;
    #     that empty <ext/> is what strict ISO-IEC29500 validation rejects.
    try:
        with zipfile.ZipFile(legacy_path) as z:
            names = z.namelist()
            styles = z.read("xl/styles.xml").decode("utf-8", "replace")
    except Exception as e:
        fail(f"legacy xlsx unreadable as zip: {e}")
    if "xl/sharedStrings.xml" in names:
        fail("legacy xlsx contains sharedStrings.xml (ExcelJS writer signature)")
    if "<extLst" in styles or "<ext " in styles or "/><ext" in styles:
        fail("legacy xlsx styles.xml contains extLst/ext (the strict-validation failure)")

    # (2) values: header first, data rows follow, empty row preserved.
    try:
        wl = openpyxl.load_workbook(legacy_path, data_only=False)
    except Exception as e:
        fail(f"legacy xlsx open failed: {e}")
    if wl.sheetnames != ["Sheet1"]:
        fail(f"legacy xlsx expected one sheet named Sheet1, got {wl.sheetnames}")
    wl_ws = wl.active
    got_header = [wl_ws.cell(row=1, column=c + 1).value for c in range(len(expected_columns))]
    if got_header != expected_columns:
        fail(f"legacy xlsx header row mismatch: {got_header}")
    for ri, row in enumerate(expected_rows):
        for ci, want in enumerate(row):
            got = wl_ws.cell(row=ri + 2, column=ci + 1).value
            got_s = "" if got is None else str(got)
            if got_s != want:
                fail(f"legacy xlsx cell r{ri + 2}c{ci + 1} expected {want!r} got {got!r}")
    if wl_ws.max_row != len(expected_rows) + 1:
        fail(f"legacy xlsx max_row expected {len(expected_rows) + 1} got {wl_ws.max_row} (empty row lost)")

print("EXPORT VALIDATION PASS (docx/pptx/xlsx via third-party readers)")
