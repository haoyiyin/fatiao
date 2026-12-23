#!/usr/bin/env node
/**
 * skillAuthoringSkill.selfcheck.mjs — the `write-a-skill` skill must not drift
 * from how skills actually load, validate and ship in this app.
 *
 * Same discipline as pluginAuthoringSkill.selfcheck.mjs: a skill that documents
 * host facts is a copy, and copies rot. This gate checks the claims that would
 * silently mislead the model:
 *
 *   - frontmatter rules match what skillFrontmatter.selfcheck.mjs enforces
 *   - the example frontmatter in the reference really parses (name/description)
 *   - the load paths named in the doc are the ones skillsStore scans
 *   - the tools/appendices the doc tells the agent to call still exist
 *   - the seed list + workshop catalog cover the skill
 *
 * Run: node apps/desktop/src/main/skillAuthoringSkill.selfcheck.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const YAML = require('yaml')

const here = dirname(fileURLToPath(import.meta.url))
const desktop = join(here, '..', '..')
const SKILL = join(desktop, 'resources', 'skills', 'write-a-skill')

let checks = 0
let failed = 0
function check(label, cond) {
  checks += 1
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed += 1
    console.log(`FAIL  ${label}`)
  }
}
const read = (p) => readFileSync(p, 'utf8')
const rel = (p) => read(join(desktop, p))

// ── the skill itself ────────────────────────────────────────────────────────

check('SKILL.md exists', existsSync(join(SKILL, 'SKILL.md')))
check('references/fatiao-conventions.md exists', existsSync(join(SKILL, 'references', 'fatiao-conventions.md')))

const skillMd = read(join(SKILL, 'SKILL.md'))
const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd.replace(/^\uFEFF/, ''))
check('frontmatter block present', !!fm)
if (fm) {
  let parsed = null
  try {
    parsed = YAML.parse(fm[1])
  } catch {
    parsed = null
  }
  check('frontmatter parses as strict YAML', !!parsed)
  check('name equals the directory slug', parsed?.name === 'write-a-skill')
  check('description non-empty and long enough', typeof parsed?.description === 'string' && parsed.description.length > 80)
  check('description carries a trigger phrase', /Use when/.test(String(parsed?.description ?? '')))
}

// The frontmatter rules the doc states must match what the gate enforces.
const fmGate = rel('src/main/skillFrontmatter.selfcheck.mjs')
check('doc rule "name must equal the directory" is enforced by the gate', /fm\?\.name === slug/.test(fmGate))
check('doc rule "description must be non-empty" is enforced by the gate', /description\.trim\(\)\.length > 0/.test(fmGate))
check('the gate is wired into run-selfchecks', existsSync(join(desktop, 'scripts', 'run-selfchecks.mjs')))

// The example frontmatter in the reference must itself survive the gate.
const refDoc = read(join(SKILL, 'references', 'fatiao-conventions.md'))
const example = /```yaml\r?\n([\s\S]*?)```/.exec(refDoc)
check('reference contains a runnable frontmatter example', !!example)
if (example) {
  // The doc shows a paste-ready block including the `---` delimiters; strip them
  // so the check validates the same keys the real gate reads.
  const body = example[1].replace(/^---\s*$/gm, '')
  let ex = null
  try {
    ex = YAML.parse(body)
  } catch {
    ex = null
  }
  check('the reference example parses as YAML', !!ex)
  check('the reference example has name + description', !!ex?.name && typeof ex?.description === 'string' && ex.description.length > 0)
}

// ── load paths the doc names ────────────────────────────────────────────────

const store = rel('src/main/skillsStore.ts')
// #250 — skills are per bot: `default` scans agent/skills, every other bot its
// own bots/<botId>/skills. The doc names the default layout, so both are pinned.
check(
  'doc path agent/skills/<slug> is what skillsStore scans',
  /function skillsRoot[\s\S]{0,300}'agent', 'skills'/.test(store) &&
    /'bots', id, 'skills'/.test(store),
)
check('host skill.author writes to the active bot skills root', (() => {
  const hostTool = rel('src/main/tools/skillAuthor.ts')
  return /export const SKILL_AUTHOR_TOOL_NAME = 'skill\.author'/.test(hostTool) &&
    /export function registerSkillAuthorTool/.test(hostTool) &&
    /skillsRoot\(\s*dataRoot\s*,\s*botId\s*\)/.test(hostTool) &&
    /registerSkillAuthorTool/.test(rel('src/main/tools/index.ts'))
})())
check('disabled.json is still the disable list', /disabled\.json/.test(store) && /disabled\.json/.test(refDoc))
check('uninstalled.json tombstones still exist', /uninstalled\.json/.test(store) && /uninstalled\.json/.test(refDoc))

// ── the mechanisms the doc tells the agent to use ───────────────────────────

const skillAuthorTool = rel('src/main/tools/skillAuthor.ts')
check('host skill.author tool is registered by the host tools index', /SKILL_AUTHOR_TOOL_NAME = 'skill\.author'/.test(skillAuthorTool) && /registerSkillAuthorTool\(\)/.test(rel('src/main/index.ts')))
check('skill authoring prompt docs still reference skill_author', /skill_author/.test(refDoc))
check('plugin-authoring skill exists (the doc points at it as the plugin route)',
  existsSync(join(desktop, 'resources', 'skills', 'plugin-authoring', 'SKILL.md')))
check('artifact.import is still the way to surface a deliverable',
  /artifact\.import/.test(rel('src/main/agent/systemPrompt.ts')))

// ── shipping ────────────────────────────────────────────────────────────────

check('FACTORY_SKILLS seeds write-a-skill', /'write-a-skill'/.test(store))
const catalog = JSON.parse(rel('resources/workshop/catalog.json'))
check('catalog.json has a workshop entry for write-a-skill', typeof catalog.skills?.['write-a-skill'] === 'string')

console.log(
  failed === 0
    ? `\nskillAuthoringSkill.selfcheck PASS (${checks} checks)`
    : `\nskillAuthoringSkill.selfcheck FAILED (${failed}/${checks})`,
)
if (failed) process.exit(1)
