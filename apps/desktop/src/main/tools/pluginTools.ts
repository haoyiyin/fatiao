import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import {
  authorPlugin,
  listPlugins,
  removePlugin,
  setPluginEnabled,
} from '../pluginsStore'
import { syncPluginProviders } from '../agent/modelAuth'
import { notifyProvidersChanged } from '../agent/modelAuthIpc'
import { notifyPluginsChanged } from '../pluginsIpc'
import { pluginSeatsForList } from '../pluginSeats'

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
  kind: z.enum(['http', 'text']).describe('tool 类型：作者侧仅 http 或 text（runtime 还支持 artifact/retrieval/memory/desktop/todo/ask）'),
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

const OptionSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .describe('config key，英文短横线'),
    label: z.string().min(1).describe('给用户看的字段名'),
    type: z.enum(['string', 'password', 'number', 'boolean', 'select']),
    description: z.string().optional(),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    choices: z.array(z.string().min(1)).min(1).max(32).optional(),
  })
  .superRefine((opt, ctx) => {
    if (opt.type === 'select') {
      if (!opt.choices || opt.choices.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'type=select 必须提供 choices（1～32 个不重复选项）',
        })
      } else if (new Set(opt.choices).size !== opt.choices.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'choices 不能有重复项',
        })
      }
      if (
        opt.default !== undefined &&
        (typeof opt.default !== 'string' || !opt.choices?.includes(opt.default))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'select 的 default 必须是 choices 中的某一项（字符串）',
        })
      }
    } else if (opt.choices !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '只有 type=select 才能使用 choices',
      })
    }
  })

const ProviderModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
})

const ProviderSchema = z.object({
  baseUrl: z.string().min(1).describe('https OpenAI-compatible base, e.g. https://opencode.ai/zen/v1'),
  models: z.array(ProviderModelSchema).min(1).max(16),
  headers: z.record(z.string(), z.string()).optional(),
  auth: z.enum(['public', 'config-key']).optional(),
  apiKeyConfigKey: z.string().optional(),
  modelConfigKey: z.string().optional().describe(
    '配置页里选聊天模型的 select option key。choices 用 models[].id。不填时若恰好一个 select 的 choices 全是 model id 也会自动认。',
  ),
})

const AuthorSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .describe('插件 slug：小写字母/数字，可用短横线分隔'),
    name: z.string().min(1).max(80).describe('插件显示名'),
    description: z.string().min(1).describe('插件描述'),
    version: z.string().optional(),
    body: z.string().optional().describe('PLUGIN.md 正文（frontmatter 之后）'),
    provider: ProviderSchema.optional().describe(
      'https OpenAI-compatible 提供商积木（baseUrl + models）。输入框只选这个插件一档；模型/密钥/地区/baseUrl 等用户能调的放 options。勿为每个模型堆 http tools，勿把同一选择做成 N 行 composer。',
    ),
    tools: z
      .array(PluginToolSchema)
      .max(16)
      .optional()
      .describe('该插件暴露的 tools（最多 16 个，可空；有 provider 时可省略）'),
    options: z
      .array(OptionSchema)
      .max(16)
      .optional()
      .describe('用户能调的全部进配置页。每项必须被消费：{{config.key}} 或 apiKeyConfigKey/modelConfigKey/推断模型 select。禁止摆设 option。禁止把密钥写进 tools.json'),
    clientJs: z
      .string()
      .optional()
      .describe(
        '动态 UI 半包：纯 JS，无 JSX/TS/import，用 React.createElement。须 return { inject:[\'slots\'], apply(ctx){ ctx.slots.register(...) } }。可与 provider/tools 叠加。空串删除已有 ui/client.js。',
      ),
    // 以下三项是「宽进」：本 schema 只收形状，最终合法性由插件 manifest 严格 schema（parsePluginManifest）把关。
    capabilities: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('manifest capabilities（宽松收形，最终由严格 manifest schema 校验）'),
    ports: z
      .array(z.string())
      .max(8)
      .optional()
      .describe('manifest ports（宽松收形，最终由严格 manifest schema 校验）'),
    pins: z
      .record(z.string(), z.boolean())
      .optional()
      .describe('manifest pins：seat name → 默认是否钉住（宽松收形，最终由严格 manifest schema 校验）'),
  })
  .superRefine((data, ctx) => {
    const hasTools = !!(data.tools && data.tools.length > 0)
    const hasJs = !!(data.clientJs && data.clientJs.trim())
    if (!data.provider && !hasTools && !hasJs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'plugin must declare a provider, a tool, or clientJs',
      })
    }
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
      '列出已安装插件。回 seats（已开通 name+where+aliases）、unopened（常见未开通说法 + nearest 已开通洞）、fallback 规则。写 UI 前先调。用户位置对不上 seats 时按 fallback：问一次，禁止默默改洞。',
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
            ...pluginSeatsForList(),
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
              loadError: r.loadError,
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
      '创建/覆盖一个插件。同 slug 再调=覆盖磁盘。写 UI 前先 plugin.list。位置对得上 seats.where/aliases → 用该 name。对不上或命中 unopened → 先 ask_user_question 一次：2～3 个 nearest 的 where（人话）+「先不做界面」；用户选了再写。禁止默默改洞、禁止 position:fixed 假画、禁止发明座位名。clientJs 干跑：语法/没 return/没 register/座位不在 seats → 本工具失败，按报错改，不要另开「审代码」。纯 JS，无 JSX/import，React.createElement。可与 provider/tools 叠加。禁止摆设 option。slug/kind 由你补全。密钥永不写进 tools.json。落盘：dataRoot/agent/plugins/<slug>/，SoR=plugin.json（api:2；name/nameEn/description/descriptionEn 双语；bricks 含 provider/tools/ui/i18n；可选 capabilities/ports/pins）。目录结构：可选 provider.json（模型）、tools.json（实例工具，恒 Stage-2 审批）、options.json（配置表单，键进 config.json）、ui/client.js（座位 UI）、PLUGIN.md（仅 README，不进 agent 上下文）。分界句：插件是积木包，不是技能说明书（SKILL.md）；用户说『做个技能』时用 skill_author，说『做个插件』才用本工具。',
    schema: AuthorSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as z.infer<typeof AuthorSchema>
      const root = dataRoot()
      if (!root) {
        return { ok: false, message: 'FATIAO_DATA_ROOT 未设置' }
      }
      try {
        const row = authorPlugin(root, a)
        void syncPluginProviders(root)
          .then(() => notifyProvidersChanged())
          .catch(() => {})
        notifyPluginsChanged()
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
        void syncPluginProviders(root)
          .then(() => notifyProvidersChanged())
          .catch(() => {})
        notifyPluginsChanged()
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
        void syncPluginProviders(root)
          .then(() => notifyProvidersChanged())
          .catch(() => {})
        notifyPluginsChanged()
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
