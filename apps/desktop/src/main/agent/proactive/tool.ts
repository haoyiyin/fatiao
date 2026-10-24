/**
 * tool.ts — #165 主动消息的**唯一控制面**：给 Agent 用的 `proactive.prefs` 工具。
 *
 * 产品形态（用户定稿，不要再改）：主动消息**没有设置页开关**。用户通过跟 Agent
 * 说话来控制 —— 「别老打扰我」「一周一次就够」「别在周末发」「只告诉我 deadline
 * 的事」。所以控制面必须是一个**工具**，而不是一个 UI Switch：
 *
 *   · `get` → 当前 `{ enabled, dailyMax, guidance }`
 *   · `set` → 只改传入的字段；`enabled` 总开关、`dailyMax` 每日上限、
 *             `guidance` 用户原话（注入裁判 prompt，决定「什么值得打扰」）
 *
 * 为什么 `guidance` 存在 settings 而不是内存：裁判每次 tick 都是新进程/新会话，
 * 只有落盘的 settings 是跨 run 的 SoR（`settings/store.ts`）。
 *
 * 为什么 description 写得这么「教模型做事」：模型得在用户说「以后少发主动消息」
 * 时**自己**想到这个工具，并且**直接 set**（用户已经表达过意图，再回来问一遍
 * 「你确定吗」就是把用户当传声筒）。description 是这个能力的唯一发现入口
 * （不再另写系统提示词段落 —— less is more）。
 *
 * 纯逻辑：不 import electron（§0 规则 5），settings 走 `settings/store.ts`
 * 的公开 API，`tool.selfcheck.mjs` 用 plain node + 临时 dataRoot 打。
 */
import { z } from 'zod'
import type { Observation, ToolDef } from '../../tools/types'
import { register } from '../../tools/registry'
import { getMainSettings, setMainSettings } from '../../settings/store'

/** 每日上限的合法区间（与 `settings/store.ts` 的 zod 约束同一组数字）。 */
export const PROACTIVE_DAILY_MAX_MIN = 1
export const PROACTIVE_DAILY_MAX_MAX = 10

/** `guidance` 的长度上限（与 `settings/store.ts` 的 zod 约束同一数字）。 */
export const PROACTIVE_GUIDANCE_MAX = 500

/** 工具返回的投影：只有这三项是用户/模型关心的。 */
export interface ProactivePrefs {
  enabled: boolean
  dailyMax: number
  guidance: string
}

const PrefsSchema = z.object({
  action: z
    .enum(['get', 'set'])
    .describe(
      'get = 读当前主动消息设置；set = 直接改（可只改其中一项）。用户表达任何「打扰/频率/想看什么」的意图时用 set，不要先 get 再回来问用户确认。',
    ),
  enabled: z
    .boolean()
    .optional()
    .describe(
      'set 时可选的主动消息总开关：false = 以后完全不要主动发消息（用户说「别老打扰我」「关掉主动消息」「安静点」）。除非用户明确要求重新打开，不要自己改成 true。',
    ),
  dailyMax: z
    .number()
    .int()
    .min(PROACTIVE_DAILY_MAX_MIN)
    .max(PROACTIVE_DAILY_MAX_MAX)
    .optional()
    .describe(
      `set 时可选的每日最多几条（整数 ${PROACTIVE_DAILY_MAX_MIN}..${PROACTIVE_DAILY_MAX_MAX}）。用户说「一天最多一条」「别一天发好几条」「一周一次就够」（周级频率折算成 1，因为这是每日上限）时改这一项。`,
    ),
  guidance: z
    .string()
    .max(PROACTIVE_GUIDANCE_MAX)
    .optional()
    .describe(
      `set 时可选的自由文本（≤${PROACTIVE_GUIDANCE_MAX} 字符），原话记录用户「什么样的消息才值得打扰我」：例如「别在周末发」「只告诉我 deadline 相关的事」「只关心构建失败」。会直接注入主动消息裁判的 prompt。传空字符串表示清除。不要把它当成给用户看的确认文案，原样记录用户的偏好即可。`,
    ),
})

export type ProactivePrefsArgs = z.infer<typeof PrefsSchema>

/** 读当前设置。**永不抛**：坏 settings 文件由 store 兜底，store 未初始化才报错。 */
function readPrefs(): Observation {
  try {
    const s = getMainSettings()
    return {
      ok: true,
      value: {
        enabled: s.proactiveEnabled === true,
        dailyMax: s.proactiveDailyMax,
        guidance: typeof s.proactiveGuidance === 'string' ? s.proactiveGuidance : '',
      } satisfies ProactivePrefs,
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * `set`：只写传入的字段（`undefined` = 没传 = 不动），返回落盘后的真值。
 * 空 patch 是合法的 no-op（模型可能只带 action 调一次，不该报错）。
 */
function writePrefs(args: ProactivePrefsArgs): Observation {
  const patch: {
    proactiveEnabled?: boolean
    proactiveDailyMax?: number
    proactiveGuidance?: string
  } = {}
  if (args.enabled !== undefined) patch.proactiveEnabled = args.enabled
  if (args.dailyMax !== undefined) patch.proactiveDailyMax = args.dailyMax
  if (args.guidance !== undefined) patch.proactiveGuidance = args.guidance

  try {
    // 空 patch 也走一遍读：确认 dataRoot 可用、settings 可读，再报告当前真值。
    if (Object.keys(patch).length === 0) return readPrefs()
    const merged = setMainSettings(patch)
    return {
      ok: true,
      value: {
        enabled: merged.proactiveEnabled === true,
        dailyMax: merged.proactiveDailyMax,
        guidance: typeof merged.proactiveGuidance === 'string' ? merged.proactiveGuidance : '',
      } satisfies ProactivePrefs,
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

export const PROACTIVE_TOOLS: ToolDef[] = [
  {
    name: 'proactive.prefs',
    // 发现入口。模型看到用户抱怨打扰/要求频率/说明想看什么时，必须能从这里
    // 认出「这就是那个开关」。点名用户的自然语言说法，是因为模糊匹配靠的就是
    // 这些词；不另写系统提示词段落（less is more）。
    description:
      '控制 Fatiao 的主动消息（proactive messages：它会在后台自己判断有没有值得打扰你的事，值得就主动发一条并弹系统通知）。用户说「别老打扰我」「以后少发主动消息」「关掉主动提醒」「一天最多一条」「别在周末发」「只告诉我和 deadline 有关的事」「安静点」这类话时用这个工具。Action: get（读当前 enabled / dailyMax / guidance）、set（只改传入的字段：enabled 总开关、dailyMax 每日上限 1-10、guidance 自由文本要求）。用户已经表达了意图，所以**直接用 set**，不要先 get 再问用户确认，也不要用文字答应代替真的调用。',
    schema: PrefsSchema,
    fn: async (args): Promise<Observation> => {
      const a = args as ProactivePrefsArgs
      return a.action === 'get' ? readPrefs() : writePrefs(a)
    },
  },
]

export const PROACTIVE_TOOL_NAMES = PROACTIVE_TOOLS.map((t) => t.name)

/**
 * 注册到宿主共享工具注册表。父侧在 boot 里调用（与 `registerSkillTools()` 同级），
 * 并把 `proactive.prefs` 加进 bridge 白名单，模型才看得见它。
 */
export function registerProactiveTools(): void {
  for (const def of PROACTIVE_TOOLS) register(def)
}
