/**
 * approvals.ts — 审批审计落盘 + 回读（lane B1，spec §2.5 / §4 B1.1）。
 *
 * 为什么需要它：审批结论发生在主进程的 `agent/toolApproval.ts` 网关里，活动页要
 * 展示「审批记录」（§0.4）就必须把它留在磁盘上。本模块只做一件事：把每一次决策
 * 落成 `<dataRoot>/logs/approvals.jsonl` 的一行 JSON，再原样读回来。
 *
 * 三条硬约束（§2.5，逐条都有自检盯着）：
 *  1. **字段严格白名单**（pick 写法）：只落 ts / toolName / allow / source /
 *     reason / target? / callerSlug? / approvals? / sessionId? / runId?。args、
 *     goal、密钥一概不落 —— args 里可能带绝对路径和 token，落盘等于把它们写进
 *     用户目录的明文。
 *     `target` 是 lane D 加的唯一新字段：**派生**出来的人话目标（toolApproval.ts
 *     的 deriveApprovalTarget），不是原始 args。这里读写两侧都再过一遍
 *     `sanitizeAuditTarget`（脱敏 / 只留 basename / ≤80 字符），手工往 jsonl 里
 *     塞一条带绝对路径的 target 也读不出来。
 *     `callerSlug` / `approvals` 是 wave3 #228 B1 加的两个字段：前者的意义是
 *     「这一行是哪个包干的」（见 toolApproval.ts 的 ApprovalRunContext.callerSlug），
 *     后者是那次 run 的审批模式（auto / skip）。两者都只有**跑起来的 run 上下文
 *     真的存在**时才写（见 toolApproval.ts 的 approvalAuditContextForRun）——
 *     没有上下文的 run 其 mode 是不可知的，写个默认 'auto' 就是假话。这里读侧
 *     同样只接受形状合法的值：手工塞进盘里的 `callerSlug: {…}` / 路径 / 随便一个
 *     `approvals: 'yolo'` 都读不出来。
 *  2. **写盘失败/目录不可写一律吞掉**：审计是旁路，绝不允许影响一次工具调用。
 *  3. **体积有上限**：追加前若文件 > 4 MiB，先把最后 1000 行重写回去，再追加；
 *     读取侧只读最后 200 行（最新在前，坏行跳过）。
 *
 * 只依赖 node 的 fs/path（不 import electron）：`approvals.selfcheck.mjs` 要能在
 * 纯 node 里直接跑。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

/** 一行审批审计（§2.3 的 ApprovalRow；落盘与回读共用同一个形状）。 */
export interface ApprovalAuditRow {
  ts: number
  toolName: string
  allow: boolean
  source: string
  reason: string
  /**
   * §4 Lane D：派生的人话目标（basename / 命令首 token / host / 工具名），
   * 已脱敏、已去掉路径、≤80 字符。拿不到就**不写这个键**（不落空串占位）。
   */
  target?: string
  /**
   * §4 B1（wave3 #228）：启动这次 run 的包 slug（`agentRun` 的 callerSlug）。
   * 「proactive 包对 Y 做了 X」这一问只靠 approvals.jsonl 就能答，不用去读包自己的日志。
   * 拿不到（不是字符串 / 形状不像 slug）就**不写这个键**。
   */
  callerSlug?: string
  /**
   * §4 B1：那次 run 的审批模式。`skip` 行以前只有 `source: 'yolo'`（准确，但不等于
   * 「调用方选择了跳过」）。只有 run 上下文存在时才写；模式未知就不写。
   */
  approvals?: ApprovalMode
  sessionId?: string
  runId?: string
}

/** §2.3：回读最多 200 条，最新在前。 */
export const APPROVALS_MAX_ROWS = 200
/** §4 B1.1：reason 截到 400 字符。 */
export const APPROVALS_REASON_MAX_CHARS = 400
/** §4 Lane D：target 截到 80 字符（人话目标，一行放得下）。 */
export const APPROVALS_TARGET_MAX_CHARS = 80
/** §4 B1：callerSlug 截到 64 字符（pack slug 是 `[a-z0-9-]`，真实值远短于此）。 */
export const APPROVALS_CALLER_SLUG_MAX_CHARS = 64
/** §4 B1：审批模式的两个值，与 toolApproval.ts#ApprovalRunContext.approvals 同源。 */
export const APPROVALS_MODES = ['auto', 'skip'] as const
export type ApprovalMode = (typeof APPROVALS_MODES)[number]
/** slug 形状：字母数字开头，只含字母数字 / `.` / `_` / `-`（不是路径，不是对象）。 */
const CALLER_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i
/** §4 Lane D：命中即整段脱敏成 `***`（token / key / secret / password / bearer）。 */
const SECRET_TARGET_RE = /(token|key|secret|password|bearer)/i

