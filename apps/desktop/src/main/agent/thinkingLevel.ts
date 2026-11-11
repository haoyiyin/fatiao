/**
 * thinkingLevel — 每个模型独立的「思考等级」核心（issue #238，Lane A）。
 *
 * Selfcheck: `node apps/desktop/src/main/agent/thinkingLevel.selfcheck.mjs`
 *（需先装依赖：其中 E–G 段用已安装的 pi-ai 对全量模型做能力与降级的差分断言）。
 *
 * 产品词表（**冻结**，不许扩展、不许改名）：
 *
 *   `low`  低    `medium` 中（默认）   `high` 高    `ultra` 极致
 *
 * 这个模块只做三件事，且只做在这一个文件里：
 *
 *   1. 产品等级 ↔ 存储 key（`${providerId}::${modelId}`，可无歧义反解）与外部
 *      取值的严格校验（非法值拒绝，缺省值 medium）。
 *   2. 依据 **已安装的 pi-ai 声明的能力**（`model.reasoning` +
 *      `model.thinkingLevelMap`，规则逐字对齐 pi 的
 *      `getSupportedThinkingLevels()`）算出一张模型到底能接受哪些等级的清单。
 *   3. 把产品等级解析成 pi 的 `SimpleStreamOptions.reasoning` 付费字段
 *      （`ThinkingRequestPatch`）：`low` 取该模型**最低**可用档，`ultra` 取**最高**
 *      可用档，`medium`/`high` 从目标档**向下**找、下方无档位时才夹到最低可用档；
 *      只有完全没有思考能力的模型才返回 `null`。
 *
 * ── 为什么必须走 pi 的字段，而不是自己拼 provider 的 wire 参数 ─────────────
 *
 * `@earendil-works/pi-ai@0.80.10` 的 `streamSimple()` 才是唯一知道「这个 api
 * / 这个模型该把等级写成什么」的地方（源码 `dist/api/*.js`）：
 *
 *   · `openai-responses` / `openai-completions`(default) → `reasoning_effort`
 *     （`api/openai-responses.js:205-223`、`api/openai-completions.js:569-578`）
 *   · `openai-completions` + `compat.thinkingFormat`:
 *       `openrouter` → `reasoning: { effort }`（:535-546）
 *       `deepseek`   → `thinking: { type }` + 可选 `reasoning_effort`（:523-534）
 *       `zai`        → `thinking: { type }` + 可选 `reasoning_effort`（:497-507）
 *       `qwen`       → `enable_thinking: boolean`（:508-510）
 *       `together`   → `reasoning: { enabled }`（:553-559）
 *       `string-thinking` → `thinking: "<mapped string>"`（:560-568）
 *   · `anthropic-messages` → 自适应模型 `thinking:{type:"adaptive"}` +
 *     `effort`（:600-627）；老模型 → `thinking.budget_tokens`
 *     （`api/simple-options.js:34-53` 的 minimal/low/medium/high 预算表）
 *   · `google-*` → `thinkingConfig.thinkingLevel|thinkingBudget`（:233-249）
 *   · `bedrock-converse-stream` → `reasoning_config`（预算或 adaptive）
 *   · `mistral-conversations` → `reasoningEffort` / prompt-mode
 *   · `pi-messages` → `reasoning` 原样透传
 *
 * 而这些分支判断的**输入**就是 `options.reasoning`（pi 自己的 ThinkingLevel）
 * 加上 `model.thinkingLevelMap[level]` 的逐模型覆盖值。所以本模块对外只产出
 * `{ reasoning: <pi 等级> }`，让 pi 去做 provider 翻译 —— 绝不把产品标签
 * （`low/medium/high/ultra`）当成任何 provider 的通用 wire 值发出去。
 *
 * 而且 `thinkingLevelMap` 的值**不能拿来排序**，只能用做透传。目录里真实存在
 * 反序映射：`fireworks/…/glm-5p2` 的 `low → "high"`、`medium → "high"`，
 * `github-copilot/claude-opus-4.7` 的 `minimal → "low"`（共 58 条非恒等映射）。
 * 只看 wire 字符串会得出「medium 比 high 高」这种错误结论；正确语义是「模型
 * 自己声明 pi 这一档等于它的哪个值」。因此档位比较一律在 **pi 等级**上做，
 * 比较后的等级原样交给 pi 查表 —— wire 值不参与排序。
 *
 * ── 为什么不能依赖 pi 的 clampThinkingLevel() ───────────────────────────────
 *
 * pi 的 `clampThinkingLevel()`（`dist/models.js:404-421`）找不到精确等级时
 * **先向上找**（`for (let i = requestedIndex; i < EXTENDED.length; i++)`），
 * 于是 `medium` 在只支持 `low`+`high` 的模型上会变成 `high`。产品规则是
 * 「中间档向下」，所以本模块自己做解析（两端夹取 + 中间向下），并保证交给 pi
 * 的等级已经在 `getSupportedThinkingLevels()` 里，pi 内部的 clamp 因此是一次
 * 恒等变换（selfcheck 对全量模型逐个断言）。
 *
 * ── 为什么能力判定是本地镜像而不是 import pi 的函数 ────────���────────────────
 *
 * `@earendil-works/pi-ai` 是 **ESM-only**（`package.json` 里 `"type":"module"`，
 * `exports` 只有 `"import"`，没有 `"require"` 条件），而 main 进程产物是 CJS、
 * 这些包在 `electron.vite.config.ts` 里被显式 `external`。据其自身注释：
 * 「any runtime load from CJS main MUST use await import(); static imports would
 * compile to require() and fail at boot」。全仓 main 里 25 处 pi 引用全是
 * `import type` + 动态 `await import()`，没有任何静态值导入 —— 这个文件也不能
 * 破例（静态值导入会在应用启动时就抛 ERR_REQUIRE_ESM）。
 *
 * 因此这里**逐字复刻** pi 声明的判定规则（`dist/models.js:392-403`，见
 * `supportedPiThinkingLevels()` 的注释），而「两边永远一致」由
 * `thinkingLevel.selfcheck.mjs` 用**已安装的** `getSupportedThinkingLevels()`
 * 对全部 1072 个内置模型做差分断言来保证：规则漂移会立刻把自检打红。
 *
 * ── 能力未知的模型 ─────────────────────────────────────────────────────────
 *
 * `pi` 的 `getSupportedThinkingLevels()` 对 `!model.reasoning` 一律返回
 * `["off"]`（`dist/models.js:392-403`），即「没有思考开关」。自定义/插件模型
 * 的 `reasoning` 也都被宿主归一成 `false`（`pluginProviders.ts:133`
 * `reasoning: m.reasoning ?? false`）。因而本模块对这类模型返回 `null`：
 * 不发任何思考参数，模型照常工作。
 */

