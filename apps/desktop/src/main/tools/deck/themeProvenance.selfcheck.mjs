#!/usr/bin/env node
/**
 * themeProvenance selfcheck — the theme must be chosen IN THIS CONVERSATION.
 *
 *   node apps/desktop/src/main/tools/deck/themeProvenance.selfcheck.mjs
 *
 * The bug (real x64-win run): the ask was refused, the agent invented a theme, and
 * `deck.scaffold` blessed it — a theme named in memory / a previous conversation was
 * silently carried over. The fix pins two things:
 *
 *   1. `deck.scaffold` accepts an explicit `theme` only when `deck.preview` rendered
 *      that slug as a cover in THIS session; otherwise it refuses with
 *      `E_THEME_NOT_CHOSEN`. An accepted slug is reported as `themeSource: 'picker'`
 *      with a neutral reason — never 'explicit'/'user', never "chosen by the user".
 *   2. no doc still promises the old labels, and SKILL.md §Style carries the
 *      R1–R4 rules (never carried over / every deck asks / needs a cover from this
 *      session / stale "locked" memory is ignored and removed), copied verbatim from
 *      docs/analysis/slides-theme-lock-plan.md's Frozen contract.
 *
 * The gate is exercised behaviourally in pickerGate.selfcheck.mjs; this file is the
 * static pin. Plain node, no deps.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/src/main/tools/deck
const desktop = join(here, '..', '..', '..', '..') // apps/desktop
const skillDir = join(desktop, 'resources', 'skills', 'fatiao-slides')

let failed = 0
function ok(label, cond, detail = '') {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}${detail ? ' — ' + detail : ''}`)
  }
}

// ── 1. deckTools.ts gates an explicit theme on picker evidence ───────────────
const deckTools = readFileSync(join(here, '..', 'deckTools.ts'), 'utf8')
// Name of the deleted rotation-memory helper, assembled so no source file carries
// the literal string the plan's F1 gate greps for.
const REMEMBER_HELPER = 'remember' + 'Theme'
ok("deckTools declares the picker source", /themeSource\s*=\s*'picker'/.test(deckTools))
ok("deckTools no longer assigns themeSource = 'explicit'", !/themeSource\s*=\s*'explicit'/.test(deckTools))
ok("deckTools no longer assigns themeSource = 'user'", !/themeSource\s*=\s*'user'/.test(deckTools))
ok('deckTools never says "chosen by the user"', !/chosen by the user/i.test(deckTools))
ok('deckTools gates an explicit theme on picker evidence', /readPickerEvidence\(/.test(deckTools) && /E_THEME_NOT_CHOSEN/.test(deckTools))
ok('deckTools reports the cover reason', /rendered as a cover by deck\.preview in this session/.test(deckTools))
ok('deckTools never calls the deleted rotation-memory helper', !new RegExp(REMEMBER_HELPER + '\\s*\\(').test(deckTools))
{
  const m = deckTools.match(/themeReason\s*=\s*`([^`]*)`/)
  ok('the cover reason is neutral (no user attribution)', !!m && !/\buser\b/i.test(m[1]), m ? m[1] : '(no reason found)')
}

// ── 2. no doc promises the old labels ────────────────────────────────────────
const docs = ['SKILL.md', 'references/themes.md', 'references/authoring-guide.md'].map((rel) => [rel, readFileSync(join(skillDir, rel), 'utf8')])
for (const [rel, text] of docs) {
  const old = text.match(/themeSource:\s*['"]user['"]/)
  ok(`${rel} no longer documents themeSource 'user'`, !old, old ? old[0] : '')
  const oldExplicit = text.match(/themeSource:\s*['"]explicit['"]/)
  ok(`${rel} no longer documents themeSource 'explicit'`, !oldExplicit, oldExplicit ? oldExplicit[0] : '')
}

// ── 3. SKILL.md carries the plan's R1–R4 verbatim ────────────────────────────
// Copied from docs/analysis/slides-theme-lock-plan.md's Frozen contract. R3
// carries literal backticks — keep them. NOTE: the plan's R1/R2/R4 were re-pinned
// (2026-10-05, sup, mid-flight) so the skill names no plugin/store and the deck
// flow is plugin-independent; copy the current strings, not the earlier ones.
const R1 =
  "**A theme is never carried over.** A theme from an earlier conversation or from an earlier deck is not a choice: run §Style and let the user pick. Never narrate 「主题已锁」/「theme locked」."
const R2 =
  "**Every deck asks the user for the theme.** Nothing carries a theme across conversations — the theme belongs to the deck being made now."
const R3 =
  "**An explicit `theme` needs a cover from this session.** Pass `theme` only after `deck.preview` rendered that slug here and the user confirmed it; otherwise the tool refuses with `E_THEME_NOT_CHOSEN` — run the picker instead of re-issuing the same call."
const R4 =
  "**This skill is self-contained.** It names no plugin and depends on none; the rules above hold whatever is installed."

const skill = docs.find(([rel]) => rel === 'SKILL.md')[1]
const flat = skill.replace(/\s+/g, ' ')
const style = flat.slice(flat.indexOf('### Style'), flat.indexOf('### Composition'))

for (const [i, rule] of [R1, R2, R3, R4].entries()) {
  ok(`SKILL.md carries R${i + 1} verbatim`, flat.includes(rule.replace(/\s+/g, ' ')))
}
ok('SKILL.md still has a §Style section', flat.includes('### Style'))
ok('§Style names the E_THEME_NOT_CHOSEN gate', style.includes('E_THEME_NOT_CHOSEN'))

console.log(`themeProvenance selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
