/**
 * modelRequestPolicy — 模型请求的超时预算 + pi `SettingsManager` 合并。
 *
 * 宿主（`piSession.ts`）与沙箱 seat（`sandbox/agentWorker.ts`）共用本模块，
 * 使两个 seat 的预算只有一处定义。
 *
 * ── 根因（见 docs/analysis/model-stream-idle-timeout-plan.md §0）──────────────
 * pi 出厂的 HTTP 空闲超时是 5 分钟（`http-dispatcher.js`
 * `DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000`，作为 undici 的 `bodyTimeout` +
 * `headersTimeout`）。fatiao 走 `createAgentSession({ settingsManager })`，而
 * `configureHttpDispatcher()` 只被 pi 自己的 CLI / interactive / rpc-entry / main
 * 调用 ⇒ 实际生效的是 undici 自己的默认值 300e3。慢机器（ARM Windows 1 vCPU）上两次
 * 字节之间一旦停顿 > 5 分钟，undici 就中断流，pi-ai 把错误串写成 `"terminated"`
 * （响应头之前停顿则是带 `HeadersTimeoutError` 的 `fetch failed`），再被兜底分类成
 * 「模型调用失败」。pi 的自动重试每次都撞同一堵墙，所以「有重试也救不回来」。
 *
 * ── 本模块提供的三个部件 ──────────────────────────────────────────────────
 *  1. {@link resolveModelIdleTimeoutMs} / {@link resolveModelRequestTimeoutMs}
 *     —— env 解析（纯函数）：非法/空 → 默认；`'0'` / `'disabled'` → 0（逃生口，
 *     `0` 对 undici 与 pi 都表示「不设该超时」）。
 *  2. {@link modelRequestSettings} —— 纯函数：把 provider 级**总**超时放进 pi
 *     settings 的 `retry.provider.timeoutMs`（pi-ai 会将其作为 openai 的请求
 *     `timeout`，即「总计超时」），其余键原样保留 —— 慢而持续出字的调用不会被
 *     「总时长」误砍。
 *  3. {@link installModelStreamIdleTimeout} —— 副作用：复刻 pi 的
 *     `configureHttpDispatcher`，把**空闲**预算装到 undici 全局 dispatcher。
 *     best-effort，**绝不抛**（pi/undici 不可用时不能拖垮启动）。
 *
 * 注意：不得从 pi 的深路径 import（pi 的 `exports` map 只暴露 `.` 与 `./rpc-entry`，
 * `@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js` 会
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`）。undici 在 fatiao 树内可解析（传输依赖，
 * v8.5.0），但未在 `apps/desktop/package.json` 里声明 ⇒ 动态 `import('undici')`
 * 且整个函数体 try/catch，未来依赖消失时退化成 `{ ok: false }` 而不是崩溃。
 */

/** 空闲预算（毫秒）：流上两次字节之间的最大间隔。默认 10 分钟；env 可覆盖。
 *  pi 出厂是 5 分钟（http-dispatcher DEFAULT_HTTP_IDLE_TIMEOUT_MS=300000），在慢机器上过短。 */
export const DEFAULT_MODEL_IDLE_TIMEOUT_MS = 600_000
/** 单次请求总时长上限（毫秒）：默认 30 分钟（宽松，只兜底失控请求）。 */
export const DEFAULT_MODEL_REQUEST_TIMEOUT_MS = 1_800_000
export const MODEL_IDLE_TIMEOUT_ENV = 'FATIAO_MODEL_IDLE_TIMEOUT_MS'
export const MODEL_REQUEST_TIMEOUT_ENV = 'FATIAO_MODEL_REQUEST_TIMEOUT_MS'

/** 诊断行 phase：预算装载结果。只进 `agent-diag.jsonl`，**绝不**进用户可见文案。 */
export const MODEL_IDLE_TIMEOUT_DIAG_PHASE = 'model.idle_timeout'

/**
 * 「确定性空闲超时 / 传输中断」词表。与 `agentErrors.ts` 的超时分类保持同一份定义，
 * 供 `end` 诊断行的 `timeoutSuspected` 与分类器共用，避免两处词表漂移。
 *
 * 只认**确定词**：`fetch failed` 单独出现仍可能是真的连不上（见分类器），所以不在此列。
 */
export const TIMEOUT_SUSPECT_PATTERN =
  /terminated|body timeout|headers timeout|request was aborted|socket hang up|other side/i

/** 原始错误串是否疑似上述确定性超时（diag-only；不产生任何用户文案）。 */
export function isTimeoutSuspected(message: string | null | undefined): boolean {
  return TIMEOUT_SUSPECT_PATTERN.test(message ?? '')
}