import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai'

// ─── 1. 冻结的产品词表 ───────────────────────────────────────────────────────

/** 产品级的思考等级。顺序即能力顺序：low < medium < high < ultra。 */
export type ThinkingLevel = 'low' | 'medium' | 'high' | 'ultra'

/** 冻结顺序：任何遍历/展示都必须用这个常量，不要就地新建数组。 */
export const THINKING_LEVELS: readonly ThinkingLevel[] = Object.freeze([
  'low',
  'medium',
  'high',
  'ultra',
] as const)

/** 未保存过设置的模型使用的等级。 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'

/** 冻结的中文标签（UI 显示用；与产品文案逐字一致）。 */
export const THINKING_LEVEL_LABELS: Readonly<Record<ThinkingLevel, string>> = Object.freeze({
  low: '低',
  medium: '中',
  high: '高',
  ultra: '极致',
})

/** 等级序号（越大越强）；非法值返回 `-1`。 */
export function thinkingLevelRank(level: unknown): number {
  return isThinkingLevel(level) ? THINKING_LEVELS.indexOf(level) : -1
}

/** 严格类型守卫：**只有**四个冻结字符串是合法的。 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

/**
 * 外部取值解析：合法 → 该等级；其余一切（含 `undefined`/`null`/大小写变体/
 * `' minimal'`/`'xhigh'`/`'max'`/数字/对象）→ `null`。
 *
 * 注意 `null` 是「非法」，不是「缺省」——缺省语义由 {@link thinkingLevelOrDefault}
 * 承担，两者必须分开，否则一个写坏了的设置文件会被静默「修好」。
 */
