---
name: fatiao-docs
description: "Use this skill whenever a written document is the deliverable: reports, memos, letters, proposals, specs, READMEs, summaries, notes, articles, or any 'write me a document' request. The deliverable is always a **Markdown (.md)** file — never .docx. Also use when reading or extracting text/tables from an existing Word document (.docx/.dotx/.doc) or when the user wants an existing .docx itself modified in place. Do NOT use for slide decks (see open-slide), tabular data (see fatiao-sheets), or PDFs as input (see pdf)."
license: AGPL-3.0-only
author: haoyiyin
---

# Documents are Markdown

The document format of this app is **Markdown**. A `.docx` is no longer a deliverable: the app
imports Word files by converting them to Markdown (the original is KEPT — a copy is stored so exporting a PDF can re-render the file's own layout), and the editor
exports `.docx` / `.pdf` back out when the user wants them.

| The user wants | You do |
|---|---|
| A document (report/memo/spec/letter/…) | Write `<name>.md` in the session directory, then `artifact.import { path }` |
| "A Word file" / "docx" / "a PDF" | Write the `.md`, then tell them: **导出 in the editor gives .docx / .pdf in one click** — do **not** write a `.docx` yourself |
| To read/extract from an existing `.docx` | `pandoc -t gfm file.docx` (or `markitdown file.docx`) — never unzip-and-grep XML by hand |
| The existing `.docx` **itself** modified in place | `python-docx` scripts in `scripts/` (see below). Its conventions win over everything here |
| A document already in the session as `.docx` / `.doc` | Just import it: the app converts it. A legacy `.doc` is normalized to OOXML by the bundled office engine FIRST; if that engine is missing or refuses, the card reports `E_OFFICE_BINARY_MISSING` / `E_OFFICE_ENGINE` and the original is KEPT — say so, never claim it was converted. A successful conversion also KEEPS the original (and stores a copy for original-layout PDF export) |

> `pandoc`, `python-docx` and `markitdown` are preinstalled — write the script and import
> directly; only `pip install` if the import actually fails.

## Writing Markdown that survives the round trip

- **One `#` H1** (the document title), then `##`/`###` in order — no skipped levels.
- **GFM only**: `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, fenced blocks with a language,
  `>` quotes, `-`/`1.`/`- [ ]` lists, pipe tables, `---` rules, `[links](url)`.
- **Tables must be simple pipe tables.** No merged cells, no multi-line cells, no nested tables:
  Markdown cannot express them, and a table that needs them should be split into two tables.
  Pad the header separator (`| --- | :--: |`) so the source stays readable.
- **No raw HTML** unless the user's target is really the HTML editor. The Markdown editor is
  WYSIWYG: what you write is what the user edits — keep it clean.
- **Images are inlined as base64** so the document is self-contained:
  write `![alt](assets/pic.png)` while drafting, then run the inliner — the scripts live next to this
  SKILL.md, so call them by **absolute path** and your shell cwd stays in the session directory (where
  your files are and where writes are allowed):
  ```bash
  SKILL="$APPDATA/Fatiao/agent/skills/fatiao-docs"    # macOS: ~/Library/Application Support/Fatiao/agent/skills/fatiao-docs
  python "$SKILL/scripts/inline_md_images.py" doc.md
  ```
  (in place, 4 MB per image / 24 MB total; bigger ones are reported and left as links).
  ⚠️ Never `read` a Markdown file back after inlining — the base64 will flood your context.
- **Values are literals, not placeholders.** Precompute every number; no "TBD", no
  `<insert total here>`. If a number came from the user, say where it came from.
- **Structure over decoration**: short paragraphs, one idea per section, tables for anything
  comparative. The editor renders it; you do not control fonts or colours.

## Editing an existing .docx (kept capability — read and modify, never create)

Only when the user wants *that file* changed (tracked changes, comments, run merging). Keep the
file's conventions: edit the parts it marks as editable, leave its styles alone.

```bash
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-docs"    # macOS: ~/Library/Application Support/Fatiao/agent/skills/fatiao-docs
python "$SKILL/scripts/merge_runs.py" doc.docx      # collapse split runs (makes text findable)
python "$SKILL/scripts/accept_changes.py" doc.docx  # accept tracked changes in place
python "$SKILL/scripts/comment.py" doc.docx         # list / add comments
```

Creating a `.docx` from scratch (docx-js, python-docx) is **out of scope** now: write Markdown
and let the editor export. If the user insists on native Word output for a workflow outside this
app, say plainly that this app produces Markdown and Word/PDF export happens in the editor.

## Quality bar

- A document that answers the actual question beats a comprehensive survey of everything related.
- Front-load the conclusion; put evidence after it.
- Every claim that came from a source carries its source, inline, right where it is used.
- Read your own output once before importing: headings consistent, tables aligned, no leftovers.