/**
 * env 解析：未设置/空白/非法/负数 → `fallback`；`'0'`/`'disabled'` → 0（不设超时）；
 * 数字字符串 → 向下取整的正整数（undici 要求整数）。
 */
function parseTimeoutEnv(raw: string | undefined, fallback: number): number {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '') return fallback
  if (trimmed.toLowerCase() === 'disabled') return 0
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/** 空闲预算（毫秒）。`env` 缺省用 `process.env`；见 {@link MODEL_IDLE_TIMEOUT_ENV}。 */
export function resolveModelIdleTimeoutMs(env?: Record<string, string | undefined>): number {
  const src = env ?? process.env
  return parseTimeoutEnv(src[MODEL_IDLE_TIMEOUT_ENV], DEFAULT_MODEL_IDLE_TIMEOUT_MS)
}

/** 单次请求总时长上限（毫秒）。`env` 缺省用 `process.env`；见 {@link MODEL_REQUEST_TIMEOUT_ENV}。 */
export function resolveModelRequestTimeoutMs(env?: Record<string, string | undefined>): number {
  const src = env ?? process.env
  return parseTimeoutEnv(src[MODEL_REQUEST_TIMEOUT_ENV], DEFAULT_MODEL_REQUEST_TIMEOUT_MS)
}

/** 把 `base` 里的 `retry` / `retry.provider` 当对象展开，非对象（null/数组/字符串）一律当空对象。 */
function asPlainObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/**
 * 供 pi `SettingsManager.inMemory` 合并用：把 provider 级**总**超时设成总预算，
 * 其余键原样保留（浅展开 `base` 与 `base.retry`，provider 也展开 —— 传入的
 * `compaction` / `shellPath` / `retry.enabled` / `retry.maxRetries` 一个都不能丢）。
 *
 * pi-ai 把 `retry.provider.timeoutMs` 作为 openai 请求的 `timeout`（总计超时），
 * 因此慢而持续在出字的调用不会被 10 分钟的总时长砍掉（空闲预算由
 * {@link installModelStreamIdleTimeout} 单独抬高）。
 */
export function modelRequestSettings(base?: {
  retry?: unknown
  [key: string]: unknown
}): Record<string, unknown> {
  const b = asPlainObject(base)
  const retry = asPlainObject(b.retry)
  return {
    ...b,
    retry: {
      ...retry,
      provider: { ...asPlainObject(retry.provider), timeoutMs: resolveModelRequestTimeoutMs() },
    },
  }
}

export interface ModelStreamIdleTimeoutInstallResult {
  ok: boolean
  budgetMs: number
  source: string
  message?: string
}

/**
 * 把空闲预算装到进程全局（复刻 pi 的 `configureHttpDispatcher`，best-effort，**绝不抛**）：
 *
 * ```js
 * undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({
 *   allowH2: false, bodyTimeout: budget, headersTimeout: budget,
 * }))
 * ```
 *
 * 随后尽力 `undici.install?.()`（让全局 `fetch` 与 dispatcher 用同一份 undici 实现，
 * 与 pi 一致；保留 HTTP 代理语义）。**预算取值链**：显式实参 > `resolveModelIdleTimeoutMs()`。
 *
 * async 且内部动态 `import('undici')`：undici 目前只是 fatiao 的传输依赖，未在
 * `apps/desktop/package.json` 声明 —— 未来若不可解析，本函数返回 `{ ok: false, ... }`。
 */
export async function installModelStreamIdleTimeout(
  timeoutMs?: number,
): Promise<ModelStreamIdleTimeoutInstallResult> {
  const explicit = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
  const budgetMs = explicit
    ? Math.max(0, Math.floor(timeoutMs as number))
    : resolveModelIdleTimeoutMs(process.env)
  const rawEnv = process.env[MODEL_IDLE_TIMEOUT_ENV]
  const source = explicit
    ? 'arg'
    : typeof rawEnv === 'string' && rawEnv.trim() !== ''
      ? `env:${MODEL_IDLE_TIMEOUT_ENV}`
      : 'default'
  try {
    const undici = await import('undici')
    undici.setGlobalDispatcher(
      new undici.EnvHttpProxyAgent({
        allowH2: false,
        bodyTimeout: budgetMs,
        headersTimeout: budgetMs,
      }),
    )
    try {
      undici.install?.()
    } catch {
      // install() 只是把 fetch/Headers/… 换成同一份 undici —— 失败不影响预算已装载。
    }
    return { ok: true, budgetMs, source }
  } catch (e) {
    return { ok: false, budgetMs, source, message: e instanceof Error ? e.message : String(e) }
  }
}
