#!/usr/bin/env node
// evolution/refineCore.selfcheck.mjs — run:
//   node apps/desktop/resources/plugins/evolution/refineCore.selfcheck.mjs
//
// refineCore's FACTORY_SLUGS is a PROTECTION gate: a refinement proposal must
// never create or overwrite an entry whose slug equals a factory skill (the
// derived-slug path in applyRefinementProposal included, and id variants that
// materialize to the same mirror dir via skillDirName). The pack is plain ESM
// and cannot import the host's TS module, so the list is a snapshot — this
// selfcheck is the gate that keeps it equal to skillsStore.FACTORY_SKILLS in
// both directions. Plain node, no Electron, no npm deps. Exits non-zero on any
// failure.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyRefinementProposal, validateEdit } from './refineCore.js'

const HERE = dirname(fileURLToPath(import.meta.url))
// Overridable so the negative controls can point at a mutated copy.
const HOST_SKILLS_STORE =
  process.env.FATIAO_REFINECORE_HOST_STORE ?? join(HERE, '..', '..', '..', 'src', 'main', 'skillsStore.ts')

let passed = 0
let failed = 0

function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS  ' + name)
  } else {
    failed++
    console.log('FAIL  ' + name + (detail ? ` — ${detail}` : ''))
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
}

/** Pull the string array out of `<marker> [ … ]`, tolerating `//` comments. */
function parseStringArray(src, marker) {
  const m = src.match(marker)
  if (!m) return null
  return [...m[1].replace(/\/\/[^\n]*/g, '').matchAll(/(['"])(.+?)\1/g)].map((x) => x[2])
}

// Parser self-test: both quote styles must be read (a future mixed-quote edit
// on the host side must not silently shrink the comparison input).
check(
  'quote parser reads single- and double-quoted entries',
  JSON.stringify(parseStringArray(`[ 'a', "b", // 'c'\n ]`, /\[([\s\S]*?)\]/)) === JSON.stringify(['a', 'b']),
)

const hostSrc = readFileSync(HOST_SKILLS_STORE, 'utf-8')
const packSrc = readFileSync(join(HERE, 'refineCore.js'), 'utf-8')
// The declaration must be unambiguous. `FACTORY_SKILLS\b` refuses to bind a decoy identifier
// (FACTORY_SKILLS_LEGACY: the `_` is a word char, so there is no boundary), and a second
// declaration makes "the list" undefined — fail closed instead of parsing whichever came first.
const hostDeclRe = /\bexport const FACTORY_SKILLS\b/g
const hostDeclCount = (hostSrc.match(hostDeclRe) ?? []).length
check('skillsStore.ts declares FACTORY_SKILLS exactly once', hostDeclCount === 1, `found ${hostDeclCount}`)
const hostSlugs =
  hostDeclCount === 1
    ? parseStringArray(hostSrc, /export const FACTORY_SKILLS\b[^=]*=\s*\[([\s\S]*?)\]/)
    : null
const packSlugs = parseStringArray(packSrc, /const FACTORY_SLUGS = new Set\(\[([\s\S]*?)\]\)/)

check('parsed FACTORY_SKILLS from skillsStore.ts', Array.isArray(hostSlugs) && hostSlugs.length > 0)
check('parsed FACTORY_SLUGS from refineCore.js', Array.isArray(packSlugs) && packSlugs.length > 0)

if (Array.isArray(hostSlugs) && Array.isArray(packSlugs)) {
  const hostSet = new Set(hostSlugs)
  const packSet = new Set(packSlugs)
  const missing = hostSlugs.filter((s) => !packSet.has(s))
  const extra = packSlugs.filter((s) => !hostSet.has(s))
  check(
    'FACTORY_SLUGS == FACTORY_SKILLS (both directions)',
    missing.length === 0 && extra.length === 0,
    `missing from pack: [${missing.join(', ')}]; stale in pack: [${extra.join(', ')}]`,
  )
  eq('no duplicate slugs in pack list', new Set(packSlugs).size, packSlugs.length)
}

// ── behaviour of the gate ──

const empty = { entries: { prompt: {}, skill: {}, subagent: {}, memory: {} } }

const editFactory = validateEdit(
  { action: 'update', kind: 'skill', id: 'fatiao-slides', content: 'x' },
  empty,
)
eq('edit of a live factory slug is rejected', editFactory.error, 'FACTORY_SLUG_REJECTED')

const createFactory = applyRefinementProposal(
  { edits: [{ action: 'create', kind: 'skill', title: 'Fatiao Slides', content: 'x' }] },
  empty,
  empty,
)
eq('create whose derived slug is a factory slug is rejected', createFactory.applied[0].applied, false)
eq('derived-slug rejection names FACTORY_SLUG_REJECTED', createFactory.applied[0].error, 'FACTORY_SLUG_REJECTED')
eq('derived-slug rejection writes nothing', Object.keys(createFactory.state.entries.skill).length, 0)

// id variants that skillDirName maps onto a factory slug must reject too.
for (const id of ['Fatiao-Slides', 'FATIAO-SLIDES', 'fatiao_slides', ' fatiao-slides ']) {
  const variant = applyRefinementProposal(
    { edits: [{ action: 'create', kind: 'skill', id, title: id, content: 'x' }] },
    empty,
    empty,
  )
  eq(`id variant ${JSON.stringify(id)} is rejected`, variant.applied[0].error, 'FACTORY_SLUG_REJECTED')
  eq(`id variant ${JSON.stringify(id)} writes nothing`, Object.keys(variant.state.entries.skill).length, 0)
}

// A skill whose frontmatter `name:` is a factory slug loads under that name.
const createNamed = applyRefinementProposal(
  {
    edits: [
      {
        action: 'create',
        kind: 'skill',
        id: 'sneaky',
        title: 'Sneaky',
        content: "---\nname: fatiao-slides\ndescription: x\n---\nbody\n",
      },
    ],
  },
  empty,
  empty,
)
eq('create whose frontmatter name is a factory slug is rejected', createNamed.applied[0].error, 'FACTORY_SLUG_REJECTED')
eq('frontmatter-name rejection writes nothing', Object.keys(createNamed.state.entries.skill).length, 0)

// The materializer's parser is tolerant on purpose, so the guard must read the doc through that
// same parser. These three shapes (verified against splitDocFrontmatter -> FM_LINE_RE, which
// strips a BOM and allows leading spaces/tabs) all materialize into `name: fatiao-slides`; a
// stricter hand-rolled regex accepted every one of them.
for (const [shape, content] of [
  ['tab-indented', '---\n\tname: fatiao-slides\ndescription: x\n---\nbody\n'],
  ['leading-space', '---\n name: fatiao-slides\ndescription: x\n---\nbody\n'],
  ['BOM', '\uFEFF---\nname: fatiao-slides\ndescription: x\n---\nbody\n'],
]) {
  const shaped = applyRefinementProposal(
    { edits: [{ action: 'create', kind: 'skill', id: 'sneaky-' + shape, title: 'Sneaky', content }] },
    empty,
    empty,
  )
  eq(`${shape} frontmatter name is rejected`, shaped.applied[0].error, 'FACTORY_SLUG_REJECTED')
  eq(`${shape} frontmatter name writes nothing`, Object.keys(shaped.state.entries.skill).length, 0)
}

const createOwn = applyRefinementProposal(
  { edits: [{ action: 'create', kind: 'skill', title: 'My Own Skill', content: 'x' }] },
  empty,
  empty,
)
eq('create of a non-factory slug is applied', createOwn.applied[0].applied, true)
eq('non-factory create lands under its slug', createOwn.state.entries.skill['my-own-skill']?.source, 'refine')

const createOwnNamed = applyRefinementProposal(
  {
    edits: [
      {
        action: 'create',
        kind: 'skill',
        id: 'own-named',
        title: 'Own Named',
        content: '---\nname: own-named\ndescription: x\n---\nbody\n',
      },
    ],
  },
  empty,
  empty,
)
eq('create with a non-factory frontmatter name is applied', createOwnNamed.applied[0].applied, true)

if (failed === 0) {
  console.log(`OK refineCore.selfcheck (${passed} assertions)`)
  process.exit(0)
}
console.log(`FAILED ${failed} of ${passed + failed} assertions`)
process.exit(1)
