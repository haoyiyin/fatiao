/**
 * sendableText.ts — pure emptiness helpers for the composer send guards.
 *
 * PURE MODULE: no React, no DOM, no electron, no renderer imports of any kind.
 * Safe to import from plain-node selfchecks.
 *
 * Why this exists: `String.prototype.trim()` strips Unicode WhiteSpace and
 * LineTerminator characters, but NOT these five invisible code points:
 *   U+200B ZERO WIDTH SPACE
 *   U+200C ZERO WIDTH NON-JOINER
 *   U+200D ZERO WIDTH JOINER
 *   U+2060 WORD JOINER
 *   U+FEFF ZERO WIDTH NO-BREAK SPACE (BOM)
 * A composer holding only those characters passed every `v.trim().length > 0`
 * guard, enabled Send, and started a content-free turn (phantom user message +
 * model call). They leak in via paste from the web.
 *
 * Deliberate closed set: exactly the five above, written below as backslash-u
 * escapes (never as literal invisible characters in source). Nothing else is
 * touched — e.g. a ZWJ-joined emoji still counts as content, because stripping
 * only the joiners leaves the person glyphs behind.
 */

// Escapes, in order: U+200B ZERO WIDTH SPACE, U+200C ZERO WIDTH NON-JOINER,
// U+200D ZERO WIDTH JOINER, U+2060 WORD JOINER, U+FEFF ZERO WIDTH NO-BREAK
// SPACE (BOM). String.trim() does not cover them, hence the closed set here.
const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF]/g

/** Remove exactly U+200B, U+200C, U+200D, U+2060, U+FEFF. Idempotent. */
export function stripInvisibles(text: string): string {
  return text.replace(INVISIBLE_RE, '')
}

/** True when the text carries visible content after invisibles + trim. */
export function isSendableText(text: string): boolean {
  return stripInvisibles(text).trim().length > 0
}
