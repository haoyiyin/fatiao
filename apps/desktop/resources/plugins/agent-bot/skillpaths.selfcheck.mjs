// skillpaths.selfcheck.mjs — the agent's own skill tree + computeRunSkillPaths.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  agentSkillDir,
  agentSkillsRoot,
  computeRunSkillPaths,
  ensureAgentSkill,
  globalEnabledSkillPaths,
  listAgentSkills,
  removeAgentSkill,
  setAgentSkillHidden,
} from './skillpaths.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-skills-'))
const dataDir = join(root, 'agent', 'plugins', 'agent-bot', 'data')
const skillsRoot = join(root, 'agent', 'skills')
mkdirSync(skillsRoot, { recursive: true })
mkdirSync(dataDir, { recursive: true })

function globalSkill(slug) {
  mkdirSync(join(skillsRoot, slug), { recursive: true })
  writeFileSync(join(skillsRoot, slug, 'SKILL.md'), `---\nname: '${slug}'\ndescription: 'x'\n---\n`)
}

check('ensureAgentSkill writes a strict-YAML SKILL.md named after the slug', () => {
  ensureAgentSkill(dataDir, 'a1', { slug: 'report-writer', description: "Weekly report's writer: use it" })
  const file = join(agentSkillDir(dataDir, 'a1', 'report-writer'), 'SKILL.md')
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith('---\n'), 'frontmatter opens')
  assert.match(text, /name: 'report-writer'/)
  // The description contains a colon and a quote: the single-quoted scalar must
  // have escaped the quote or strict YAML parsing drops the whole skill.
  assert.match(text, /description: 'Weekly report''s writer: use it'/)
})

check('invalid slugs and traversal are refused', () => {
  assert.throws(() => ensureAgentSkill(dataDir, 'a1', { slug: '../escape' }), /invalid skill slug/)
  assert.throws(() => ensureAgentSkill(dataDir, 'a1', { slug: 'Upper' }), /invalid skill slug/)
  assert.throws(() => agentSkillsRoot(dataDir, '../x'), /invalid agent id/)
})

check('listAgentSkills reports hidden + missing SKILL.md', () => {
  mkdirSync(join(agentSkillsRoot(dataDir, 'a1'), 'empty-dir'), { recursive: true })
  setAgentSkillHidden(dataDir, 'a1', 'empty-dir', true)
  const rows = listAgentSkills(dataDir, 'a1')
  assert.deepEqual(rows.map((r) => r.slug), ['empty-dir', 'report-writer'])
  assert.equal(rows.find((r) => r.slug === 'empty-dir').hidden, true)
  assert.equal(rows.find((r) => r.slug === 'empty-dir').hasSkill, false)
  assert.equal(rows.find((r) => r.slug === 'report-writer').hasSkill, true)
})

check('computeRunSkillPaths: own skills only when reuse is off', () => {
  globalSkill('fatiao-doc')
  const paths = computeRunSkillPaths({ dataRoot: root, dataDir, agent: { id: 'a1', reuseFatiaoSkills: false } })
  assert.deepEqual(paths, [join(agentSkillsRoot(dataDir, 'a1'), 'report-writer')])
  assert.equal(paths.includes(join(skillsRoot, 'fatiao-doc')), false, 'the global set is opt-in')
})

check('computeRunSkillPaths: reuse on adds the global set', () => {
  const paths = computeRunSkillPaths({ dataRoot: root, dataDir, agent: { id: 'a1', reuseFatiaoSkills: true } })
  assert.ok(paths.includes(join(agentSkillsRoot(dataDir, 'a1'), 'report-writer')))
  assert.ok(paths.includes(join(skillsRoot, 'fatiao-doc')))
})

check('an empty agent dir with reuse off means NO skills (fail-closed)', () => {
  const paths = computeRunSkillPaths({ dataRoot: root, dataDir, agent: { id: 'a2', reuseFatiaoSkills: false } })
  assert.deepEqual(paths, [])
})

check('an agent skill without SKILL.md never enters the run', () => {
  const paths = computeRunSkillPaths({ dataRoot: root, dataDir, agent: { id: 'a1', reuseFatiaoSkills: false } })
  assert.ok(!paths.some((p) => p.endsWith('empty-dir')))
})

check('disabled.json hides an agent skill without deleting it', () => {
  setAgentSkillHidden(dataDir, 'a1', 'report-writer', true)
  const paths = computeRunSkillPaths({ dataRoot: root, dataDir, agent: { id: 'a1', reuseFatiaoSkills: false } })
  assert.deepEqual(paths, [])
  assert.ok(existsSync(join(agentSkillDir(dataDir, 'a1', 'report-writer'), 'SKILL.md')), 'the file stays')
  setAgentSkillHidden(dataDir, 'a1', 'report-writer', false)
})

check('removeAgentSkill deletes the directory, not the tree', () => {
  ensureAgentSkill(dataDir, 'a1', { slug: 'temp-skill' })
  assert.equal(removeAgentSkill(dataDir, 'a1', 'temp-skill'), true)
  assert.equal(existsSync(agentSkillDir(dataDir, 'a1', 'temp-skill')), false)
  assert.equal(removeAgentSkill(dataDir, 'a1', 'temp-skill'), false, 'second delete is a no-op')
})

