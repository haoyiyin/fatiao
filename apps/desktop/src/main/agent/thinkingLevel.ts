/**
 * thinkingLevel — 全局「思考等级」核心（issue #84）。
 *
 * Selfcheck: `node --import tsx apps/desktop/src/main/agent/thinkingLevel.selfcheck.mjs`
 *（其中差分断言需要已安装的 `@earendil-works/pi-ai`）。
 *
 * 产品词表（**冻结**，不许扩展、不许改名，且 `off` 永远不是用户可选项）：
 *
 *   `minimal` 极低   `low` 低   `medium` 中（默认）   `high` 高
 *   `xhigh` 极高     `max` 最大   `ultra` 极致
 *
 * 这个模块只做三件事，且只做在这一个文件里：
 *
 *   1. 产品等级的严格校验（非法值拒绝，缺省值 medium）与外部 key 的转义编解码。
 *   2. 依据 **已安装的 pi-ai 声明的能力**（`model.reasoning` +
 *      `model.thinkingLevelMap`，规则逐字对齐 pi 的
 *      `getSupportedThinkingLevels()`）算出一张模型到底能接受哪些等级。
 *   3. 把产品等级解析成 pi 的 `SimpleStreamOptions.reasoning` 付费字段
 *      （`ThinkingRequestPatch`）：`minimal..max` 沿 pi 台阶向下找（精确命中优先，
 *      下方没有档位时才上夹到模型最低可用档），`ultra` 取该模型**最高**可用档；
 *      只有完全没有思考能力的模型才返回 `null`（不发任何 reasoning override）。
 *
 * 为什么必须走 pi 的字段，而不是自己拼 provider 的 wire 参数：
 *
 * `@earendil-works/pi-ai` 的 `streamSimple()` 才是唯一知道「这个 api / 这个模型
 * 该把等级写成什么」的地方（源码 `dist/api/*.js`）。本模块对外只产出
 * `{ reasoning: <pi 等级> }`，让 pi 去做 provider 翻译；绝不把产品标签当成任何
 * provider 的通用 wire 值发出去。
 *
 * 能力判定是本地镜像而不是 import pi 的函数：pi-ai 是 ESM-only，main 进程产物
 * 是 CJS，静态值导入会在启动时抛 ERR_REQUIRE_ESM。一致性由 selfcheck 对全量内置
 * 模型与已安装 pi-ai 的真实函数做差分断言保证。
 */

import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai'

// ─── 1. 冻结的产品词表 ───────────────────────────────────────────────────────

/** 产品级的思考等级。顺序即能力顺序：minimal < low < medium < high < xhigh < max < ultra。 */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

/** 冻结顺序：任何遍历/展示都必须用这个常量，不要就地新建数组。 */
export const THINKING_LEVELS: readonly ThinkingLevel[] = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const)

/** 未保存过设置时使用的等级。 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'

/** 冻结的中文标签（UI 显示用；与产品文案逐字一致）。 */
export const THINKING_LEVEL_LABELS: Readonly<Record<ThinkingLevel, string>> = Object.freeze({
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极致',
})

/** 等级序号（越大越强）；非法值返回 `-1`。 */
export function thinkingLevelRank(level: unknown): number {
  return isThinkingLevel(level) ? THINKING_LEVELS.indexOf(level) : -1
}

/** 严格类型守卫：**只有**七个冻结字符串是合法的（`off` 永远非法）。 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

/**
 * 外部取值解析：合法 → 该等级；其余一切（含 `'off'`/`undefined`/`null`/大小写变体/
 * 空白/数字/对象）→ `null`。
 */
export function parseThinkingLevel(value: unknown): ThinkingLevel | null {
  return isThinkingLevel(value) ? value : null
}

/**
 * 存储读取用的解析：**缺省**（`undefined`/`null`/空串）→ `medium`；
 * 合法 → 自身；**非法 → `null`（拒绝）**。
 */
export function thinkingLevelOrDefault(value: unknown): ThinkingLevel | null {
  if (value === undefined || value === null) return DEFAULT_THINKING_LEVEL
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_THINKING_LEVEL
  return parseThinkingLevel(value)
}

/** 产品等级的下一档（向下）；`minimal` 已是最低 → `null`。 */
export function nextLowerThinkingLevel(level: ThinkingLevel): ThinkingLevel | null {
  const rank = THINKING_LEVELS.indexOf(level)
  return rank > 0 ? THINKING_LEVELS[rank - 1]! : null
}

// ─── 2. 外部 key：`${providerId}::${modelId}`，且**无歧义** ───────────────────

/** key 的分隔符（冻结格式的一部分）。 */
export const MODEL_KEY_SEPARATOR = '::'

/** 单段转义：`%` → `%25`，`:` → `%3A`。单趟扫描，因此是**可逆**的。 */
function escapeKeyPart(part: string): string {
  return part.replace(/[%:]/g, (c) => (c === '%' ? '%25' : '%3A'))
}

function unescapeKeyPart(part: string): string {
  return part.replace(/%(25|3A)/g, (_m, hex: string) => (hex === '25' ? '%' : ':'))
}

/** 冻结的 key 编码：两段各自转义，`parseModelKey()` 可无损反解。 */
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
  if (/%(?!25|3A)/.test(encodedProvider) || /%(?!25|3A)/.test(encodedModel)) return null
  const providerId = unescapeKeyPart(encodedProvider)
  const modelId = unescapeKeyPart(encodedModel)
  if (providerId.trim() === '' || modelId.trim() === '') return null
  return { providerId, modelId }
}

