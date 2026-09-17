#!/usr/bin/env node
/**
 * evolutionStore selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/evolutionStore.selfcheck.mjs
 *
 * Guards the materializer against the failure that shipped four invisible skills: pi parses SKILL.md
 * frontmatter with the strict `yaml` package and returns `{ skill: null }` on a parse error or an empty
 * description (core/skills.js), so a model-authored ` description:` (one leading space) or a doc with no
 * frontmatter at all makes the skill vanish from the agent's skill list with no error anywhere.
 * The fix is normalization on write — assert it with the same strict parser pi uses.
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import {
  buildEvolutionSkillDoc,
  buildSubagentDoc,
  writeEvolutionSkill,
  writeEvolutionSubagent,
  splitDocFrontmatter,
} from './evolutionStore.ts'

const require = createRequire(import.meta.url)
const YAML = require('yaml')

let n = 0
let failed = 0
const ok = (cond, label) => {
  n++
  if (!cond) {
    failed++
    console.log(`FAIL ${label}`)
  }
}

/** Strict parse exactly like pi: throws on invalid frontmatter; empty description = dropped skill. */
function strictFm(doc) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(doc)
  if (!m) throw new Error('no frontmatter block')
  const fm = YAML.parse(m[1])
  if (!fm || typeof fm !== 'object') throw new Error('frontmatter is not a mapping')
  if (!fm.description || String(fm.description).trim() === '') throw new Error('empty description')
  return fm
}

// 1. the real shapes that were on disk
const cases = [
  ['indented description (nested-mapping trap)', 'qq-qr-binding', [
    '---',
    'name: qq-qr-binding',
    ' description: Use when implementing QQ QR-code binding, including creating a bind task.',
    '---',
    '',
    '# QQ QR binding',
    '',
    'Steps here.',
  ].join('\n')],
  ['inner quotes in the description', 'sample-slides', [
    '---',
    'name: sample-slides',
    'description: "Use when the deliverable is slides — keynote / "pitch deck" / 演讲稿."',
    '---',
    '',
    '## Body',
  ].join('\n')],
  ['colon and hash inside the description', 'sites', [
    '---',
    'description: Use when a git worktree is needed: nested repo, #tag or path/file names.',
    '---',
    '',
    '## Body',
  ].join('\n')],
  ['no frontmatter at all', 'ppt-generation-validation',
    '## Skill: PPT Planning, Generation, and Validation\n\n### When to Use\nUse this skill for PPT work.\n'],
]
for (const [label, slug, doc] of cases) {
  const out = buildEvolutionSkillDoc(slug, doc)
  let fm = null
  try {
    fm = strictFm(out)
  } catch (e) {
    ok(false, `${label}: strict parse — ${e.message}`)
    continue
  }
  ok(fm.name === slug, `${label}: name equals the slug (got ${JSON.stringify(fm.name)})`)
  ok(String(fm.description).length > 10, `${label}: description survived (${String(fm.description).slice(0, 40)}…)`)
  ok(out.includes('---\n') && out.trimEnd().endsWith(out.trimEnd().slice(-1)), `${label}: block re-emitted`)
}

// 2. text fidelity: values must not be quoted twice, mangled or truncated
{
  const desc = "Use when a git worktree is needed: nested repo, #tag or path/file names."
  const out = buildEvolutionSkillDoc('sites', `---\ndescription: ${desc}\n---\n\nBody\n`)
  ok(strictFm(out).description === desc, 'round-trip keeps the description text byte-for-byte')
  const q = buildEvolutionSkillDoc('sites', "---\ndescription: it's a plain quote case\n---\n\nBody\n")
  ok(strictFm(q).description === "it's a plain quote case", 'apostrophes survive the single-quote escaping')
}

