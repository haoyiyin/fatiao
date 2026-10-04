#!/usr/bin/env node
/**
 * themeProvenance selfcheck — honest theme provenance + the unattended fallback rule.
 *
 *   node apps/desktop/src/main/tools/deck/themeProvenance.selfcheck.mjs
 *
 * The bug (real x64-win run): the ask was refused, the agent invented a theme, and
 * `deck.scaffold` blessed it as `themeSource:'user'` / "chosen by the user via
 * deck.preview" although no human ever saw a cover. Two fixes are pinned here:
 *
 *   1. a caller-supplied `theme` is reported as `themeSource:'explicit'` with a
 *      neutral reason — never 'user', never "chosen by the user";
 *   2. no doc still promises the old 'user' label, and SKILL.md §Style carries the
 *      genuinely-unattended fallback (omit `theme`, let the engine auto-pick, say
 *      the one line) plus the neutral category-order rule.
 *
 * The rotation-memory half of the fix (rememberTheme) is exercised behaviourally in
 * plan.selfcheck.mjs; this file is the static pin. Plain node, no deps.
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

// ── 1. deckTools.ts never claims user provenance ─────────────────────────────
const deckTools = readFileSync(join(here, '..', 'deckTools.ts'), 'utf8')
ok("deckTools declares the explicit source (not 'user')", /themeSource\s*=\s*'explicit'/.test(deckTools))
ok("deckTools no longer assigns themeSource = 'user'", !/themeSource\s*=\s*'user'/.test(deckTools))
ok('deckTools never says "chosen by the user"', !/chosen by the user/i.test(deckTools))
{
  const m = deckTools.match(/themeReason\s*=\s*`([^`]*)`/)
  ok('the explicit reason is neutral (no user attribution)', !!m && !/\buser\b/i.test(m[1]), m ? m[1] : '(no reason found)')
}
ok('an explicit theme is recorded into the rotation memory', /rememberTheme\(cwd/.test(deckTools))

// ── 2. no doc promises the old 'user' label ──────────────────────────────────
const docs = ['SKILL.md', 'references/themes.md', 'references/authoring-guide.md'].map((rel) => [rel, readFileSync(join(skillDir, rel), 'utf8')])
for (const [rel, text] of docs) {
  const old = text.match(/themeSource:\s*['"]user['"]/)
  ok(`${rel} no longer documents themeSource 'user'`, !old, old ? old[0] : '')
}

// ── 3. SKILL.md §Style carries the unattended fallback + neutral order ───────
const skill = docs.find(([rel]) => rel === 'SKILL.md')[1]
const flat = skill.replace(/\s+/g, ' ')
const style = flat.slice(flat.indexOf('### Style'), flat.indexOf('### Composition'))
ok('§Style names the unattended case', /unattended run/.test(style))
ok('§Style says: omit theme and let the engine auto-pick', /deck\.scaffold \{ path, brief, audience \}/.test(style) && /auto-pick/.test(style))
ok('§Style forbids inventing / user-attributing a theme', /do \*\*not\*\* invent a theme/.test(style) && /never call one "chosen by the user"/.test(style))
ok('§Style states the one-line fallback', /这套自动挑了 <theme>，要换风格说一声/.test(style))
ok('§Style pins themeSource explicit', /themeSource: 'explicit'/.test(style))
ok('§Style keeps the catalogue order and forbids ranking a favourite', /in the order the catalogue returned them/.test(style) && /promote a favourite first/.test(style))

console.log(`themeProvenance selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