export function parseThinkingLevel(value: unknown): ThinkingLevel | null {
  return isThinkingLevel(value) ? value : null
}

/**
 * 存储读取用的解析：**缺省**（`undefined`/`null`/空串）→ `medium`；
 * 合法 → 自身；**非法 → `null`（拒绝）**。
 *
 * 之所以不把非法值兜底成 `medium`：静默兜底会把「设置文件被写坏」变成一个
 * 看不见的行为改变（用户以为是 high，其实一直在 medium）。
 */
export function thinkingLevelOrDefault(value: unknown): ThinkingLevel | null {
  if (value === undefined || value === null) return DEFAULT_THINKING_LEVEL
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_THINKING_LEVEL
  return parseThinkingLevel(value)
}

/** 产品等级的下一档（向下）；`low` 已是最低 → `null`。 */
export function nextLowerThinkingLevel(level: ThinkingLevel): ThinkingLevel | null {
  const rank = THINKING_LEVELS.indexOf(level)
  return rank > 0 ? THINKING_LEVELS[rank - 1]! : null
}

// ─── 2. 存储 key：`${providerId}::${modelId}`，且**无歧义** ─────────────────
//
// ⚠️ 注意（#238 集成，2026-11-10）：下面这组 `modelKey()` / `parseModelKey()` 是本模块**自有**
// 的、带百分号转义的编码。产品**持久化 key 并不使用它**——settings.json 的
// `thinkingLevels` map 与渲染层 `thinkingLevelPickerModel.ts#thinkingLevelKey()`
// 用的是**不转义**的 `${providerId}::${modelId}`（单冒号原样保留，例如 Bedrock 的
// `amazon.nova-pro-v1:0`），单射性由 `settings/store.ts#isThinkingKeySegment()` 在 IPC
// 边界拒绝段内 `::` 来保证。
//
// 两者**不通用**：对本模块 `modelKey('amazon-bedrock', 'amazon.nova-pro-v1:0')` 得到
// `...v1%3A0`，而持久化 key 是 `...v1:0`。因此读侧（`piSession.ts` / `sandbox/agentWorker.ts`）
// 一律走 `store.getThinkingLevel()`，**不要**用 `modelKey()` 去拼持久化 key。保留这两个导出
// 是因为自检 §C 对它们做了单射/可逆断言（属本模块对外契约），目前没有任何调用点。

/** key 的分隔符（冻结格式的一部分）。 */
export const MODEL_KEY_SEPARATOR = '::'

/**
 * 单段转义：`%` → `%25`，`:` → `%3A`。单趟扫描，因此是**可逆**的。
 *
 * 为什么必须转义：模型 id 里带 `:` 是常态（`amazon.nova-2-lite-v1:0`、
 * `anthropic.claude-…-v1:0`），provider id 也来自用户/插件。不转义的朴素拼接
 * `a::b` + `c` 与 `a` + `b::c` 都会得到 `a::b::c` —— 两个不同模型共用一个
 * 设置槽位，直接违反「每个模型独立保存」。
 */
function escapeKeyPart(part: string): string {
  return part.replace(/[%:]/g, (c) => (c === '%' ? '%25' : '%3A'))
}

function unescapeKeyPart(part: string): string {
  return part.replace(/%(25|3A)/g, (_m, hex: string) => (hex === '25' ? '%' : ':'))
}

