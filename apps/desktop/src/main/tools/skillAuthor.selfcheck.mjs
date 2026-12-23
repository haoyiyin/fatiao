#!/usr/bin/env node
/**
 * skillAuthor.selfcheck.mjs — #119 host-owned `skill.author` tool.
 *
 * Run: node --import tsx apps/desktop/src/main/tools/skillAuthor.selfcheck.mjs
 *
 * Pins:
 *   - registration in the shared tool registry;
 *   - default bot writes to <dataRoot>/agent/skills/<slug>/SKILL.md and custom
 *     bots write only to <dataRoot>/bots/<botId>/skills/<slug>/SKILL.md, with
 *     full cross-bot isolation;
 *   - SKILL.md frontmatter/body round-trips through listSkills();
 *   - invalid slugs/traversal, factory-skill overwrite, symlink targets and
 *     overwrite:false are refused without touching files.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setCurrentAgentSessionId } from '../agent/runContext'
import { listSkills, parseFrontmatter } from '../skillsStore'

const root = mkdtempSync(join(tmpdir(), 'fatiao-skill-author-'))
const outside = mkdtempSync(join(tmpdir(), 'fatiao-skill-author-outside-'))
const prevEnv = process.env['FATIAO_DATA_ROOT']
process.env['FATIAO_DATA_ROOT'] = root
setCurrentAgentSessionId(null)

const { SKILL_AUTHOR_TOOL, SKILL_AUTHOR_TOOL_NAME, registerSkillAuthorTool } = await import('./skillAuthor.ts')
const { getTool, invokeTool } = await import('./registry.ts')

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

try {
  // ── 1. registration ──────────────────────────────────────────────────────
  registerSkillAuthorTool()
  registerSkillAuthorTool() // idempotent
  check('skill.author is registered under the dot name', SKILL_AUTHOR_TOOL_NAME === 'skill.author' && !!getTool('skill.author'))
  check('schemas enforce slug/description/body limits', !SKILL_AUTHOR_TOOL.schema.safeParse({ slug: '../evil', description: 'd', body: 'b' }).success && !SKILL_AUTHOR_TOOL.schema.safeParse({ slug: 'ok', description: '', body: 'b' }).success && !SKILL_AUTHOR_TOOL.schema.safeParse({ slug: 'ok', description: 'd', body: '' }).success && !SKILL_AUTHOR_TOOL.schema.safeParse({ slug: 'ok', description: 'd'.repeat(501), body: 'b' }).success && !SKILL_AUTHOR_TOOL.schema.safeParse({ slug: 'ok', description: 'd', body: 'b'.repeat(32001) }).success)

  // ── 2. default bot writes into agent/skills and round-trips ──────────────
  setCurrentAgentSessionId(null)
  {
    const res = await invokeTool('skill.author', {
      slug: 'default-skill',
      description: 'Use when testing the default bot: skill authoring',
      body: '# Procedure\n\n1. Write the file\n2. Verify it',
    })
    const p = join(root, 'agent', 'skills', 'default-skill', 'SKILL.md')
    check('default bot authoring succeeds', res.ok === true && res.value.botId === 'default' && res.value.path === p, JSON.stringify(res))
    check('default SKILL.md exists at agent/skills/<slug>', existsSync(p))
    check('default does not write into bots/default/skills', !existsSync(join(root, 'bots', 'default', 'skills')))
    const raw = readFileSync(p, 'utf-8')
    const fm = parseFrontmatter(raw)
    check('SKILL.md has clean YAML frontmatter + body', raw.startsWith('---\nname: default-skill\ndescription: ') && fm.name === 'default-skill' && fm.description === 'Use when testing the default bot: skill authoring' && raw.includes('# Procedure\n\n1. Write the file\n2. Verify it'))
    const rows = listSkills(root, 'default')
    const row = rows.find((r) => r.slug === 'default-skill')
    check('listSkills(default) sees authored skill with description', !!row && row.name === 'default-skill' && row.description === 'Use when testing the default bot: skill authoring' && row.enabled === true)
    check('custom bot list does not see default skill', listSkills(root, 'alpha').find((r) => r.slug === 'default-skill') === undefined)
  }

  // ── 3. custom bot writes into bots/<botId>/skills only ───────────────────
  setCurrentAgentSessionId('main_alpha')
  {
    const res = await invokeTool('skill.author', {
      slug: 'alpha-skill',
      description: 'Only alpha bot should own this',
      body: 'Alpha body',
    })
    const p = join(root, 'bots', 'alpha', 'skills', 'alpha-skill', 'SKILL.md')
    check('custom bot authoring resolves main_<botId>', res.ok === true && res.value.botId === 'alpha' && res.value.path === p, JSON.stringify(res))
    check('custom SKILL.md exists under bots/alpha/skills', existsSync(p))
    check('custom bot skill NOT written under agent/skills', !existsSync(join(root, 'agent', 'skills', 'alpha-skill')))
    check('listSkills(alpha) sees custom skill', listSkills(root, 'alpha').some((r) => r.slug === 'alpha-skill' && r.description === 'Only alpha bot should own this'))
    check('listSkills(beta) and default do not see alpha skill', listSkills(root, 'beta').every((r) => r.slug !== 'alpha-skill') && listSkills(root, 'default').every((r) => r.slug !== 'alpha-skill'))
  }

  // ── 4. invalid slug / traversal rejection leaves no trace ────────────────
  setCurrentAgentSessionId(null)
  {
    for (const badSlug of ['../escape', '..', 'Bad_Slug', 'has space', '-leading', 'a'.repeat(65), '']) {
      const res = await invokeTool('skill.author', { slug: badSlug, description: 'bad', body: 'bad' })
      check(`invalid slug rejected: ${JSON.stringify(badSlug)}`, res.ok === false)
    }
    check('traversal target never created', !existsSync(join(root, 'agent', 'escape')) && !existsSync(join(root, 'escape')) && !existsSync(join(root, 'agent', 'skills', '..', 'escape')))
  }

  // ── 5. overwrite=false guard + overwrite=true update ─────────────────────
  {
    const first = await invokeTool('skill.author', { slug: 'guarded', description: 'First version', body: 'v1', overwrite: false })
    const p = join(root, 'agent', 'skills', 'guarded', 'SKILL.md')
    const before = existsSync(p) ? readFileSync(p, 'utf-8') : ''
    check('overwrite:false creates a new skill', first.ok === true && existsSync(p) && before.includes('v1'))
    const blocked = await invokeTool('skill.author', { slug: 'guarded', description: 'Second version', body: 'v2', overwrite: false })
    check('overwrite:false refuses existing skill', blocked.ok === false && /overwrite is false/.test(blocked.message))
    check('refused overwrite leaves file byte-identical', readFileSync(p, 'utf-8') === before)
    const updated = await invokeTool('skill.author', { slug: 'guarded', description: 'Second version', body: 'v2' })
    check('default overwrite updates existing custom skill', updated.ok === true && updated.value.overwritten === true && readFileSync(p, 'utf-8').includes('v2') && !readFileSync(p, 'utf-8').includes('v1'))
  }

  // ── 6. symlink targets are refused ───────────────────────────────────────
  {
    const outsideSkillDir = join(outside, 'linked-skill')
    mkdirSync(outsideSkillDir, { recursive: true })
    const outsideSkillMd = join(outsideSkillDir, 'SKILL.md')
    writeFileSync(outsideSkillMd, 'ORIGINAL OUTSIDE CONTENT', 'utf-8')
    const skillsDir = join(root, 'agent', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    symlinkSync(outsideSkillDir, join(skillsDir, 'linked-skill'), 'dir')
    const linked = await invokeTool('skill.author', { slug: 'linked-skill', description: 'pwn', body: 'pwn' })
    check('symlinked skill directory refused', linked.ok === false && /symlink/i.test(linked.message))
    check('outside target file untouched by symlink attempt', readFileSync(outsideSkillMd, 'utf-8') === 'ORIGINAL OUTSIDE CONTENT')

    const realDir = join(skillsDir, 'linked-file')
    mkdirSync(realDir, { recursive: true })
    const outsideFile = join(outside, 'target.txt')
    writeFileSync(outsideFile, 'OUTSIDE FILE ORIGINAL', 'utf-8')
    symlinkSync(outsideFile, join(realDir, 'SKILL.md'), 'file')
    const linkedFile = await invokeTool('skill.author', { slug: 'linked-file', description: 'pwn', body: 'pwn' })
    check('symlinked SKILL.md refused', linkedFile.ok === false && /symlink/i.test(linkedFile.message))
    check('outside symlink target remains untouched', readFileSync(outsideFile, 'utf-8') === 'OUTSIDE FILE ORIGINAL')
  }

  // ── 7. factory bundled skills are never overwritten ───────────────────────
  {
    const factoryDir = join(root, 'agent', 'skills', 'write-a-skill')
    mkdirSync(factoryDir, { recursive: true })
    const factoryFile = join(factoryDir, 'SKILL.md')
    writeFileSync(factoryFile, 'FACTORY ORIGINAL', 'utf-8')
    const res = await invokeTool('skill.author', { slug: 'write-a-skill', description: 'hijack', body: 'hijack' })
    check('factory bundled skill overwrite refused', res.ok === false && /factory/i.test(res.message))
    check('factory SKILL.md unchanged', readFileSync(factoryFile, 'utf-8') === 'FACTORY ORIGINAL')
  }
} finally {
  setCurrentAgentSessionId(null)
  if (prevEnv === undefined) delete process.env['FATIAO_DATA_ROOT']
  else process.env['FATIAO_DATA_ROOT'] = prevEnv
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\nskillAuthor.selfcheck FAILED (${failed}/${checks} failed, ${checks - failed} passed)`)
  process.exit(1)
}
console.log(`\nskillAuthor.selfcheck PASS (${checks} checks)`)
