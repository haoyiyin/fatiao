#!/usr/bin/env node
// Static pin for the theme-choice rules (plan v2, 2026-10-05).
//
// The host gate refuses `deck.scaffold { theme }` without a cover recorded by `deck.preview`
// in the same session (and, unattended aside, refuses the no-`theme` engine pick too), but the
// gate is only a backstop: the model must be told the rule. This selfcheck pins the five literal
// rule strings (R1-R5) into SKILL.md §Style — verbatim, so a later copy edit cannot silently
// reword them — pins the escape-hatch wording R5 requires, and asserts the docs no longer teach
// the cross-session theme memory the plan deletes, and no single theme slug is "the" worked example.
//
// Every assertion has an in-run negative control (mutate the text, require the check to go
// red) so a regex that stops matching the real file cannot pass quietly.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ── the frozen contract strings (plan v2 §Frozen contract) — do not reword ──
const RULES = {
  R1: '**A theme is never carried over.** A theme from an earlier conversation or from an earlier deck is not a choice: run §Style and let the user pick. Never narrate 「主题已锁」/「theme locked」.',
  R2: '**Every deck asks the user for the theme.** Nothing carries a theme across conversations — the theme belongs to the deck being made now.',
  R3: '**An explicit `theme` needs a cover from this session.** Pass `theme` only after `deck.preview` rendered that slug here and the user confirmed it; otherwise the tool refuses with `E_THEME_NOT_CHOSEN` — run the picker instead of re-issuing the same call.',
  R4: '**This skill is self-contained.** It names no plugin and depends on none; the rules above hold whatever is installed.',
  R5: '**A live conversation never falls back to the engine pick.** In an attended run `deck.scaffold` without a `theme` is refused with `E_THEME_NOT_CHOSEN`: run §Style. If the user hands the choice back (「你决定 / 随便 / you pick」), choose **one** theme **uniformly at random out of all 128**, render its cover with `deck.preview`, call `artifact.import` for the HTML, build with that slug, and say which theme you picked and that they can swap it — the random pick is yours, not the user\'s. Only a background/scheduled run with nobody present may omit `theme` and let the engine pick.',
}

// R5 consistency (plan F5 addendum): when the user hands the choice back, the escape hatch must
// still render + send covers and name the picked slug in the conversation — never fall silent
// into the engine pick. Pinned as normalized substrings so a re-wrap does not break the check.
const ESCAPE_HATCH_PINS = [
  'Never call `deck.scaffold` without a `theme` while a human is present',
  'only the unattended path below may omit it',
  'This is the **only** path that may omit `theme`',
]

// R6 (user decision, 2026-10-05, supersedes the earlier three-cover wording): when the user hands the
// choice back (「你决定 / 随便 / you pick」) the agent picks ONE theme uniformly at random out of all 128
// (no shortlist, no favourite), renders that theme's cover, sends the PNG, builds with that slug, and
// says which it picked and that they can swap it. Pinned as normalized substrings so a re-wrap does
// not break the check.
const R6_PINS = [
  'choose **one** theme **uniformly at random out of all 128**',
  "render that one theme's cover with `deck.preview`",
  'call `artifact.import` for the HTML',
  'Say in the conversation which theme you picked',
  "do **not** present the random pick as the user's choice",
  'Never reuse the same skin by default',
]

// No plugin coupling (plan addendum, 2026-10-05): the skill must not name a plugin tool, the
// memory pack or its store. R4 itself says "names no plugin" — the hyphen-free word is fine and
// the ban is on `plugin_*`/`memory`/`记忆`, not on the abstract noun.
const PLUGIN_FORBIDDEN = ['plugin_', 'memory', '记忆', 'MEMORY.md']

// Theme memory / rotation wording the plan deletes (F1/F4). `cross-session` alone is allowed:
// R2 itself says "There is no cross-session theme memory"; only the old *rotation* teaching is banned.
const FORBIDDEN = [
  'cross-session rotation',
  'cross-session memory rotation',
  'memory-rotation',
  "themeSource: 'explicit'",
  'themeSource: "explicit"',
  // R5 (F5 addendum): the silent-engine-pick teachings the rewrite removes, so a later edit
  // cannot quietly re-add one inside SKILL.md and still pass the presence-based R5 pin.
  'skip the picker and let the engine',
  'omitting `theme` is the escape hatch',
  'engine then picks content-first',
]

