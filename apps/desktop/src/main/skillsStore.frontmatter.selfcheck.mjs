#!/usr/bin/env node
/**
 * skillsStore.frontmatter.selfcheck — the runtime pre-flight in `resolveEnabledSkillPaths` must warn
 * on EXACTLY the shapes where pi drops a skill (`{ skill: null }`): a YAML parse error, or a
 * missing/empty description. The previous hand-rolled heuristics ("any indented line" /
 * "unbalanced quotes") warned on perfectly valid skills — nested `metadata.hermes`, list-valued
 * `triggers`, inner quotes in the description — while everything still worked.
 *
 * run: node --import tsx apps/desktop/src/main/skillsStore.frontmatter.selfcheck.mjs
 */
import { skillFrontmatterProblem } from './skillsStore.ts'

let n = 0
let failed = 0
const ok = (cond, label) => {
  n++
  if (!cond) {
    failed++
    console.log(`FAIL ${label}`)
  }
}

const fm = (block, tail = 'Body text.\n') => `---\n${block}\n---\n${tail}`

// ── positive: valid shapes that used to be falsely warned about ──────────────
const positives = [
  [
    'nested metadata.hermes mapping',
    fm('name: demo\ndescription: Use for demo tasks.\nmetadata:\n  hermes:\n    tags: [a, b]'),
  ],
  [
    'list-valued triggers',
    fm('name: demo\ndescription: Use when triggered.\ntriggers:\n  - one\n  - two'),
  ],
  [
    'CRLF file',
    '---\r\nname: demo\r\ndescription: Use for demo tasks.\r\n---\r\nBody.\r\n',
  ],
  [
    'description containing quotes, colons and #',
    fm('name: demo\ndescription: Use for a "quoted" name, ratio 3:1 and issue #42.'),
  ],
  [
    'description wrapped in double quotes',
    fm('name: demo\ndescription: "Use for demo: tasks and things."'),
  ],
  [
    'description wrapped in single quotes',
    fm("name: demo\ndescription: 'Use for demo: tasks and things.'"),
  ],
  [
    'quoted description containing # and inner quotes',
    fm("name: demo\ndescription: 'Covers \"pitch deck\" style: issue #7.'"),
  ],
]

for (const [label, raw] of positives) {
  ok(skillFrontmatterProblem(raw) === null, `no warning for ${label}`)
}

// ── negative: pi really drops these ──────────────────────────────────────────
const negatives = [
  [
    'description indented under the previous key (top-level description lost)',
    fm('name: demo\nmetadata:\n  description: nested only'),
  ],
  [
    'description key whose value is a nested mapping',
    fm('name: demo\ndescription:\n  nested: lost'),
  ],
  ['description missing', fm('name: demo')],
  ['description: ""', fm('name: demo\ndescription: ""')],
  ['description: "   "', fm('name: demo\ndescription: "   "')],
  ['malformed YAML (unterminated quote)', fm('name: demo\ndescription: "unterminated')],
  ['malformed YAML (bad nesting)', fm('name: demo\nfoo: bar\n  description: nested')],
  ['unclosed frontmatter block', '---\nname: demo\ndescription: Use for demo.\n'],
  // pi does NOT strip a BOM: startsWith('---') fails → frontmatter {} → skill dropped.
  ['BOM prefix', '\uFEFF' + fm('name: demo\ndescription: Use for demo tasks.')],
  ['no frontmatter at all', 'Just a markdown body.\n'],
]

for (const [label, raw] of negatives) {
  const problem = skillFrontmatterProblem(raw)
  ok(typeof problem === 'string' && problem.length > 0, `warns for ${label}`)
}

ok(skillFrontmatterProblem(fm('name: demo\ndescription: "x')).startsWith('YAML parse error'), 'parse error message is the YAML one')
ok(skillFrontmatterProblem(fm('name: demo')).includes('description'), 'missing description message names the description')
ok(skillFrontmatterProblem('no frontmatter').includes('frontmatter'), 'no-frontmatter message names frontmatter')
ok(
  skillFrontmatterProblem('---\nname: demo\ndescription: x\n').includes('not closed'),
  'unclosed block message says it is not closed',
)

if (failed) {
  console.log(`\nFAILED ${failed}/${n}`)
  process.exit(1)
}
console.log(`skillsStore.frontmatter.selfcheck PASS (${n} assertions)`)
