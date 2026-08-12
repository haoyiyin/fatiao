import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { importSkillDir, listSkills, setSkillEnabled } from '../skillsStore'
import { installGithub } from '../skillsGithub'

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

const InstallGithubSchema = z.object({
  url: z
    .string()
    .url()
    .min(1)
    .max(2000)
    .describe(
      'GitHub skill URL, e.g. https://github.com/owner/repo/tree/main/path/to/skill',
    ),
})

const ListSchema = z.object({
  category: z
    .enum(['work', 'creative', 'research', 'custom', 'all'])
    .optional()
    .describe('Filter by category; omit or all for everything listed'),
})

const SetEnabledSchema = z.object({
  skillId: z
    .string()
    .min(1)
    .describe('skill:<slug> or bare slug of a factory skill'),
  enabled: z.boolean().describe('false = disable factory skill for agent'),
})

export const SKILL_TOOLS: ToolDef[] = [
  {
    name: 'skill.installGithub',
    description:
      '从 GitHub 安装技能到 custom/（用户用自然语言要求安装技能时调用）。URL 须指向含 SKILL.md 的目录。',
    schema: InstallGithubSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof InstallGithubSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const row = await installGithub(root, a.url)
        return { ok: true, value: row }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },
  {
    name: 'skill.list',
    description:
      '列出已安装技能（含 factory/custom、enabled）。查技能是否在、分类与是否禁用时用。',
    schema: ListSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof ListSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        let rows = listSkills(root)
        if (a.category && a.category !== 'all') {
          rows = rows.filter((r) => r.category === a.category)
        }
        return {
          ok: true,
          value: {
            total: rows.length,
            items: rows.map((r) => ({
              skillId: r.skillId,
              slug: r.slug,
              name: r.name,
              category: r.category,
              source: r.source,
              enabled: r.enabled,
              description: r.description,
            })),
          },
        }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },
  {
    name: 'skill.setEnabled',
    description:
      '启用或禁用出厂技能（不可卸载出厂技能时用禁用）。仅 factory；custom 用卸载。',
    schema: SetEnabledSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof SetEnabledSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const res = setSkillEnabled(root, a.skillId, a.enabled)
        if (!res.ok) {
          return { ok: false, message: res.message || 'failed' }
        }
        return { ok: true, value: res.row }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },
]

export const SKILL_TOOL_NAMES = SKILL_TOOLS.map((t) => t.name)

export function registerSkillTools(): void {
  for (const def of SKILL_TOOLS) register(def)
}

// re-export for tests
export { importSkillDir }
