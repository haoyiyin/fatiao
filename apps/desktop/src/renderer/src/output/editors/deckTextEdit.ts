// Pure model-side helpers for the deck editor's in-place text editing — no React, no DOM.
// Given a block and an edited multi-line text, produce the updated block deterministically so
// the "edited text → block" application is testable in isolation (deckTextEdit.selfcheck.mjs).
import type { DeckBlock, DeckPara } from '../artifactContent'

// ponytail: ceiling is plain-text edit collapses per-run formatting (bold/italic/colour) into
// one plain run per line because the editor edits plain text only; upgrade when the editor
// supports rich-text runs.
// ponytail: ceiling is no drag/resize and no shape add/remove — text-only in-place editing is
// the end of the L2 deck scope; upgrade when the deck editor grows geometry/shape tools.

// Explicit newline → lines mapping. Each line of the edited text becomes exactly one block line
// and one paragraph. CRLF (and a lone CR) is normalized to LF; an empty string maps to no lines
// (text cleared, block kept). A trailing newline is an explicit empty final line.
export function splitEditedText(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (normalized === '') return []
  return normalized.split('\n')
}

// Collapse a list of plain lines into `lines` + one-plain-run `paras`. Every line becomes one
// paragraph with a single plain run; any prior per-run formatting is intentionally dropped.
export function syncTextLines(lines: string[]): { lines: string[]; paras: DeckPara[] } {
  return { lines, paras: lines.map((t) => ({ runs: [{ text: t }] })) }
}

// Apply edited plain lines to a block: replace the text fields (lines/paras) and preserve every
// other field — geometry (x/y/w/h), fill, line, table, chart, media refs, effects flags — by
// identity via the spread. Returns a new block; the input block is never mutated.
export function applyTextEditToBlock(b: DeckBlock, lines: string[]): DeckBlock {
  return { ...b, ...syncTextLines(lines) }
}

// Pure entry point: apply a multi-line edited text to a block (newline → lines → paragraphs).
export function applyEditedTextToBlock(b: DeckBlock, text: string): DeckBlock {
  return applyTextEditToBlock(b, splitEditedText(text))
}