// 3. a well-formed doc keeps its body and its extra keys
{
  const doc = '---\nname: keep-me\ndescription: Something useful.\nwhen: Never\nlicense: MIT\n---\n\n# Heading\n\nBody line.\n'
  const out = buildEvolutionSkillDoc('keep-me', doc)
  const fm = strictFm(out)
  ok(fm.name === 'keep-me' && fm.description === 'Something useful.', 'valid doc: name + description preserved')
  ok(fm.when === 'Never' && fm.license === 'MIT', 'valid doc: extra keys preserved')
  ok(out.includes('# Heading\n\nBody line.'), 'valid doc: body preserved')
  ok(buildEvolutionSkillDoc('keep-me', out) === out, 'normalization is idempotent')
}

// 4. missing/short description falls back to the first heading, capped
{
  const out = buildEvolutionSkillDoc('no-desc', '# A very long heading\n\n' + 'x'.repeat(400) + '\n')
  const fm = strictFm(out)
  ok(fm.description === 'A very long heading', 'description synthesized from the first heading')
  const cap = strictFm(buildEvolutionSkillDoc('cap', '# ' + 'y'.repeat(400) + '\n'))
  ok(String(cap.description).length <= 200, `synthesized description is capped (${String(cap.description).length})`)
}

// 5. subagents: a title with a colon used to be emitted unquoted (nested-mapping trap again)
{
  const doc = buildSubagentDoc('rev', 'Reviews: security #hardening', 'Do the review.')
  const fm = strictFm(doc)
  ok(fm.description === 'Reviews: security #hardening', 'subagent title with colon/hash survives')
  ok(fm.model === 'inherit' && fm.maxTurns === '12', 'subagent defaults kept')
  ok(doc.includes('Do the review.'), 'subagent body kept')
  const withFm = buildSubagentDoc('rev', 'ignored', '---\nname: custom\ndescription: Custom desc\nmodel: sonnet\n---\n\nKept body\n')
  const fm2 = strictFm(withFm)
  ok(fm2.name === 'custom' && fm2.description === 'Custom desc' && fm2.model === 'sonnet', 'subagent frontmatter keys win (re-emitted safely)')
  ok(withFm.includes('Kept body'), 'subagent frontmatter body kept')
  ok(!withFm.includes('## Instructions'), 'no duplicated Instructions header when frontmatter was supplied')
}

// 6. the writers land on disk through the jail
{
  const root = mkdtempSync(join(tmpdir(), 'evo-'))
  try {
    await writeEvolutionSkill(root, 'qq-qr-code-binding-flow',
      '---\nname: qq-qr-binding\n description: Use when implementing QQ QR-code binding.\n---\n\n# QQ QR\n')
    const f = join(root, 'agent', 'evolution', 'skills', 'qq-qr-code-binding-flow', 'SKILL.md')
    ok(existsSync(f), 'writer created the mirror file')
    const fm = strictFm(readFileSync(f, 'utf8'))
    ok(fm.name === 'qq-qr-binding' && String(fm.description).startsWith('Use when implementing QQ'),
      'written file passes the strict parse with the same content')
    await writeEvolutionSubagent(root, 'rev-2', 'Reviews: security', 'Do it.')
    ok(strictFm(readFileSync(join(root, 'agent', 'evolution', 'subagents', 'rev-2', 'AGENT.md'), 'utf8')).description === 'Reviews: security',
      'subagent writer lands a parseable doc')
    let threw = false
    try {
      await writeEvolutionSkill(root, '../escape', 'x')
    } catch {
      threw = true
    }
    ok(threw, 'slug jail still rejects a path escape')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 7. the tolerant splitter is what makes the above possible
{
  const { keys } = splitDocFrontmatter('---\nname: a\n description: b\n---\n\nbody\n')
  ok(keys.get('name') === 'a' && keys.get('description') === 'b', 'splitter reads an indented key')
  ok(splitDocFrontmatter('no frontmatter here').keys.size === 0, 'splitter tolerates a doc without a block')
}

if (failed) {
  console.log(`\nFAILED ${failed}/${n}`)
  process.exit(1)
}
console.log(`evolutionStore.selfcheck PASS (${n} assertions)`)
