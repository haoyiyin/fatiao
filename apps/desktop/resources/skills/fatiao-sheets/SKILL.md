---
name: fatiao-sheets
description: "Use this skill whenever tabular data is the deliverable: data tables, comparisons, inventories, budgets, trackers, exports, 'put this in a spreadsheet'. The deliverable is always a **CSV (.csv)** file — never .xlsx. Also use when extracting tables from an existing .xlsx/.xls/.csv (including multi-sheet workbooks and formula results) or when the user wants an existing .xlsx copied or recalculated. Do NOT use for documents (see fatiao-docs), decks (see open-slide), or PDF table extraction (see pdf)."
license: AGPL-3.0-only
author: haoyiyin
---

# Tables are CSV

The deliverable for a table you *write* is **CSV** (RFC 4180). A `.xlsx` you author is never the
deliverable — but an imported `.xlsx` is no longer reduced to a single sheet either:

- **Import keeps every worksheet.** `artifact.import` on a `.xlsx/.xls` stores the whole workbook
  (each sheet's name, cells and dimensions) and KEEPS the original (a copy is stored so exporting a
  PDF can re-render the workbook's own layout). A legacy `.xls` is
  normalized to OOXML by the bundled office engine first; if that engine is missing the import
  degrades to a file card reporting `E_OFFICE_BINARY_MISSING` and keeps the original — say that
  instead of pretending the workbook was read. `.wps` (WPS private format) is NOT readable: ask the
  user to 另存为 `.xlsx` first. The preview and the
  editor render **one sheet at a time (the first)** — the import result says so out loud
  (`共 N 张工作表（A、B、C）：已全部保留；预览显示第一张`), so repeat that to the user rather than
  letting them discover it.
- **Editor export:** **CSV** = one sheet, **XLSX** = **every worksheet** (a real round trip). When
  the user wants all sheets back, point at 导出 Excel in the editor instead of hand-writing files.

| The user wants | You do |
|---|---|
| A table / 数据表 / 对比表 / 清单 / 台账 | Write `<name>.csv` in the session directory, then `artifact.import { path }` |
| "An Excel file" (of a table you build) | Write the CSV, then tell them: **导出 in the editor gives .xlsx** — do **not** write a `.xlsx` yourself |
| To read / extract from an existing `.xlsx` | `openpyxl` (see below) — `wb.sheetnames` lists every sheet; work per sheet and say which one you used |
| The existing `.xlsx` itself edited, formulas kept | `openpyxl` + recalc script (see below) — scripts live next to this SKILL.md, call them by absolute path so the cwd stays in the session directory |
| A multi-sheet workbook in the app, one CSV per sheet | Import keeps all sheets, but the editor's CSV export writes one. Either tell the user to 导出 Excel (all sheets), or loop `wb.sheetnames` with `openpyxl` and `artifact.import` one CSV per sheet — one card each |

> `openpyxl`, `pandas` and `markitdown` are preinstalled — write the script and import directly;
> only `pip install` if the import actually fails.

## CSV rules (getting these wrong loses data silently)

- **RFC 4180 quoting**: wrap a field in `"` when it contains `,`, `"` or a line break; double the
  inner quotes (`"He said ""hi"""`). Never use a semicolon or tab as the delimiter — use CSV.
- **One header row**, lowercase-or-title-case consistently, no merged cells, no blank spacer rows,
  no title banner above the header (the editor treats the first row as data).
- **Literal values only.** CSV has no formulas: compute in your script and write the number.
  A cell containing `=SUM(A1:A9)` is just text and will never evaluate.
- **No styling.** No colours, bolding, column widths, comments or conditional formats survive —
  if the user asks for those, say what CSV can and cannot carry, and offer an `.xlsx` export from
  the editor once the table is right.
- **Numbers**: plain decimals (`1234.56`), no thousands separators; dates as `YYYY-MM-DD` unless
  the user's spec says otherwise. Keep units in the header (`Revenue (CNY)`), not in every cell.
- **Encoding**: UTF-8, LF or CRLF consistently. Prefer UTC/plain timestamps over locale formats.
- **Missing data**: leave the cell empty rather than writing `N/A` unless the user asked for it.
- **Sensible width**: 1 header + data rows; if the table is wider than ~20 columns, consider
  splitting it or asking whether the user really needs that shape.

```python
import csv
rows = [["Region", "Revenue (CNY)", "Growth"], ["North", 1234.56, "4.2%"]]
with open("report.csv", "w", encoding="utf-8", newline="") as fh:
    csv.writer(fh).writerows(rows)   # csv.writer quotes correctly; do not join by hand
```

## Reading an existing workbook

```python
import openpyxl
wb = openpyxl.load_workbook("book.xlsx", data_only=True)   # cached values only
print(wb.sheetnames)                                       # report sheets before choosing one
ws = wb[wb.sheetnames[0]]
for row in ws.iter_rows(values_only=True):
    ...
```

- `data_only=True` returns the **last value Excel cached** — formulas written by a script that was
  never opened in Excel read back as `None`. Use `data_only=False` to read the formulas themselves.
- `pandas.read_excel(..., sheet_name=None)` reads every sheet at once when you need a survey.
- **Never plan a spreadsheet edit from a text-only preview** (`markitdown`) — it has no cell
  coordinates. Load the workbook before writing.

## Recalculating a workbook you edit (kept capability)

Only when the user wants the `.xlsx` itself changed (not converted). `openpyxl` writes formulas
with no cached values, so anything reading values afterwards sees `None`:

```bash
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-sheets"   # macOS: ~/Library/Application Support/Fatiao/agent/skills/fatiao-sheets
python "$SKILL/scripts/recalc.py" output.xlsx [timeout_seconds]   # engine (or LibreOffice) recalculates in place
```

Report `errors_found` from its JSON output honestly; never ship a workbook with formula errors.