/**
 * 冻结的持久化 key：`${providerId}::${modelId}`，两段各自转义。
 *
 * 分隔符 `::` 绝不会出现在转义后的段内（`:` 一律 `%3A`），所以
 * `parseModelKey()` 在第一个 `::` 处切开就是唯一解 —— 不存在碰撞。
 */
export function modelKey(providerId: string, modelId: string): string {
  if (typeof providerId !== 'string' || providerId.trim() === '') {
    throw new TypeError('thinkingLevel.modelKey: providerId must be a non-empty string')
  }
  if (typeof modelId !== 'string' || modelId.trim() === '') {
    throw new TypeError('thinkingLevel.modelKey: modelId must be a non-empty string')
  }
  return `${escapeKeyPart(providerId)}${MODEL_KEY_SEPARATOR}${escapeKeyPart(modelId)}`
}

/** {@link modelKey} 的逆运算；结构不合法（缺分隔符/空段）→ `null`。 */
export function parseModelKey(key: unknown): { providerId: string; modelId: string } | null {
  if (typeof key !== 'string') return null
  const at = key.indexOf(MODEL_KEY_SEPARATOR)
  if (at <= 0) return null
  const encodedProvider = key.slice(0, at)
  const encodedModel = key.slice(at + MODEL_KEY_SEPARATOR.length)
  if (encodedModel === '') return null
  // 转义段里不允许出现裸 `%`：那说明 key 不是 modelKey() 产出的。
  if (/%(?!25|3A)/.test(encodedProvider) || /%(?!25|3A)/.test(encodedModel)) return null
  const providerId = unescapeKeyPart(encodedProvider)
  const modelId = unescapeKeyPart(encodedModel)
  if (providerId.trim() === '' || modelId.trim() === '') return null
  return { providerId, modelId }
}

// ─── 3. 模型能力（读 pi 声明的契约） ────────────────────────────────────────

/**
 * 本模块只需要 pi `Model` 的这几个字段；`Model<any>` 结构性满足它，因此宿主可以
 * 直接传 `modelRuntime.getModel(provider, id)` 的返回值（见 `resolveModel.ts`）。
 */
export type ThinkingCapabilityModel = {
  readonly id?: string
  readonly provider?: string
  readonly api?: string
} & Readonly<Partial<Pick<Model<Api>, 'reasoning' | 'thinkingLevelMap'>>>

/** pi 侧的等级词表（`off` 之外的那些都是「开着思考」的档位）。 */
export type PiThinkingLevel = Exclude<ModelThinkingLevel, 'off'>

/**
 * 交给宿主的请求补丁：**pi 的** `SimpleStreamOptions` 子集。
 *
 * 只放 pi 认识的字段（`reasoning`），宿主直接 `{ ...patch }` 进 stream/session
 * 选项即可；不做二次翻译，也不夹带产品标签。
 */
export type ThinkingRequestPatch = {
  readonly reasoning: PiThinkingLevel
}

/** 一次解析的完整结果（含证据字段，便于诊断/UI 提示）。 */
export type ThinkingResolution = {
  /** 用户请求的产品等级（已校验）。 */
  readonly requested: ThinkingLevel
  /** 实际被采纳的产品等级；`null` = 这个模型没有可用的思考档位。 */
  readonly effective: ThinkingLevel | null
  /** 实际发给 pi 的等级；`null` = 什么都不发。 */
  readonly reasoning: PiThinkingLevel | null
  /**
   * 产品等级是否被**下调**（`effective` 低于 `requested`）。
   *
   * 注意它和 `reasoning` 不是一回事：`ultra` 在只声明了 `xhigh` 的模型上会
   * 落到 pi 的 `xhigh`（pi 内部的一个「极致」档），产品等级仍然是 `ultra`，
   * 因此 `downgraded:false`；只有落到 `high` 及以下才算降级。反过来 `low`
   * 被夹到模型最低档（例如只有 `high` 的模型）属于上夹，记在 `clamped`。
   */
  readonly downgraded: boolean
  /** `requested → effective` 的调整方向；`none` = 原样命中。 */
  readonly clamped: 'none' | 'down' | 'up'
  /** 该模型自己声明的可选等级（pi 的词汇，用于诊断）。 */
  readonly supported: readonly ModelThinkingLevel[]
  /** `{ reasoning }` 或 `null`。 */
  readonly patch: ThinkingRequestPatch | null
}

