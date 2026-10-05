import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { importSkillDir, listSkills, setSkillEnabled } from '../skillsStore'

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

const ListSchema = z.object({})

const SetEnabledSchema = z.object({
  skillId: z
    .string()
    .min(1)
    .describe('skill:<slug> or bare slug of a factory skill'),
  enabled: z.boolean().describe('false = disable factory skill for agent'),
})

export const SKILL_TOOLS: ToolDef[] = [
  {
    name: 'skill.list',
    description:
      '列出已安装技能（含 factory/custom、enabled）。查技能是否在与是否禁用时用。',
    schema: ListSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof ListSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const rows = listSkills(root)
        return {
          ok: true,
          value: {
            total: rows.length,
            items: rows.map((r) => ({
              skillId: r.skillId,
              slug: r.slug,
              name: r.name,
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
      '启用或禁用技能。',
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
        // Skill enablement gates skill-declared families (e.g. the slides deck
        // family): re-sync so the family's tools register/unregister at once.
        void import('./familyTools').then((m) => {
          m.invalidateFamilyCaches(root)
          return m.syncFamilyRegistrations(root)
        }).catch(() => {})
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
