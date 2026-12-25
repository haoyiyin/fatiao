/** Classify model/agent failures for UI (no secrets). */

export type AgentErrorCode =
  | 'E_NO_CREDENTIALS'
  | 'E_MODEL_NOT_FOUND'
  | 'E_CHATGPT_DOWNGRADED'
  | 'E_NO_RESPONSE'
  | 'E_MODEL_AUTH'
  | 'E_MODEL_RATE'
  | 'E_MODEL_BALANCE'
  | 'E_MODEL_DAILY_LIMIT'
  | 'E_MODEL_UNAVAILABLE'
  | 'E_MODEL_NETWORK'
  | 'E_MODEL_ERROR'
  | 'E_CONTEXT_OVERFLOW'
  | 'E_SANDBOX_UNAVAILABLE'
  | 'E_SANDBOX_WRITE_DENIED'
  | 'E_CANCELLED'

const FRIENDLY_ZH: Record<AgentErrorCode, string> = {
  E_NO_CREDENTIALS:
    '未配置模型密钥。请到「设置 → 模型」登录，或为自定义模型填写密钥后重试。',
  E_MODEL_NOT_FOUND: '找不到所选模型。请在设置中检查模型配置，或换一个模型。',
  E_CHATGPT_DOWNGRADED: '当前 ChatGPT 账号处于降智状态，已暂停共享与本地使用。请切换其他模型，或前往「设置 → 模型」重新检测。',
  E_NO_RESPONSE: '模型无响应。请检查网络与模型配置后重试。',
  E_MODEL_AUTH: '模型鉴权失败。请检查 API Key 是否有效，或重新登录提供商。',
  E_MODEL_RATE: '模型请求过于频繁。请稍后再试。',
  // 上游额度耗尽（账号余额/credit 不够），不是限流、也不是超时：用户该做的是充值
  // 或换模型。以前这类错误落到 E_MODEL_ERROR（「模型响应超时或调用失败」），把人
  // 引向网络/模型方向（QA15 R2：`400 You have insufficient credits`）。
  E_MODEL_BALANCE: '模型额度不足（上游返回余额不足）。请充值或更换模型。',
  // 单模型每日 token 额度耗尽（上游 `E_DAILY_MODEL_TOKEN_LIMIT` / `daily token
  // limit reached`）：不是瞬时限流，原地重试无用，次日才重置，应换模型。
  E_MODEL_DAILY_LIMIT: '当前模型今日用量已达上限（次日重置）。请切换其他模型后重试。',
  // 上游暂时没有可用供给（`503 E_CAPACITY_UNAVAILABLE` / `E_PRICING_UNAVAILABLE` /
  // `provider_temporarily_unavailable` / `no eligible provider capacity`）：既不是额度
  // 用尽（充值无用），也不是限流，更不是超时。以前这类 503 落到 E_MODEL_ERROR
  // （「模型响应超时或调用失败」），把人引向网络/密钥方向。
  E_MODEL_UNAVAILABLE: '当前模型暂无可用供给。请切换到其他模型，或稍后重试。',
  E_MODEL_NETWORK: '无法连接模型服务。请检查网络后重试。',
  E_MODEL_ERROR: '模型响应超时或调用失败。请稍后重试；若持续失败，可在「设置 → 模型」更换模型。',
  // Sandboxed worker died before it produced a single frame for this run (see
  // the `sandbox.exit` diag line for the exit code / stderr tail). This is NOT
  // a model failure, so it must never borrow the E_MODEL_ERROR copy.
  E_SANDBOX_UNAVAILABLE:
    '沙箱启动失败，本轮已停止。可在「设置 → 通用 → 沙箱模式」关闭后重试。',
  // Windows: the sandboxed worker runs under a Low-integrity token. When the
  // session/transcript directory carries no Low mandatory label, pi's FIRST
  // transcript flush inside `session.prompt()` is denied by the OS
  // (EPERM/EACCES on `open '…\transcripts\<ts>.jsonl'`, errno -4048) — BEFORE any
  // HTTP request. This is a sandbox write denial, so it must never borrow the
  // E_MODEL_ERROR copy (which sent users chasing the model/network).
  E_SANDBOX_WRITE_DENIED:
    '沙箱无法写入会话目录，本轮已停止。可在「设置 → 通用 → 沙箱模式」关闭后重试。',
  // pi 的 overflow 恢复耗尽（compaction_end.errorMessage）以前指向「减少输入 / 换更
  // 大窗口的模型」——对小白是纯技术术语。定版：超窗已被「发送前静默瘦身 + 一次更激进
  // 的自动重试」接管（见 contextSlim.ts），所以终态文案必须是**中性的、不含任何术语**
  // 的收尾句，让用户知道「已经自动救过一次，仍未成功」即可。
  E_CONTEXT_OVERFLOW:
    '本轮内容较多，已自动精简后重试，仍未成功。',
  E_CANCELLED: '已取消',
}

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox early-death evidence (issue #89)
// ─────────────────────────────────────────────────────────────────────────────
// The sandboxed worker host records a `sandbox.exit` diag line on process exit
// and on stdout close. When the worker dies BEFORE producing its first frame
// for the current run, that evidence — never the message text — decides the
// classification: E_SANDBOX_UNAVAILABLE, not the generic E_MODEL_ERROR.
// ─────────────────────────────────────────────────────────────────────────────

/** Diag phase for a sandboxed-worker death (agent-diag.jsonl). */
export const SANDBOX_EXIT_DIAG_PHASE = 'sandbox.exit'
/** Last N stderr lines kept in the exit diag record. */
export const SANDBOX_STDERR_TAIL_LINES = 20
/** Hard per-line cap for the stderr tail (ring buffer already caps bytes). */
export const SANDBOX_STDERR_TAIL_LINE_CAP = 500

/** Raw evidence of a sandboxed-worker death. */
export interface SandboxExitEvidence {
  pid?: number
  code: number | null
  signal: string | null
  stderrTail?: string[]
  /** Which host event produced the record. */
  source?: 'exit' | 'stdout-close'
}

/**
 * Pure builder for the `sandbox.exit` diag record (unit-tested in
 * workerExit.selfcheck.mjs). Keeps the shape stable across the exit and
 * stdout-close paths.
 */
export function buildSandboxExitDiag(
  evidence: SandboxExitEvidence,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const stderrTail = (evidence.stderrTail ?? [])
    .slice(-SANDBOX_STDERR_TAIL_LINES)
    .map((line) => line.slice(0, SANDBOX_STDERR_TAIL_LINE_CAP))
  return {
    phase: SANDBOX_EXIT_DIAG_PHASE,
    pid: evidence.pid,
    code: evidence.code,
    signal: evidence.signal,
    source: evidence.source ?? 'exit',
    stderrTail,
    ...extra,
  }
}

/**
 * Structured evidence that the *last* run failed. Callers pass it explicitly;
 * classification never infers it from raw text.
 */
export interface AgentErrorEvidence {
  /**
   * The sandboxed-worker host observed the worker die before its first frame
   * for this run (see workerHost.ts `gotFirstFrame`).
   */
  sandboxDiedBeforeFirstFrame?: boolean
  sandboxExit?: SandboxExitEvidence
}

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox write-denied (issue #89)
// ─────────────────────────────────────────────────────────────────────────────
// The sandboxed worker runs under a Low-integrity Windows token. When the
// session/transcript directory carries no Low mandatory label, the very first
// transcript flush inside `session.prompt()` is denied by the OS and Node throws
//   EPERM / EACCES : operation not permitted, open '…\transcripts\<ts>.jsonl'
// with `syscall:'open'` (errno -4048). It fires BEFORE any HTTP request, so the
// generic E_MODEL_ERROR copy ("模型响应超时或调用失败") is pure misdirection.
// ─────────────────────────────────────────────────────────────────────────────

/** Node fs errno codes that mean "the sandbox blocked the write". */
export const SANDBOX_WRITE_DENIED_CODES = new Set(['EPERM', 'EACCES', 'EROFS'])
/** Node fs syscalls a session/transcript write goes through (chmod etc. excluded). */
export const SANDBOX_WRITE_DENIED_SYSCALLS = new Set([
  'open',
  'write',
  'writeFileSync',
  'appendFileSync',
  'mkdir',
  'rename',
  'unlink',
])

/** A Node fs error (or the Error carrying it) as classifyAgentError receives it. */
export interface NodeFsPermissionErrorLike {
  code?: unknown
  syscall?: unknown
  message?: unknown
}

/**
 * True when a failure is the sandbox denying a session-dir write. Accepts either
 * the Node error OBJECT (structured `code` + `syscall`) or the raw message string
 * (Node prints «EPERM: operation not permitted, open '…\transcripts\x.jsonl'»).
 * The message form needs BOTH a permission token and a write/path token, so an
 * error that merely contains "openai" cannot be mistaken for it.
 */
export function isSandboxWriteDenied(
  raw: string | NodeFsPermissionErrorLike | undefined | null,
): boolean {
  if (raw && typeof raw === 'object') {
    const code = String(raw.code ?? '')
    const syscall = String(raw.syscall ?? '')
    if (SANDBOX_WRITE_DENIED_CODES.has(code) && SANDBOX_WRITE_DENIED_SYSCALLS.has(syscall)) {
      return true
    }
  }
  const msg = typeof raw === 'string' ? raw : String(raw?.message ?? '')
  return (
    /EPERM|EACCES|operation not permitted|permission denied/i.test(msg) &&
    /open|write|transcripts|\.jsonl/i.test(msg)
  )
}

export function classifyAgentError(
  raw: string | NodeFsPermissionErrorLike | undefined | null,
  evidence?: AgentErrorEvidence,
): {
  code: AgentErrorCode
  message: string
} {
  const msg = (typeof raw === 'string' ? raw : String(raw?.message ?? '')).trim()
  // Evidence FIRST: a sandboxed worker that died before its first run frame is
  // a sandbox failure no matter what wording the transport error carried.
  if (evidence?.sandboxDiedBeforeFirstFrame) {
    return { code: 'E_SANDBOX_UNAVAILABLE', message: FRIENDLY_ZH.E_SANDBOX_UNAVAILABLE }
  }
  // Sandbox write denial (issue #89): a Node fs permission error on a session
  // write is the sandbox blocking the transcript, not a model/network failure.
  if (isSandboxWriteDenied(raw)) {
    return { code: 'E_SANDBOX_WRITE_DENIED', message: FRIENDLY_ZH.E_SANDBOX_WRITE_DENIED }
  }
  // fsJail raw denial: `E_SANDBOX_DENIED: write outside sandbox roots: <path>`.
  // The structured EPERM/EACCES form above misses it (its code is a custom
  // string, not an errno), so without this branch a jail denial fell through to
  // the catch-all E_MODEL_ERROR copy — the user saw "模型响应超时..." for what
  // was really the sandbox blocking a write (MAC-AGENT-1).
  if (/E_SANDBOX_DENIED/.test(msg)) {
    return { code: 'E_SANDBOX_WRITE_DENIED', message: FRIENDLY_ZH.E_SANDBOX_WRITE_DENIED }
  }
  if (!msg || msg === 'cancelled') {
    return { code: 'E_CANCELLED', message: FRIENDLY_ZH.E_CANCELLED }
  }
  if (/No credentials/i.test(msg) || /未配置.*密钥|无凭据/.test(msg)) {
    return { code: 'E_NO_CREDENTIALS', message: FRIENDLY_ZH.E_NO_CREDENTIALS }
  }
  if (/not found in pi registry/i.test(msg) || /找不到.*模型/.test(msg)) {
    return { code: 'E_MODEL_NOT_FOUND', message: FRIENDLY_ZH.E_MODEL_NOT_FOUND }
  }
  if (/E_CHATGPT_DOWNGRADED/i.test(msg)) {
    return { code: 'E_CHATGPT_DOWNGRADED', message: FRIENDLY_ZH.E_CHATGPT_DOWNGRADED }
  }
  // Host JSONL response timeouts are transport/start misses, never a bad key:
  // probe-* = spawn/handshake miss; prompt/setmodel = slow ACK. Never 密钥 copy.
  if (/pi rpc: no response/i.test(msg)) {
    return { code: 'E_NO_RESPONSE', message: FRIENDLY_ZH.E_NO_RESPONSE }
  }
  if (/模型无响应|no response/i.test(msg)) {
    return { code: 'E_NO_RESPONSE', message: FRIENDLY_ZH.E_NO_RESPONSE }
  }
  // Context overflow (issue #13 ②): pi's overflow-recovery failure text —
  // `Context overflow recovery failed[ after one compact-and-retry attempt].
  // Try reducing context or switching to a larger-context model.` — and the raw
  // provider wording (`maximum context length`, `context window exceeded`, …)
  // are actionable; the generic E_MODEL_ERROR copy ("check your key") is not.
  // Matched BEFORE rate/auth: the wording never carries 429/401, but keeping it
  // first makes the intent explicit.
  if (/context overflow|overflow recovery|larger-context|maximum context|context (length|window)|reduce.{0,12}context|too many tokens/i.test(msg)) {
    return { code: 'E_CONTEXT_OVERFLOW', message: FRIENDLY_ZH.E_CONTEXT_OVERFLOW }
  }
  // Rate-limit BEFORE auth: gateways often wrap an upstream 429 in an outer 401
  // (e.g. `401: {"message":"[codex/gpt-5.6-luna] [429]: The usage limit has
  // been reached (reset after 18m)"}`), and an inner 402 Insufficient Balance is
  // quota/upstream too — not the user's key. Matching auth first misreported
  // every wrapped limit as 模型鉴权失败.
  if (
    /\b429\b|rate.?limit|too many requests|usage limit|quota|\b402\b|insufficient.{0,20}balance|insufficient.{0,20}credit|余额不足|配额|credits? (have )?(been )?exhausted|out of credits/i.test(
      msg,
    )
  ) {
    // Distinguish upstream balance exhaustion from transient rate limiting.
    // `insufficient credits` (the bundled key's `400 … Please purchase more
    // credits`) and `credits exhausted` / `out of credits` are the same account
    // quota failure as 402 / 余额不足 — they must NOT borrow the timeout copy.
    if (
      /insufficient.{0,20}balance|insufficient.{0,20}credit|E_INSUFFICIENT_CREDITS|\b402\b|余额不足|credits? (have )?(been )?exhausted|out of credits/i.test(
        msg,
      )
    ) {
      return {
        code: 'E_MODEL_BALANCE',
        message: FRIENDLY_ZH.E_MODEL_BALANCE,
      }
    }
    if (/E_DAILY_MODEL_TOKEN_LIMIT|daily\s+token\s+limit/i.test(msg)) {
      return { code: 'E_MODEL_DAILY_LIMIT', message: FRIENDLY_ZH.E_MODEL_DAILY_LIMIT }
    }
    return { code: 'E_MODEL_RATE', message: FRIENDLY_ZH.E_MODEL_RATE }
  }
  // Upstream has no supply for this model right now (`503 E_CAPACITY_UNAVAILABLE`,
  // `503 E_PRICING_UNAVAILABLE`, `provider_temporarily_unavailable`,
  // `no eligible provider capacity`, `no active price for this model`). Matched
  // after the balance/rate rules (a wrapped 402/429 keeps its own copy) and
  // BEFORE auth/network/timeout: none of these words carry 401/403, but the
  // envelope can, and the fall-through copy (「模型响应超时或调用失败」) sends the
  // user after their network for what is really a temporary supply shortage.
  if (
    /E_CAPACITY_UNAVAILABLE|E_PRICING_UNAVAILABLE|provider_temporarily_unavailable|no eligible provider capacity|no active price for this model|当前模型暂无可用供给/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_UNAVAILABLE', message: FRIENDLY_ZH.E_MODEL_UNAVAILABLE }
  }
  if (
    /\b401\b|\b403\b|Unauthorized|invalid.?api.?key|Incorrect API key|authentication|鉴权失败/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_AUTH', message: FRIENDLY_ZH.E_MODEL_AUTH }
  }
  // Explicit connect/DNS failures outrank the idle-timeout family: a turn's
  // errorMessage accumulates EVERY provider error, so the transcript can carry
  // both a transport drop and a stream stall (issue #135: the three-line
  // "Connection error.\nConnection error.\nterminated" used to match the timeout
  // family first and report 「模型响应超时或调用失败」). Only phrases that name a
  // connect/DNS failure move up here — a bare stall, `socket hang up` and the
  // generic `fetch failed` stay with the timeout family below, because undici
  // reports a stalled handshake as `fetch failed (cause: HeadersTimeoutError)`.
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONN|EAI_AGAIN|getaddr|Connection error|connection (failed|refused|reset|closed)|DNS|无法连接/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_NETWORK', message: FRIENDLY_ZH.E_MODEL_NETWORK }
  }
  // Client/transport idle timeout — a slow or starved machine, NOT a bad key and
  // NOT a DNS/connect failure. undici surfaces a stalled stream as
  // `terminated`/`BodyTimeoutError`; pi-ai folds it into the bare string
  // `terminated`. None of these may fall through to the catch-all copy.
  if (
    /terminated|body timeout|headers timeout|request was aborted|socket hang up|other side closed|stream ended without finish_reason/i.test(msg) ||
    (/timeout|timed out/i.test(msg))
  ) {
    return { code: 'E_MODEL_ERROR', message: FRIENDLY_ZH.E_MODEL_ERROR }
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONN|EAI_AGAIN|ETIMEDOUT|fetch failed|getaddr|Connection error|connection (failed|refused|reset|timed|closed)|timed out|DNS|无法连接/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_NETWORK', message: FRIENDLY_ZH.E_MODEL_NETWORK }
  }
  if (/模型调用失败/i.test(msg)) {
    return { code: 'E_MODEL_ERROR', message: FRIENDLY_ZH.E_MODEL_ERROR }
  }
  // Unknown raw — still friendly, never dump stack-looking text to UI path
  return { code: 'E_MODEL_ERROR', message: FRIENDLY_ZH.E_MODEL_ERROR }
}

// ─────────────────────────────────────────────────────────────────────────────
// Context-stuck signal (issue #13 ③) — DIAG ONLY
//
// pi 的自动压缩按 `keepRecentTokens` 找「可丢弃的历史」切点：单条超大消息把上下文
// 顶到 ≥100% 时，待丢弃历史可能全落进保留窗口 → `prepareCompaction` 返回 undefined
// → 本轮**根本不触发压缩**，仪表长期 >100%。这个状态以前会弹一段用户可见提示
// （「请新开会话或改用更大上下文窗口的模型」）——对小白是纯技术术语，已按产品定版
// 删除：发送前瘦身（`contextSlim.ts`）会静默把这一轮压进窗口，因此这里只留下
// **排障用**的诊断信号（agent-diag.jsonl，phase `CONTEXT_STUCK_DIAG_PHASE`）。
//
// 这两个纯函数仍是「该不该记录」的唯一判定，inproc（piSession.ts）与沙箱
// （agentWorker.ts）两个 seat 共用；放在这里是因为本模块已被两个 seat 导入且无
// electron/pi 依赖。
// ─────────────────────────────────────────────────────────────────────────────

/** 诊断日志里的 phase（内部排障用，绝不进入用户可见文案）。 */
export const CONTEXT_STUCK_DIAG_PHASE = 'context.stuck'

/** 传输层自动重试的诊断 phase（issue #135：重试发生过但外部看不见）。 */
export const MODEL_RETRY_DIAG_PHASE = 'model.retry'

/**
 * 一次 `auto_retry_start` 的 diag 行。
 *
 * 这条行的**唯一**生产者，inproc（piSession）与沙箱（agentWorker）两个 seat 都调它，
 * e2e harness 也用同一份实现断言「生产代码会不会写这条」——各自拼一份 JSON 的写法会
 * 让断言只覆盖到 harness 自己（自证），生产分支改坏了也照样绿。
 */
export function modelRetryDiagRow(
  event: { attempt: number; maxAttempts: number; delayMs: number; errorMessage?: string | null },
  run: { sessionId: string; runId: string },
): Record<string, unknown> {
  const raw = event.errorMessage ?? ''
  return {
    phase: MODEL_RETRY_DIAG_PHASE,
    sessionId: run.sessionId,
    runId: run.runId,
    ts: Date.now(),
    attempt: event.attempt,
    maxAttempts: event.maxAttempts,
    delayMs: event.delayMs,
    errorCode: classifyAgentError(raw).code,
    errorMessageRaw: raw,
  }
}

/** 这两个 seat 只用到 gauge 的这三个字段（Structural，避免反向 import contextUsage）。 */
export interface ContextStuckUsage {
  tokens: number | null
  contextWindow: number
  percent: number | null
}

/** ≥100% = 上下文已不装进模型窗口。 */
export const CONTEXT_STUCK_PERCENT = 100

/** 记录的**分档**粒度：50% 一档 → 只有跨档（状态变化）才再记一条，不刷日志。 */
export const CONTEXT_STUCK_BUCKET_PERCENT = 50

/** gauge 百分比；`percent` 缺失时用 tokens/window 兜底，未知返回 null。 */
function contextUsagePercent(usage: ContextStuckUsage | null | undefined): number | null {
  if (!usage) return null
  if (typeof usage.percent === 'number' && Number.isFinite(usage.percent)) return usage.percent
  if (typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.contextWindow > 0) {
    return (usage.tokens / usage.contextWindow) * 100
  }
  return null
}

/**
 * 当前上下文所属的「超窗档」（每 {@link CONTEXT_STUCK_BUCKET_PERCENT} 一档），
 * 未超窗或未知 → null。调用方把上一次**记录**的档位存起来即可实现「跨档才记一次」；
 * 回到 <100%（null）时应清除记录，让下一次超窗重新记录。
 */
export function contextStuckWarnBucket(usage: ContextStuckUsage | null | undefined): number | null {
  const percent = contextUsagePercent(usage)
  if (percent === null || percent < CONTEXT_STUCK_PERCENT) return null
  return Math.floor(percent / CONTEXT_STUCK_BUCKET_PERCENT)
}

/**
 * 本轮 run 结束（且**成功**）时是否该记一条「上下文超窗且本轮未压缩」的**诊断**：
 *  - 本轮发生过压缩（`compactedThisRun`）→ 不记（压缩机制在工作）；
 *  - 用量 <100% 或不可知 → 不记；
 *  - 同会话同一档位已记过（`lastWarnedBucket`）→ 不记，避免每轮刷日志。
 *
 * 返回 true 的调用方只写 `CONTEXT_STUCK_DIAG_PHASE` 诊断行，**不得**产生任何用户可见
 * 文案（产品定版：小白看不到「上下文窗口」这类术语）。
 */
export function shouldWarnContextStuck(
  usage: ContextStuckUsage | null | undefined,
  compactedThisRun: boolean,
  lastWarnedBucket?: number,
): boolean {
  if (compactedThisRun) return false
  const bucket = contextStuckWarnBucket(usage)
  if (bucket === null) return false
  return bucket !== lastWarnedBucket
}