/** pi 的「开着思考」的档位顺序，从低到高（**不含** `off`）。 */
const PI_LEVEL_LADDER: readonly PiThinkingLevel[] = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const)

/**
 * 产品等级 → pi 等级的**起点档**。解析以它为基准做夹取：
 *   · `low` 取模型最低可用档（向下找，绝不会比它高）；
 *   · `ultra` 取模型最高可用档（起点 `max`，向下找第一个可用档 = 最高档）；
 *   · `medium`/`high` 从起点档向下找；下方没有档位时才夹到最低可用档。
 */
const PRODUCT_TARGET: Readonly<Record<ThinkingLevel, PiThinkingLevel>> = Object.freeze({
  low: 'low',
  medium: 'medium',
  high: 'high',
  ultra: 'max',
})

/**
 * pi 的等级词表，顺序固定 —— `dist/models.js` 的 `EXTENDED_THINKING_LEVELS`
 * （`["off","minimal","low","medium","high","xhigh","max"]`）。
 */
const PI_EXTENDED_THINKING_LEVELS: readonly ModelThinkingLevel[] = Object.freeze([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const)

/**
 * 该模型能接受的等级 —— 逐字复刻 pi 的 `getSupportedThinkingLevels()`
 * （`dist/models.js:392-403`）：
 *
 * ```js
 * export function getSupportedThinkingLevels(model) {
 *     if (!model.reasoning) return ["off"];
 *     return EXTENDED_THINKING_LEVELS.filter((level) => {
 *         const mapped = model.thinkingLevelMap?.[level];
 *         if (mapped === null) return false;                      // 显式不支持
 *         if (level === "xhigh" || level === "max") return mapped !== undefined; // 必须显式声明
 *         return true;
 *     });
 * }
 * ```
 *
 * 不 import 那个函数的原因见文件头（pi-ai 是 ESM-only，main 是 CJS）；
 * 一致性由 selfcheck 对全部内置模型与**已安装的**真实函数做差分断言保证。
 *
 * 传入 `null`/`undefined`（模型不存在）时按「没有思考开关」处理。
 */
export function supportedPiThinkingLevels(
  model: ThinkingCapabilityModel | null | undefined,
): ModelThinkingLevel[] {
  if (!model?.reasoning) return ['off']
  return PI_EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/** 这个模型是否有任何「开着思考」的档位。 */
export function isThinkingSupported(model: ThinkingCapabilityModel | null | undefined): boolean {
  return supportedPiThinkingLevels(model).some((level) => level !== 'off')
}

/**
 * 核心解析：产品等级 → 该模型可选集合内的 pi 等级。
 *
 * 规则（用户口径，2026-11-11 澄清）：
 *   · 精确支持 → 原样使用（`clamped:'none'`）。
 *   · `low` → 该模型**最低**可用档（模型只支持 `high` 时就是 `high`）。
 *   · `ultra` → 该模型**最高**可用档。
 *   · `medium`/`high` → 沿 {@link PI_LEVEL_LADDER} **向下**找第一个可用档；
 *     下方一个都没有时才夹到最低可用档（上夹只发生在模型下限高于目标时）。
 *   · 只有完全没有思考能力的模型（`reasoning:false` / 未知）→ `patch:null`；
 *     有 `reasoning` 却没有任何可用正向档位（只声明 `off`）同样返回 `null`。
 *
 * `off` 是「没有推理」的状态，不是可用档位：永远不发出、也不参与夹取。
 *
 * @throws TypeError 当 `requested` 不是四个冻结等级之一（外部值必须先在边界拒绝）。
 */
export function resolveThinking(
  model: ThinkingCapabilityModel | null | undefined,
  requested: unknown,
): ThinkingResolution {
  if (!isThinkingLevel(requested)) {
    throw new TypeError(
      `thinkingLevel.resolveThinking: invalid level ${JSON.stringify(requested)} ` +
        `(expected one of ${THINKING_LEVELS.join(', ')})`,
    )
  }
  const supported = supportedPiThinkingLevels(model)
  const available = PI_LEVEL_LADDER.filter((level) => supported.includes(level))
  if (available.length === 0) {
    return {
      requested,
      effective: null,
      reasoning: null,
      downgraded: false,
      clamped: 'none',
      supported,
      patch: null,
    }
  }

  const targetIndex = PI_LEVEL_LADDER.indexOf(PRODUCT_TARGET[requested])
  let candidate: PiThinkingLevel | null = null
  for (let i = targetIndex; i >= 0; i--) {
    const level = PI_LEVEL_LADDER[i]!
    if (available.includes(level)) {
      candidate = level
      break
    }
  }
  // `low` 的语义是「该模型能用的最低档」，不是「pi 的 low」：声明了 `minimal`
  // 的模型要落到 `minimal`。`ultra` 从 `max` 向下找的第一个档就是最高档。
  if (requested === 'low') candidate = available[0]!
  // 下方一个可用档都没有（模型的下限高于目标）→ 夹到最低可用档。
  if (candidate === null) candidate = available[0]!

  const effective = productLevelOf(candidate)
  const direction = thinkingLevelRank(effective) - thinkingLevelRank(requested)
  return {
    requested,
    effective,
    reasoning: candidate,
    downgraded: direction < 0,
    clamped: direction === 0 ? 'none' : direction > 0 ? 'up' : 'down',
    supported,
    patch: { reasoning: candidate },
  }
}

/**
 * 只返回请求补丁（`{reasoning}` 或 `null`）—— 宿主接入时用这个。
 *
 * `null` 只有一种来路：该模型没有任何正向档位（`reasoning:false`、能力未知、
 * 或只声明了 `off`），宿主因此不发思考参数。有档位的模型一定会拿到一个档位。
 */
export function resolveThinkingRequest(
  model: ThinkingCapabilityModel | null | undefined,
  requested: unknown,
): ThinkingRequestPatch | null {
  return resolveThinking(model, requested).patch
}

/** pi 等级 → 产品等级（UI 回显用）：`max`/`xhigh` 属于「极致」，`minimal` 落到「低」。 */
export function productLevelOf(level: PiThinkingLevel): ThinkingLevel {
  switch (level) {
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
    case 'max':
      return 'ultra'
  }
}

/**
 * 该模型在 UI 里可以点选的等级。
 *
 * 产品契约要求每行的下拉**总是**四档（低/中/高/极致），所以：
 *   · 有思考开关的模型 → 全部四档（不支持的档位由解析器兜底：`low`/`ultra`
 *     夹到模型的最低/最高档，中间档向下，用户看得见自己选了什么）；
 *   · 没有思考开关的模型 → `[]`（控件应禁用/不显示，选它不会改变任何东西）。
 */
export function supportedUiLevels(
  model: ThinkingCapabilityModel | null | undefined,
): readonly ThinkingLevel[] {
  return isThinkingSupported(model) ? THINKING_LEVELS : []
}

/**
 * 列出一次性可渲染的行状态：每个 UI 等级「选它实际会怎样」。
 * 纯函数，UI 想预判「选极致实际是 high」时用得上（也可以不用）。
 */
export function describeThinkingOptions(
  model: ThinkingCapabilityModel | null | undefined,
): ReadonlyArray<{ level: ThinkingLevel; effective: ThinkingLevel | null; downgraded: boolean }> {
  return THINKING_LEVELS.map((level) => {
    const r = resolveThinking(model, level)
    return { level, effective: r.effective, downgraded: r.downgraded }
  })
}