const LOGS_DIR = 'logs'
const LOGS_FILE = 'approvals.jsonl'
/** §2.5 体积上限：超过它先截到 KEEP_LINES 行再追加。 */
const MAX_FILE_BYTES = 4 * 1024 * 1024
const KEEP_LINES = 1000
/** 尾读窗口起点：一行 ≤ ~0.5KB，200 行远小于这个窗口；不够会自动扩窗重读。 */
const TAIL_WINDOW_BYTES = 256 * 1024

/** 审计文件的绝对路径（<dataRoot>/logs/approvals.jsonl，与 agentDiag 同目录）。 */
export function approvalsFilePath(dataRoot: string): string {
  return join(dataRoot, LOGS_DIR, LOGS_FILE)
}

/**
 * `pick` 的入参写成 `unknown`：调用侧给的对象可能比白名单多一堆键（args / goal /
 * apiKey / 顺手传的对象字面量），逐键筛之前不想跟「有没有索引签名」较劲。
 */

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 截断（按码元数，不是字节数；400 字符是文案长度约定）。 */
function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/**
 * target 的唯一净化点（写侧 + 读侧都过）：
 *  1. 只接受字符串；压平空白（一行一条 JSONL）；
 *  2. **只留 basename** —— 绝对路径 / 相对路径的目录部分一律丢掉；
 *  3. 命中 SECRET_TARGET_RE ⇒ 整段 `***`；
 *  4. 截到 80 字符。
 * 空串表示「没有可用目标」，调用侧不写这个键。
 */
export function sanitizeAuditTarget(input: unknown): string {
  if (typeof input !== 'string') return ''
  const flat = input.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  // 全是分隔符（`/`、`\\`）⇒ 没有 basename，当作「没有可用目标」。
  const parts = flat.split(/[\\/]/).filter((p) => p !== '')
  const leaf = parts.length > 0 ? parts[parts.length - 1] : ''
  if (!leaf) return ''
  if (SECRET_TARGET_RE.test(leaf)) return '***'
  return clip(leaf, APPROVALS_TARGET_MAX_CHARS)
}

/**
 * callerSlug 的唯一净化点（写侧 + 读侧都过）：只接受形状像 slug 的字符串，压掉
 * 首尾空白，截到 64 字符。空串 = 「没有可用的 caller」，调用侧据此不落这个键。
 * 故意不接受路径（`/Users/x` 里没有合法首字符以外的 `/`）和任何非字符串，这样
 * 手工往 jsonl 里塞一个 callerSlug 形状的垃圾字段也读不出来。
 */
export function sanitizeAuditCallerSlug(input: unknown): string {
  if (typeof input !== 'string') return ''
  const flat = input.trim()
  if (!flat || !CALLER_SLUG_RE.test(flat)) return ''
  return clip(flat, APPROVALS_CALLER_SLUG_MAX_CHARS)
}

/**
 * 严格白名单：只有这些键能落盘，其它（args / goal / apiKey / token / 任意顺手字段）
 * 一概丢弃。读取侧也过一遍 pick，所以手工往 jsonl 里塞 args 也不会被读出来。
 */
function pick(input: unknown): ApprovalAuditRow {
  const row = (input ?? {}) as Partial<ApprovalAuditRow>
  const out: ApprovalAuditRow = {
    ts: typeof row.ts === 'number' && Number.isFinite(row.ts) ? row.ts : Date.now(),
    toolName: asText(row.toolName),
    allow: row.allow === true,
    source: asText(row.source),
    reason: clip(asText(row.reason), APPROVALS_REASON_MAX_CHARS),
  }
  // target 走派生字段的净化（不是原始 args）：读侧也要过，手工塞进盘里的
  // `/Users/x/.ssh/id_rsa` 不会被当成 target 读出来。
  const target = sanitizeAuditTarget((row as { target?: unknown }).target)
  if (target) out.target = target
  const sessionId = asText(row.sessionId)
  if (sessionId) out.sessionId = sessionId
  const runId = asText(row.runId)
  if (runId) out.runId = runId
  // callerSlug 走 slug 形状判定（读侧也过）：手工塞进盘里的对象 / 路径读不出来。
  const callerSlug = sanitizeAuditCallerSlug((row as { callerSlug?: unknown }).callerSlug)
  if (callerSlug) out.callerSlug = callerSlug
  // approvals 只认两个值（APPROVALS_MODES 是唯一来源），别的（'yolo'、true、数组…）
  // 一律不落这个键。
  const approvals = (row as { approvals?: unknown }).approvals
  if (typeof approvals === 'string' && (APPROVALS_MODES as readonly string[]).includes(approvals)) {
    out.approvals = approvals as ApprovalMode
  }
  return out
}

