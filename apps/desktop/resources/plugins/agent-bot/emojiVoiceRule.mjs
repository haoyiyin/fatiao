// emojiVoiceRule.mjs — the ONE "does user-visible copy carry an emoji glyph"
// predicate, shared by the two pack selfchecks that enforce the v8 voice rule:
//
//   * onboarding.selfcheck.mjs  — sweeps every user/model-reachable string in
//     the pack (UI copy tables, channel notices, onboarding questions);
//   * ui/ui.selfcheck.mjs       — the agent COPY table + the five channel
//     copy({zh}, {en}) blocks in ui/client.js.
//
// These two used to re-derive the rule independently and DRIFTED: the ui copy
// kept the old `\p{Extended_Pictographic}`-only test, so any EP-true /
// Emoji-false glyph (e.g. U+2610 ☐, the checklist marker the channel progress
// lines ship on purpose) would red-lit ui copy that is fine. Keeping the rule
// in ONE place is the point — do NOT copy it back into a selfcheck; import it.
//
// Rule: a glyph is an emoji iff it is BOTH Extended_Pictographic AND Emoji,
// minus the explicitly shipped non-emoji markers below.
// Measured on Node v22.22.0 (this repo's engine):
//   ☐ U+2610            EP=true  Emoji=false  → NOT emoji (also allowlisted,
//                                              belt-and-braces against a future
//                                              Unicode property bump)
//   ⚠ U+26A0 / ⚙ U+2699 /
//   😀 🎉 ✨             EP=true AND Emoji=true → emoji (red)
//   ✓ U+2713 / ✗ U+2717 /
//   · U+00B7 / … U+2026  EP=false               → never matched at all
//
// Selfcheck-only helper: no runtime module in the pack imports this file.
export const ALLOWED_NON_EMOJI_MARKERS = new Set(['\u2610']) // ☐ BALLOT BOX
const EMOJI_CAPABLE = /\p{Extended_Pictographic}/gu
const HAS_EMOJI_PROP = /\p{Emoji}/u

const isEmoji = (glyph) => HAS_EMOJI_PROP.test(glyph) && !ALLOWED_NON_EMOJI_MARKERS.has(glyph)

/** Does this text (a single line or a whole region) contain a real emoji glyph? */
export const hasEmojiGlyph = (text) =>
  [...String(text).matchAll(EMOJI_CAPABLE)].some((m) => isEmoji(m[0]))

/** The first real emoji glyph in the text, or null — callers report which one. */
export const firstEmojiGlyph = (text) => {
  for (const m of String(text).matchAll(EMOJI_CAPABLE)) if (isEmoji(m[0])) return m[0]
  return null
}
