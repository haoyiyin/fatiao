/**
 * Host-owned `skill.author` agent tool (#119).
 *
 * Replaces the legacy evolution pack's `skill_author` after its retirement.
 * The agent authors a skill directly in the ACTIVE bot's own skills directory:
 *   - default bot → `<dataRoot>/agent/skills/<slug>/SKILL.md`
 *   - custom bot  → `<dataRoot>/bots/<botId>/skills/<slug>/SKILL.md`
 *
 * Safety:
 *   - slug is strictly `[a-z0-9][a-z0-9-]{0,63}` (no traversal/separators);
 *   - the active botId is resolved host-side from the current agent session,
 *     never from model input;
 *   - symlinks anywhere under dataRoot on the target path are refused;
 *   - factory bundled skills cannot be overwritten;
 *   - `overwrite: false` guards existing skills;
 *   - write is tmp + atomic rename inside the target skill directory.
 *
 * No electron imports: usable in main, sandbox worker and plain-node selfchecks.
 */

import { lstatSync, mkdirSync, type Stats } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register, isRegistered } from './registry'
import { FACTORY_SKILLS, isSafeSlug, skillsRoot } from '../skillsStore'
import { atomicWriteFileSync } from '../settings/store'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { getSessionEntry, sessionBotIdOf } from '../session/store'
import { botIdFromMainChatId } from '../session/paths'

export const SKILL_AUTHOR_TOOL_NAME = 'skill.author'
export const SKILL_AUTHOR_SLUG_MAX_CHARS = 64
export const SKILL_AUTHOR_DESCRIPTION_MAX_CHARS = 500
export const SKILL_AUTHOR_BODY_MAX_CHARS = 32000

const FACTORY_SKILL_SET = new Set<string>(FACTORY_SKILLS)

const SkillAuthorSchema = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'slug must be lowercase letters, digits and hyphens (max 64 chars)'),
  description: z.string().min(1).max(SKILL_AUTHOR_DESCRIPTION_MAX_CHARS),
  body: z.string().min(1).max(SKILL_AUTHOR_BODY_MAX_CHARS),
  overwrite: z.boolean().optional(),
})

export type SkillAuthorArgs = z.infer<typeof SkillAuthorSchema>

function currentDataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

/** Resolve the active bot strictly from the host session context. */
export function resolveSkillAuthorBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId && botId !== 'default') return botId
    }
  } catch {
    // outside a session/selfcheck → default bot
  }
  return 'default'
}

function cleanOneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function yamlScalar(value: string): string {
  const clean = cleanOneLine(value)
  if (clean.length === 0) return '""'
  const needsQuote =
    /[:#{}[\],&*!|>'"%@`]/.test(clean) ||
    /^(?:true|false|null|yes|no|on|off|~|-?\d+(?:\.\d+)?)$/i.test(clean)
  if (!needsQuote) return clean
  if (!clean.includes("'")) return `'${clean}'`
  return JSON.stringify(clean)
}

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw err
  }
}

/** Refuse if any existing path component from dataRoot down to the target is a symlink. */
function assertNoSymlinkComponents(dataRoot: string, targetDir: string): void {
  const rootAbs = resolve(dataRoot)
  const rel = relative(rootAbs, targetDir)
  if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) {
    throw new Error('target escapes dataRoot')
  }
  let cur = rootAbs
  for (const part of rel.split(sep)) {
    if (!part) continue
    cur = join(cur, part)
    const st = lstatIfExists(cur)
    if (!st) break
    if (st.isSymbolicLink()) throw new Error(`symlinks are not allowed: ${cur}`)
    if (cur !== targetDir && !st.isDirectory()) throw new Error(`path is not a directory: ${cur}`)
  }
}

function failure(message: string): Observation {
  return { ok: false, message }
}

export async function authorSkill(args: SkillAuthorArgs): Promise<Observation> {
  const dataRoot = currentDataRoot()
  if (!dataRoot) return failure('FATIAO_DATA_ROOT is not set')
  const slug = typeof args?.slug === 'string' ? args.slug : ''
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || !isSafeSlug(slug)) {
    return failure(`Invalid skill slug: ${slug}`)
  }
  if (FACTORY_SKILL_SET.has(slug)) {
    return failure(`Cannot overwrite factory skill: ${slug}`)
  }
  const description = typeof args.description === 'string' ? args.description : ''
  const body = typeof args.body === 'string' ? args.body : ''
  if (description.length < 1 || description.length > SKILL_AUTHOR_DESCRIPTION_MAX_CHARS) {
    return failure(`description must be 1..${SKILL_AUTHOR_DESCRIPTION_MAX_CHARS} characters`)
  }
  if (body.length < 1 || body.length > SKILL_AUTHOR_BODY_MAX_CHARS) {
    return failure(`body must be 1..${SKILL_AUTHOR_BODY_MAX_CHARS} characters`)
  }
  const overwrite = args.overwrite !== false

  try {
    const botId = resolveSkillAuthorBotId()
    const root = skillsRoot(dataRoot, botId)
    const targetDir = resolve(root, slug)
    const targetRel = relative(resolve(root), targetDir)
    if (!targetRel || targetRel.includes(sep) || targetRel.startsWith('..') || targetRel !== slug) {
      return failure('target escapes skills root')
    }
    assertNoSymlinkComponents(dataRoot, targetDir)

    const rootStat = lstatIfExists(root)
    if (rootStat) {
      if (rootStat.isSymbolicLink()) return failure(`symlinks are not allowed: ${root}`)
      if (!rootStat.isDirectory()) return failure(`skills root is not a directory: ${root}`)
    }
    const skillMd = join(targetDir, 'SKILL.md')
    const dirStat = lstatIfExists(targetDir)
    if (dirStat) {
      if (dirStat.isSymbolicLink()) return failure(`symlinks are not allowed: ${targetDir}`)
      if (!dirStat.isDirectory()) return failure(`target skill path is not a directory: ${targetDir}`)
    }
    const mdStat = lstatIfExists(skillMd)
    if (mdStat) {
      if (mdStat.isSymbolicLink()) return failure(`symlinks are not allowed: ${skillMd}`)
      if (!mdStat.isFile()) return failure(`SKILL.md is not a regular file: ${skillMd}`)
    }
    const existed = !!dirStat || !!mdStat
    if (existed && !overwrite) {
      return failure(`Skill already exists: ${slug} (overwrite is false)`)
    }

    const cleanDescription = cleanOneLine(description)
    const content = `---\nname: ${slug}\ndescription: ${yamlScalar(cleanDescription)}\n---\n\n${body.trim()}\n`
    mkdirSync(targetDir, { recursive: true })
    atomicWriteFileSync(skillMd, content)
    return {
      ok: true,
      value: {
        skillId: `skill:${slug}`,
        slug,
        name: slug,
        description: cleanDescription,
        botId,
        path: skillMd,
        dir: targetDir,
        overwritten: existed,
      },
    }
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
}

export const SKILL_AUTHOR_TOOL: ToolDef = {
  name: SKILL_AUTHOR_TOOL_NAME,
  description:
    'Author a reusable skill (SKILL.md) in the active bot’s own skills directory. Writes frontmatter (slug + description) and the procedure body; refuses factory skills, symlinks and path traversal. 在当前 Bot 自己的技能目录中编写可复用技能（SKILL.md）；不会覆盖内置技能。',
  schema: SkillAuthorSchema,
  fn: (args) => authorSkill(args as SkillAuthorArgs),
}

export function registerSkillAuthorTool(): void {
  if (!isRegistered(SKILL_AUTHOR_TOOL_NAME)) register(SKILL_AUTHOR_TOOL)
}