let failed = 0
const ok = (cond, label, detail = '') => {
  if (cond) console.log(`PASS ${label}`)
  else { failed++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}

function styleSection(text) {
  const start = text.indexOf('### Style')
  const end = text.indexOf('### Composition', start)
  return start < 0 || end < 0 ? null : text.slice(start, end)
}

function skillProblems(text) {
  const problems = []
  const style = styleSection(text)
  if (style == null) {
    problems.push('SKILL.md has no §Style … ### Composition section')
    return problems
  }
  for (const [id, rule] of Object.entries(RULES)) {
    if (!style.includes(rule)) problems.push(`§Style is missing ${id} verbatim`)
  }
  if (!style.includes('five hard rules')) problems.push('§Style header does not say "five hard rules"')
  for (const phrase of FORBIDDEN) {
    if (text.includes(phrase)) problems.push(`SKILL.md still teaches '${phrase}'`)
  }
  return problems
}

function escapeHatchProblems(text) {
  const style = styleSection(text)
  if (style == null) return ['SKILL.md has no §Style … ### Composition section']
  const norm = (s) => s.replace(/\s+/g, ' ')
  const hay = norm(style)
  return ESCAPE_HATCH_PINS
    .filter((p) => !hay.includes(norm(p)))
    .map((p) => `§Style escape hatch is missing '${p}'`)
}

function escapeHatchR6Problems(text) {
  const style = styleSection(text)
  if (style == null) return ['R6: SKILL.md has no §Style … ### Composition section']
  const norm = (s) => s.replace(/\s+/g, ' ')
  const hay = norm(style)
  return R6_PINS
    .filter((p) => !hay.includes(norm(p)))
    .map((p) => `R6: §Style escape hatch is missing '${p}'`)
}

// ── docs: no single slug is the worked example in more than one doc ──
const REF_DIR = join(HERE, 'references')
const DOC_FILES = [
  'SKILL.md',
  ...readdirSync(REF_DIR).filter((f) => f.endsWith('.md')).sort().map((f) => join('references', f)),
  join('templates', 'deck.html'),
]

function exampleSlugs(text) {
  const pins = []
  for (const m of text.matchAll(/deck\.scaffold\([^)]*?\btheme:\s*["']([a-z0-9][a-z0-9-]*)["']/gs)) pins.push(m[1])
  for (const m of text.matchAll(/"theme":\s*"([a-z0-9][a-z0-9-]*)"/g)) pins.push(m[1])
  for (const m of text.matchAll(/\/\*\s*theme:\s*([a-z0-9][a-z0-9-]*)/g)) pins.push(m[1])
  const candidates = []
  for (const m of text.matchAll(/deck\.preview\(\{\s*themes:\s*\[([^\]]*)\]/g)) {
    for (const s of m[1].matchAll(/["']([a-z0-9][a-z0-9-]*)["']/g)) candidates.push(s[1])
  }
  return { pins, candidates }
}

// The File-map form in `references/layouts.md`: `family-slug`→`theme-slug` (tolerate `->`).
// These are demo renders, not the doc's worked example, so they must NOT enter the cross-doc
// `owners` set — but `tokyo-night` must not appear here either (it is "the" skin the plan removes).
function fileMapThemes(text) {
  const themes = []
  for (const m of text.matchAll(/`([a-z0-9][a-z0-9-]*)`\s*(?:→|->)\s*`([a-z0-9][a-z0-9-]*)`/g)) themes.push(m[2])
  return themes
}

function docProblems(docs) {
  const problems = []
  const owners = new Map()
  const themeDir = join(HERE, 'assets', 'themes')
  for (const { rel, text } of docs) {
    const { pins, candidates } = exampleSlugs(text)
    const seen = new Set()
    for (const s of pins) {
      if (seen.has(s)) problems.push(`${rel} repeats '${s}' as its worked example`)
      seen.add(s)
    }
    for (const s of [...pins, ...candidates]) {
      if (!owners.has(s)) owners.set(s, new Set())
      owners.get(s).add(rel)
      if (!existsSync(join(themeDir, `${s}.css`))) problems.push(`${rel} names unknown theme '${s}'`)
    }
    if (pins.includes('tokyo-night')) problems.push(`${rel} still pins 'tokyo-night'`)
    for (const s of fileMapThemes(text)) {
      if (s === 'tokyo-night') problems.push(`${rel} uses 'tokyo-night' as a worked example (file map)`)
      else if (!existsSync(join(themeDir, `${s}.css`))) problems.push(`${rel} file map names unknown theme '${s}'`)
    }
  }
  for (const [slug, files] of owners) {
    if (files.size > 1) problems.push(`theme '${slug}' is a worked example in more than one doc: ${[...files].join(', ')}`)
  }
  return problems
}

function pluginCouplingProblems(docs) {
  const problems = []
  for (const { rel, text } of docs) {
    if (rel !== 'SKILL.md' && !rel.startsWith('references/')) continue
    const lower = text.toLowerCase()
    for (const phrase of PLUGIN_FORBIDDEN) {
      if (lower.includes(phrase.toLowerCase())) problems.push(`${rel} names plugin/memory coupling '${phrase}'`)
    }
  }
  return problems
}

// F6 (user decision, 2026-10-05): the host does no matching. When the user describes what they want
// in their own words, the model reads the catalogue's one-line notes and judges the best fit itself;
// there is no lookup list and no scoring to consult. Pinned as normalized substrings.
// F6 (user decision 2026-10-05, supersedes the earlier "model pre-picks the best fit" wording):
// the category step lists EVERY theme and the cover step previews every one of them as an HTML
// card; the user picks. The model may still say which cover it would suggest, but the choice is
// the user's. Pinned as normalized substrings.
const FIT_PINS = [
  'show every theme as an HTML card',
  'no hard-coded word list and no scoring to consult',
  "the choice is the user's",
]

// F6 random: when the user hands the choice back, the model draws a genuinely random theme itself —
// not a favourite, not the first slug, never carried over or remembered.
const RANDOM_PINS = [
  'Make it genuinely random',
  'not a favourite, not the first slug in the list',
  'never carried over from an earlier deck or from anything you remember about the user',
]

// The removed host machinery: the docs must not teach keyword matching, category scoring, the
// `audience` param, affinity tables or a "content-first" pick.
const MACHINERY_FORBIDDEN = ['audience', '关键词', 'keyword', 'affinity', 'content-first']

function pinnedProblems(text, pins, label) {
  const style = styleSection(text)
  if (style == null) return [`${label}: SKILL.md has no §Style … ### Composition section`]
  const norm = (s) => s.replace(/\s+/g, ' ')
  const hay = norm(style)
  return pins.filter((p) => !hay.includes(norm(p))).map((p) => `${label}: §Style is missing '${p}'`)
}

function machineryProblems(docs) {
  const problems = []
  for (const { rel, text } of docs) {
    // SKILL.md is checked only inside §Style: the removed machinery belongs to the
    // theme picker, and the block catalog legitimately advertises a free-text
    // 'keyword' filter in its tools-table row (D4). References are checked whole.
    const scope = rel === 'SKILL.md' ? styleSection(text) ?? '' : text
    const lower = scope.toLowerCase()
    for (const phrase of MACHINERY_FORBIDDEN) {
      if (lower.includes(phrase.toLowerCase())) {
        problems.push(`${rel} still teaches removed machinery '${phrase}'`)
      }
    }
  }
  return problems
}

const skillText = readFileSync(join(HERE, 'SKILL.md'), 'utf8')
const docs = DOC_FILES.map((rel) => ({ rel, text: readFileSync(join(HERE, rel), 'utf8') }))

const skillProblemsReal = skillProblems(skillText)
ok(skillProblemsReal.length === 0, "SKILL.md §Style pins R1-R5 verbatim and drops the theme-memory wording", skillProblemsReal.join('; '))

// negative controls: delete each rule from a copy -> red; restore -> green (the real file is untouched)
for (const [id, rule] of Object.entries(RULES)) {
  const mutated = skillProblems(skillText.replace(rule, ''))
  ok(mutated.some((p) => p.includes(id)), `negative control: deleting ${id} turns the rule check red`)
}
for (const phrase of ["themeSource: 'explicit'", 'cross-session rotation']) {
  const mutated = skillProblems(skillText.replace('**The theme is chosen', `${phrase}\n**The theme is chosen`))
  ok(mutated.some((p) => p.includes(phrase)), `negative control: reintroducing '${phrase}' turns red`)
}

const escapeProblemsReal = escapeHatchProblems(skillText)
ok(escapeProblemsReal.length === 0, 'R5-consistent escape hatch: covers rendered and sent, pick stays visible', escapeProblemsReal.join('; '))
{
  const mutated = escapeHatchProblems(skillText.replace('without a `theme` while a human is present', 'so skip the picker and let the engine choose'))
  ok(mutated.length > 0, 'negative control: rewording the escape hatch back to a silent engine pick turns red')
}
{
  const mutated = skillProblems(skillText.replace('without a `theme` while a human is present', 'skip the picker and let the engine choose'))
  ok(mutated.some((p) => p.includes('skip the picker and let the engine')), 'negative control: a silent-engine-pick clause inside §Style turns red')
}

const r6ProblemsReal = escapeHatchR6Problems(skillText)
ok(r6ProblemsReal.length === 0, 'R6: 「你决定」 picks one theme uniformly at random out of all 128, shows its cover, offers a swap', r6ProblemsReal.join('; '))
// R6 negative controls: drop the single-random-pick clause or the cover render -> red by name.
{
  const mutated = escapeHatchR6Problems(skillText.replaceAll('choose **one** theme **uniformly at random out of all 128**', 'render three covers and pick one of them'))
  ok(mutated.some((p) => p.includes('R6')), 'negative control: removing R6 (single random pick from all 128) turns the R6 check red by name')
}
{
  const mutated = escapeHatchR6Problems(skillText.replace("render that one theme's cover with `deck.preview`", 'then build it'))
  ok(mutated.some((p) => p.includes('R6')), 'negative control: dropping the R6 cover render turns the R6 check red by name')
}
// R6 coherence: the escape-hatch rule repeated in references must not revert to the old
// multi-cover phrasing (three covers / 2–4 covers picked at random).
const R6_STALE_REFS = ['2–4 covers', 'render **three** covers', 'pick one of those three']
const hasStaleR6 = (text) => R6_STALE_REFS.some((s) => text.includes(s))
const refR6Problems = docs
  .filter((d) => d.rel.startsWith('references/') && hasStaleR6(d.text))
  .map((d) => `R6: ${d.rel} still teaches the old multi-cover escape hatch`)
ok(refR6Problems.length === 0, 'R6: references match the single-random-cover escape hatch (no stale multi-cover wording)', refR6Problems.join('; '))
{
  const fake = docs.map((d) => ({ ...d }))
  fake.find((d) => d.rel === 'references/themes.md').text += '\nrender 2–4 covers\n'
  const mutated = fake
    .filter((d) => d.rel.startsWith('references/') && hasStaleR6(d.text))
    .map((d) => `R6: ${d.rel}`)
  ok(mutated.some((p) => p.includes('R6')), 'negative control: a reference reverting to multi-cover wording turns the R6 reference check red by name')
}

// F6: the model judges the fit itself from the catalogue notes.
const fitProblemsReal = pinnedProblems(skillText, FIT_PINS, 'FIT')
ok(fitProblemsReal.length === 0, 'F6: §Style tells the model to judge the best-fit theme from the catalogue notes (no word list, no scoring)', fitProblemsReal.join('; '))
{
  const mutated = pinnedProblems(skillText.replace('show every theme as an HTML card', 'X'), FIT_PINS, 'FIT')
  ok(mutated.length > 0, 'negative control: removing the fit-judgement clause turns the FIT check red by name')
}
{
  const mutated = pinnedProblems(skillText.replace('no hard-coded word list and', 'a scoring table and'), FIT_PINS, 'FIT')
  ok(mutated.length > 0, 'negative control: reintroducing scoring wording turns the FIT check red by name')
}

// F6: the model draws a genuinely random theme itself on 「你决定 / 随便」.
const randomProblemsReal = pinnedProblems(skillText, RANDOM_PINS, 'RANDOM')
ok(randomProblemsReal.length === 0, 'F6: 「你决定」 draws a genuinely random theme itself (not a favourite, not the first, never remembered)', randomProblemsReal.join('; '))
{
  const mutated = pinnedProblems(skillText.replace('Make it genuinely random', 'Pick whatever you like'), RANDOM_PINS, 'RANDOM')
  ok(mutated.length > 0, 'negative control: dropping the genuinely-random clause turns the RANDOM check red by name')
}
{
  const mutated = pinnedProblems(skillText.replace('never carried over', 'perhaps carried over'), RANDOM_PINS, 'RANDOM')
  ok(mutated.length > 0, 'negative control: dropping the never-carried-over clause turns the RANDOM check red by name')
}

// F6: no doc teaches the removed host machinery (audience / keyword / affinity / content-first / scoring).
const machineryProblemsReal = machineryProblems(docs)
ok(machineryProblemsReal.length === 0, 'F6: no doc teaches the removed host matching machinery (audience/keyword/affinity/content-first)', machineryProblemsReal.join('; '))
for (const phrase of ['Audience affinity', 'keyword matching', 'content-first pick', '关键词命中']) {
  const fake = docs.map((d) => ({ ...d }))
  fake.find((d) => d.rel === 'SKILL.md').text = fake
    .find((d) => d.rel === 'SKILL.md')
    .text.replace('### Style', `### Style\n${phrase}\n`)
  const token = MACHINERY_FORBIDDEN.find((w) => phrase.toLowerCase().includes(w.toLowerCase()))
  ok(
    machineryProblems(fake).some((p) => p.toLowerCase().includes(token.toLowerCase())),
    `negative control: teaching '${phrase}' in §Style turns the machinery check red`,
  )
}
{
  const fake = docs.map((d) => ({ ...d }))
  fake.find((d) => d.rel.startsWith('references/')).text += '\nmatched from the audience line\n'
  ok(machineryProblems(fake).some((p) => p.includes('audience')), 'negative control: an audience line in a reference turns the machinery check red')
}

const docProblemsReal = docProblems(docs)
ok(docProblemsReal.length === 0, 'no doc repeats a worked-example theme; slugs are varied and real', docProblemsReal.join('; '))

const couplingProblems = pluginCouplingProblems(docs)
ok(couplingProblems.length === 0, 'no doc names a plugin tool, the memory pack or its store', couplingProblems.join('; '))
// negative controls for the plugin-coupling guard
{
  const fake = docs.map((d) => ({ ...d }))
  fake.find((d) => d.rel.startsWith('references/')).text += '\nsee plugin_ask_question\n'
  ok(pluginCouplingProblems(fake).some((p) => p.includes('plugin_')), 'negative control: naming a plugin tool turns red')
  const fake2 = docs.map((d) => ({ ...d }))
  fake2.find((d) => d.rel === 'SKILL.md').text += '\nsave it to memory\n'
  ok(pluginCouplingProblems(fake2).some((p) => p.toLowerCase().includes('memory')), 'negative control: naming the memory store turns red')
}

// negative control: force a doc's example slug into a second doc -> red
const victim = docs.find((d) => exampleSlugs(d.text).pins.length > 0)
ok(victim != null, 'found a doc with a worked example to mutate')
if (victim) {
  const slug = exampleSlugs(victim.text).pins[0]
  const fake = docs.map((d) => ({ ...d }))
  const other = fake.find((d) => d.rel !== victim.rel && !exampleSlugs(d.text).pins.includes(slug))
  other.text += `\n<!-- control -->\ndeck.scaffold({ theme: "${slug}" })\n`
  const mutated = docProblems(fake)
  ok(mutated.some((p) => p.includes(slug)), `negative control: reusing '${slug}' in a second doc turns red`)
}

// negative control: the File-map form (`family`→`theme`) must be detected too
const layoutsRel = 'references/layouts.md'
const layoutsDoc = docs.find((d) => d.rel === layoutsRel)
ok(layoutsDoc != null, 'found references/layouts.md for the file-map negative control')
if (layoutsDoc) {
  ok(fileMapThemes(layoutsDoc.text).length > 0, `file-map regex sees the real ${layoutsRel}`)
  const fake = docs.map((d) => ({ ...d }))
  const f = fake.find((d) => d.rel === layoutsRel)
  f.text = layoutsDoc.text.replace(/`([a-z0-9-]+)`\s*(?:→|->)\s*`[a-z0-9-]+`/, '`$1`→`tokyo-night`')
  const mutated = docProblems(fake)
  ok(mutated.some((p) => p.includes('tokyo-night') && p.includes(layoutsRel)), 'negative control: file-map form using tokyo-night turns red')
}

// negative control: pin tokyo-night again -> red
if (victim) {
  const fake = docs.map((d) => ({ ...d }))
  const v = fake.find((d) => d.rel === victim.rel)
  v.text = v.text.replace(/theme:\s*["'][a-z0-9-]+["']/, 'theme: "tokyo-night"')
  ok(docProblems(fake).some((p) => p.includes('tokyo-night')), 'negative control: pinning tokyo-night turns red')
}

console.log(`skillThemeRules selfcheck: ${failed === 0 ? 'all passed' : `${failed} FAILED`}`)
process.exit(failed ? 1 : 0)