// ─── 3. 模型能力（读 pi 声明的契约） ────────────────────────────────────────

/** 本模块只需要 pi `Model` 的这几个字段；`Model<any>` 结构性满足它。 */
export type ThinkingCapabilityModel = {
  readonly id?: string
  readonly provider?: string
  readonly api?: string
} & Readonly<Partial<Pick<Model<Api>, 'reasoning' | 'thinkingLevelMap'>>>

/** pi 侧的等级词表（`off` 之外的那些都是「开着思考」的档位）。 */
export type PiThinkingLevel = Exclude<ModelThinkingLevel, 'off'>

/** 交给宿主的请求补丁：**pi 的** `SimpleStreamOptions` 子集。 */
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
  /** 产品等级是否被**下调**（`effective` 低于 `requested`）。 */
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
 * 产品等级 → pi 等级的**起点档**（`ultra` 走最高可用档分支，这里是它的上限提示）。
 * 解析以 `PI_LEVEL_LADDER.indexOf(target)` 为起点向下找。
 */
const PRODUCT_TARGET: Readonly<Record<ThinkingLevel, PiThinkingLevel>> = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  ultra: 'max',
})

/** pi 的等级词表，顺序固定（`dist/models.js` 的 `EXTENDED_THINKING_LEVELS`）。 */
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
 * （`dist/models.js`）：
 *
 * ```js
 * export function getSupportedThinkingLevels(model) {
 *     if (!model.reasoning) return ["off"];
 *     return EXTENDED_THINKING_LEVELS.filter((level) => {
 *         const mapped = model.thinkingLevelMap?.[level];
 *         if (mapped === null) return false;
 *         if (level === "xhigh" || level === "max") return mapped !== undefined;
 *         return true;
 *     });
 * }
 * ```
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
 * 规则（issue #84）：
 *   · `minimal..max`：沿 {@link PI_LEVEL_LADDER} 从目标档**向下**找第一个可用档；
 *     精确命中优先；下方一个都没有（模型下限高于目标）才上夹到最低可用档。
 *   · `ultra`：取该模型**最高**可用正向档位（`available[available.length - 1]`）。
 *   · 只有完全没有思考能力的模型（`reasoning:false` / 未知）→ `patch:null`；
 *     有 `reasoning` 却没有任何可用正向档位（只声明 `off`）同样返回 `null`。
 *   · `off` 是「没有推理」的状态，不是可用档位：永远不发出、也不参与夹取。
 *
 * `effective` 恒为合法产品等级：当请求 `ultra` 且模型最高档是 `max` 时回显 `ultra`
 * （未降级）；否则回显实际命中的 pi 档位并据此计算 `downgraded` / `clamped`。
 *
 * @throws TypeError 当 `requested` 不是七个冻结等级之一（外部值必须先在边界拒绝）。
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
  if (!model?.reasoning || available.length === 0) {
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

  let candidate: PiThinkingLevel | null = null
  if (requested === 'ultra') {
    // ultra = 该模型能用的最高正向档位。
    candidate = available[available.length - 1]!
  } else {
    const targetIndex = PI_LEVEL_LADDER.indexOf(PRODUCT_TARGET[requested])
    for (let i = targetIndex; i >= 0; i--) {
      const level = PI_LEVEL_LADDER[i]!
      if (available.includes(level)) {
        candidate = level
        break
      }
    }
    // 下方一个可用档都没有（模型的下限高于目标）→ 夹到最低可用档。
    if (candidate === null) candidate = available[0]!
  }

  const effective: ThinkingLevel =
    requested === 'ultra' && candidate === 'max' ? 'ultra' : productLevelOf(candidate)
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
 * 或只声明了 `off`），宿主因此不发思考参数。
 */
export function resolveThinkingRequest(
  model: ThinkingCapabilityModel | null | undefined,
  requested: unknown,
): ThinkingRequestPatch | null {
  return resolveThinking(model, requested).patch
}

/** pi 等级 → 产品等级：七个 pi 正向档位与产品档位一一对应（恒等映射）。 */
export function productLevelOf(level: PiThinkingLevel): ThinkingLevel {
  switch (level) {
    case 'minimal':
      return 'minimal'
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
      return 'xhigh'
    case 'max':
      return 'max'
  }
}

/**
 * 该模型在 UI 里可以点选的等级。
 *   · 有思考开关的模型 → 全部七档；
 *   · 没有思考开关的模型 → `[]`（控件应禁用/不显示）。
 */
export function supportedUiLevels(
  model: ThinkingCapabilityModel | null | undefined,
): readonly ThinkingLevel[] {
  return isThinkingSupported(model) ? THINKING_LEVELS : []
}

/** 列出一次性可渲染的行状态：每个 UI 等级「选它实际会怎样」。 */
export function describeThinkingOptions(
  model: ThinkingCapabilityModel | null | undefined,
): ReadonlyArray<{ level: ThinkingLevel; effective: ThinkingLevel | null; downgraded: boolean }> {
  return THINKING_LEVELS.map((level) => {
    const r = resolveThinking(model, level)
    return { level, effective: r.effective, downgraded: r.downgraded }
  })
}