check('globalEnabledSkillPaths respects disabled.json and evolution owners', () => {
  writeFileSync(join(skillsRoot, 'disabled.json'), JSON.stringify(['fatiao-doc']))
  globalSkill('kept-doc')
  assert.deepEqual(globalEnabledSkillPaths(root).map((p) => p.split('/').pop()).sort(), ['kept-doc'])

  // evolution mirror: only the pack that declares capabilities.selfImprove feeds it
  const plugins = join(root, 'agent', 'plugins')
  const owner = join(plugins, 'evolution')
  const other = join(plugins, 'other')
  mkdirSync(join(owner, 'data', 'evolution', 'skills', 'learned-a'), { recursive: true })
  writeFileSync(join(owner, 'plugin.json'), JSON.stringify({ capabilities: { selfImprove: true } }))
  writeFileSync(join(owner, 'data', 'evolution', 'skills', 'learned-a', 'SKILL.md'), '---\nname: \'learned-a\'\n')
  mkdirSync(join(other, 'data', 'evolution', 'skills', 'ignored-b'), { recursive: true })
  writeFileSync(join(other, 'plugin.json'), JSON.stringify({ capabilities: {} }))
  writeFileSync(join(other, 'data', 'evolution', 'skills', 'ignored-b', 'SKILL.md'), 'x')
  // a disabled owner is ignored too
  mkdirSync(join(plugins, 'off'), { recursive: true })
  writeFileSync(join(plugins, 'off', 'plugin.json'), JSON.stringify({ capabilities: { selfImprove: true } }))
  writeFileSync(join(plugins, 'disabled.json'), JSON.stringify(['off']))

  const slugs = globalEnabledSkillPaths(root).map((p) => p.split('/').pop()).sort()
  assert.deepEqual(slugs, ['kept-doc', 'learned-a'])
})

// ── real pi loader: the computed list IS the isolation boundary ─────────────
// Two agents with a SAME-NAMED skill (different bodies) + a global same-name
// copy: each run must load exactly its own file, and the loader piSession calls
// (noSkills + additionalSkillPaths) must see no other agent's body.
const isoRoot = join(root, 'iso')
const isoData = join(isoRoot, 'agent', 'plugins', 'agent-bot', 'data')
const isoGlobal = join(isoRoot, 'agent', 'skills')
function isoGlobalSkill(slug, body) {
  mkdirSync(join(isoGlobal, slug), { recursive: true })
  writeFileSync(join(isoGlobal, slug, 'SKILL.md'), `---\nname: '${slug}'\ndescription: 'd ${body}'\n---\n\n${body}\n`)
}
ensureAgentSkill(isoData, 'a1', { slug: 'notes', description: 'A', body: 'A-BODY' })
ensureAgentSkill(isoData, 'a2', { slug: 'notes', description: 'B', body: 'B-BODY' })
isoGlobalSkill('notes', 'G-BODY')
isoGlobalSkill('other', 'OTHER-BODY')

const iso = (agentId, reuse) => computeRunSkillPaths({ dataRoot: isoRoot, dataDir: isoData, agent: { id: agentId, reuseFatiaoSkills: reuse } })

check('same-named skills: agent A gets EXACTLY its own dir (B excluded)', () => {
  assert.deepEqual(iso('a1', false), [join(agentSkillsRoot(isoData, 'a1'), 'notes')])
})
check('same-named skills: agent B gets EXACTLY its own dir (A excluded)', () => {
  assert.deepEqual(iso('a2', false), [join(agentSkillsRoot(isoData, 'a2'), 'notes')])
})
check('empty agent dir + reuse off = [] (never the global fallback)', () => {
  assert.deepEqual(iso('a3', false), [])
  assert.ok(globalEnabledSkillPaths(isoRoot).length > 0, 'the global set is genuinely non-empty')
})
check('reuse on puts the agent own paths FIRST (own wins a name collision)', () => {
  const paths = iso('a1', true)
  assert.equal(paths[0], join(agentSkillsRoot(isoData, 'a1'), 'notes'))
  assert.ok(paths.includes(join(isoGlobal, 'notes')) && paths.includes(join(isoGlobal, 'other')))
})

await checkAsync('the pi loader sees only the run\u2019s own skill body (real loader)', async () => {
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent')
  const load = async (paths) => {
    const loader = new DefaultResourceLoader({
      cwd: join(isoRoot, 'cwd'),
      agentDir: join(isoRoot, 'agentdir'),
      noSkills: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalSkillPaths: paths,
    })
    await loader.reload()
    return loader.getSkills()
  }
  const body = (r) => r.skills.map((s) => readFileSync(s.filePath, 'utf8')).join('\n')

  const a = await load(iso('a1', false))
  assert.equal(a.skills.length, 1)
  assert.ok(a.skills[0].filePath.includes(join('agents', 'a1', 'skills', 'notes')))
  assert.ok(/A-BODY/.test(body(a)) && !/B-BODY/.test(body(a)))

  const b = await load(iso('a2', false))
  assert.ok(/B-BODY/.test(body(b)) && !/A-BODY/.test(body(b)))

  const none = await load(iso('a3', false))
  assert.equal(none.skills.length, 0, 'empty run loads zero skills while globals exist')

  const reuse = await load(iso('a1', true))
  assert.equal(reuse.skills.map((s) => s.name).sort().join(','), 'notes,other')
  assert.ok(
    reuse.skills.find((s) => s.name === 'notes').filePath.includes(join('agents', 'a1', 'skills', 'notes')),
    'own skill wins the collision',
  )
})

rmSync(root, { recursive: true, force: true })
console.log(`\nskillpaths.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
