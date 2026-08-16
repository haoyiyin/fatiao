import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import {
  authorPlugin,
  listPlugins,
  removePlugin,
  setPluginEnabled,
} from '../pluginsStore'

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

const ListSchema = z.object({})

const FlatParamSchema = z.object({
  type: z.literal('object'),
  properties: z
    .record(
      z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      z.object({
        type: z.enum(['string', 'number', 'integer', 'boolean']),
        description: z.string().optional(),
      }),
    )
    .optional(),
})

const PluginToolSchema = z.object({
  name: z.string().min(1).describe('tool 名，安全 slug（小写字母/数字/短横线）'),
  description: z.string().min(1).describe('tool 用途描述'),
  kind: z.enum(['http', 'text']).describe('tool 类型：http 或 text'),
  parameters: FlatParamSchema.optional().describe(
    '扁平 JSON Schema：{type:"object",properties:{text:{type:"string"}}}。禁止把 content-type/body 塞进 parameters。',
  ),
  url: z.string().optional().describe('http 必填。https URL，密钥用 {{config.key}}，调用参数用 {{text}} 或 {{input.text}}'),
  method: z.enum(['GET', 'POST']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional().describe('http POST 的请求体字符串模板，例如 {"chat_id":"{{config.chat-id}}","text":"{{text}}"}。禁止写说明文。'),
  timeoutMs: z.number().optional(),
  template: z.string().optional().describe('text 必填。例如 key={{config.api-key}} hi={{who}}'),
  http: z
    .object({
      url: z.string().optional(),
      method: z.enum(['GET', 'POST']).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
      timeoutMs: z.number().optional(),
    })
    .optional(),
  text: z.string().optional(),
})

const OptionSchema = z.object({
  key: z
    .string()
    .min(1)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .describe('config key，英文短横线'),
  label: z.string().min(1).describe('给用户看的字段名'),
  type: z.enum(['string', 'password', 'number', 'boolean']),
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
})

const AuthorSchema = z.object({
  slug: z
    .string()
    .min(1)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .describe('插件 slug：小写字母/数字，可用短横线分隔'),
  name: z.string().min(1).describe('插件显示名'),
  description: z.string().min(1).describe('插件描述'),
  version: z.string().optional(),
  body: z.string().optional().describe('PLUGIN.md 正文（frontmatter 之后）'),
  tools: z
    .array(PluginToolSchema)
    .min(1)
    .max(16)
    .describe('该插件暴露的 tools（最多 16 个）'),
  options: z
    .array(OptionSchema)
    .max(16)
    .optional()
    .describe('用户配置项（如 Bot Token）；工具里用 {{config.key}}；禁止把密钥写进 tools.json'),
})

const SetEnabledSchema = z.object({
  pluginId: z
    .string()
    .min(1)
    .describe('plugin:<slug> 或裸 slug'),
  enabled: z.boolean().describe('false = 禁用插件实例 tools'),
})

const RemoveSchema = z.object({
  pluginId: z
    .string()
    .min(1)
    .describe('plugin:<slug> 或裸 slug'),
})

export const PLUGIN_TOOLS: ToolDef[] = [
  {
    name: 'plugin.list',
    description:
      '列出已安装插件（含 pluginId、slug、enabled、tool 数量与 toolNames）。查插件在不在、是否禁用时用。',
    schema: ListSchema,
    fn: async (): Promise<Observation> => {
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const rows = listPlugins(root)
        return {
          ok: true,
          value: {
            total: rows.length,
            items: rows.map((r) => ({
              pluginId: r.pluginId,
              slug: r.slug,
              name: r.name,
              description: r.description,
              version: r.version,
              enabled: r.enabled,
              toolsCount: r.toolsCount,
              toolNames: r.toolNames,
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
    name: 'plugin.author',
    description:
      '创建/覆盖一个插件。用户用自然语言说想要什么即可。slug/kind/url/{{config.key}} 由你补全，勿让用户填技术字段。需求含糊时先 ask_user_question（人话：要干什么、要不要密钥），再调用本工具。options 是用户配置项；工具用 {{config.key}}；禁止把密钥写进 tools.json。',
    schema: AuthorSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof AuthorSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const row = authorPlugin(root, a)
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
    name: 'plugin.setEnabled',
    description:
      '启用或禁用插件（禁用后其 plugin.<slug>.* 实例 tools 不再可用）。pluginId 可为 plugin:<slug> 或裸 slug。',
    schema: SetEnabledSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof SetEnabledSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const row = setPluginEnabled(root, a.pluginId, a.enabled)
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
    name: 'plugin.remove',
    description:
      '删除插件目录并清理禁用记录。pluginId 可为 plugin:<slug> 或裸 slug。',
    schema: RemoveSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof RemoveSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        removePlugin(root, a.pluginId)
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },
]

export const PLUGIN_TOOL_NAMES = PLUGIN_TOOLS.map((t) => t.name)

export function registerPluginTools(): void {
  for (const def of PLUGIN_TOOLS) register(def)
}