/**
 * 追加一行审批审计。**永不抛**：目录不可写、磁盘满、权限问题全部吞掉（§2.5）。
 * 先截断再追加，保证「截断后总行数 ≤ 1000 + 本次这一行」。
 */
export function appendApprovalAudit(dataRoot: string, row: ApprovalAuditRow): void {
  try {
    const dir = join(dataRoot, LOGS_DIR)
    const file = approvalsFilePath(dataRoot)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    truncateIfNeeded(file)
    appendFileSync(file, JSON.stringify(pick(row)) + '\n', 'utf8')
  } catch {
    // 审计写盘失败不许冒泡到工具调用：这里刻意什么都不做。
  }
}

/** 文件 > 4 MiB ⇒ 只留最后 KEEP_LINES 行，重写回去。坏行原样保留（读取侧会跳）。 */
function truncateIfNeeded(file: string): void {
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    return // 文件还不存在：没必要截断
  }
  if (size <= MAX_FILE_BYTES) return
  const lines = readFileSync(file, 'utf8').split('\n')
  // 末尾换行会多出一个空元素，先去掉，保证写回的是整齐的 JSONL。
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const kept = lines.slice(Math.max(0, lines.length - KEEP_LINES))
  writeFileSync(file, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf8')
}

/**
 * 读回最近的审批记录：**最新在前**，最多 `limit` 条（默认 200）。
 * 缺文件 / 读不了 ⇒ 空数组，绝不 throw（活动页读不到就显示空态）。
 *
 * 只尾读，不整文件读入：先读最后 TAIL_WINDOW_BYTES，扫出来的好行不够 `limit` 条
 * 再按 4 倍扩窗，直到读到文件头 —— 4 MiB 上限下最多两轮就够。
 */
export function readRecentApprovals(dataRoot: string, limit = APPROVALS_MAX_ROWS): ApprovalAuditRow[] {
  const want = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : APPROVALS_MAX_ROWS
  const file = approvalsFilePath(dataRoot)
  const rows: ApprovalAuditRow[] = []
  try {
    const size = statSync(file).size
    let window = Math.min(size, Math.max(TAIL_WINDOW_BYTES, want * 512))
    for (;;) {
      const tail = tailLines(file, window)
      rows.length = 0
      // 从窗口末尾往前扫 = 最新在前；坏行 parse 不出来就跳过。
      for (let i = tail.lines.length - 1; i >= 0 && rows.length < want; i--) {
        const row = parseLine(tail.lines[i])
        if (row) rows.push(row)
      }
      if (tail.fromStart || rows.length >= want) return rows
      window = window * 4 >= size ? size : window * 4
    }
  } catch {
    return []
  }
}

/** 尾读：返回 [是否读到了文件头, 行数组]。窗口切出来的半行不算一条记录。 */
function tailLines(file: string, bytes: number): { fromStart: boolean; lines: string[] } {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.max(0, Math.min(size, bytes))
    const buf = Buffer.alloc(len)
    if (len > 0) readSync(fd, buf, 0, len, size - len)
    const fromStart = len >= size
    const lines = buf.toString('utf8').split('\n')
    if (!fromStart && lines.length > 0) lines.shift()
    return { fromStart, lines }
  } finally {
    closeSync(fd)
  }
}

/**
 * 一行 → 一条记录。坏行（空行 / 不是 JSON / 不是对象 / 没有可用的 ts+toolName）
 * ⇒ null，调用侧跳过 —— 半条被截断的 JSON 不能让整页读失败。
 */
function parseLine(line: string): ApprovalAuditRow | null {
  const text = line.trim()
  if (!text) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.ts !== 'number' || !Number.isFinite(o.ts)) return null
  if (typeof o.toolName !== 'string' || o.toolName === '') return null
  return pick(o)
}
