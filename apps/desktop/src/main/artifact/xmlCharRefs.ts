// ponytail: pure XML numeric-character-reference + minimal entity decoder for OOXML text parts.
// String.fromCharCode truncates to the BMP (it masks with 0xFFFF), silently corrupting astral
// codepoints — e.g. &#128421; (U+1F5A5 🖥) became U+F5A5 (private-use area) after a parse/export
// round-trip. This helper uses String.fromCodePoint so non-BMP codepoints round-trip, and replaces
// illegal codepoints (0x0, lone surrogates D800-DFFF, >0x10FFFF) with U+FFFD instead of emitting
// a broken character. Decode order matters: numeric references first, then the four literal
// entities, then &amp; LAST — so a literal &amp;#128421; (escaped text) is not double-decoded.
// Pure function: no DOM, no IO.
export function decodeXmlCharRefs(s: string): string {
  return s
    .replace(/&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (_all: string, h?: string, d?: string) => {
      const raw = h !== undefined ? h : (d as string)
      const cp = parseInt(raw, h !== undefined ? 16 : 10)
      return decodeCodePoint(cp)
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function decodeCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD'
  }
  return String.fromCodePoint(cp)
}
