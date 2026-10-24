/**
 * digest.ts — #165 主动消息：把本地事实压成**有界**的一段文本（纯函数）。
 *
 * 产品形态（plan §3 开头，用户两次纠正过）：cron 到点 → 收集本地事实 →
 * **一次**单发 LLM 判「值不值得打扰」。这里只做第一步的**格式化**部分：
 * 输入由调用方（`tick.ts`）从既有 SoR 取（会话索引 / 产物索引 / 自动化运行 /
 * 审批审计 / 记忆摘要），本模块**不读盘、不 import electron、不 import 任何
 * SoR 模块** —— 纯字符串进出，所以 `judgePrompt.selfcheck.mjs` 能在 plain node
 * 里直接打（§0 规则 5）。
 *
 * 三条硬约束：
 *  1. **总上限 8000 字符**（`MAX_DIGEST_CHARS`）。超了**按新鲜度截**：反复摘掉
 *     全局最旧的那一行，直到装得下，再补一句 `…[truncated N older items]`。
 *     所以「最近发生的事」永远优先于「很久以前的事」——这是产品要求，不是
 *     实现细节。
 *  2. **单字段也有上限**：标题 120 字符、run message 160、审批 reason 160。
 *     用户能把会话标题写成 10 万字符，一条就能把 digest 撑爆，光靠总上限
 *     会把后面所有事实挤掉（全部一起消失），所以先截字段再算总量。
 *  3. **确定性**：同一批输入、同一个 `now` 两次输出**逐字节一致**（排序键
 *     全部带 id 兜底，不依赖 Map/对象迭代序）。自检里钉着这条。
 *
 * 文本语言是 **英文**：digest 是喂给模型的机器输入，不是用户可见文案
 * （§0 规则 8 管的是用户界面文案），judgePrompt 也是英文，保持单语 prompt。
 */

/** §3.1：digest 总字符上限。 */
export const MAX_DIGEST_CHARS = 8000
/** §3.1：每类事实最多取 10 条（调用方取更多也会被这里截）。 */
export const DIGEST_ITEMS_PER_SECTION = 10
/** 单字段上限：标题写太长不该把整段 digest 挤空。 */
const MAX_TITLE_CHARS = 120
const MAX_MESSAGE_CHARS = 160
const MAX_REASON_CHARS = 160
const MAX_MEMORY_LINES = 8
const MAX_MEMORY_CHARS = 1200

/** 一条会话事实（`session/store.ts#listIndexEntries` 的投影）。 */
export interface DigestSessionInput {
  id: string
  title: string
  /** epoch ms：首条消息时间，退回到 createdAt。 */
  at: number
}

/** 一条产物事实（`artifact/store.ts#listArtifactMeta` 的投影）。 */
export interface DigestArtifactInput {
  id: string
  title: string
  /** epoch ms：updatedAt。 */
  at: number
  format?: string
  status?: string
}

/** 一条自动化运行（`activity/automationRuns.ts#readAutomationRuns` 的投影）。 */
export interface DigestRunInput {
  jobId: string
  status: string
  /** epoch ms：run.at。 */
  at: number
  tool?: string
  message?: string
}

/** 一条审批审计（`activity/approvals.ts#readRecentApprovals` 的投影）。 */
export interface DigestApprovalInput {
  toolName: string
  allow: boolean
  /** epoch ms：ts。 */
  at: number
  reason?: string
  sessionId?: string
}

/**
 * `buildDigest` 的全部输入。每个字段都可缺省 —— 空库 / 缺一块 SoR 是**正常
 * 状态**（新装机、memory 包没启用），不是错误：`buildDigest({})` 必须能返回
 * 一段可用的 digest，绝不抛。
 */
export interface DigestInputs {
  sessions?: DigestSessionInput[]
  artifacts?: DigestArtifactInput[]
  runs?: DigestRunInput[]
  approvals?: DigestApprovalInput[]
  /** memory 插件服务给的摘要；拿不到就是空串（§3.1）。 */
  memorySummary?: string
}

export interface BuildDigestOptions {
  /** 生成 digest 的时刻（epoch ms）。默认 Date.now()，自检注入固定值。 */
  now?: number
  /** 覆盖上限（只用于自检，生产永远走 MAX_DIGEST_CHARS）。 */
  maxChars?: number
}

/** 证据行（与 §1 的 ProactiveMessage.evidence 同形；这里只产 4 类本地 kind）。 */
export interface DigestEvidence {
  kind: 'session' | 'artifact' | 'run'
  id: string
  label: string
}

/** 截断到 n 个字符（按码元计数，够用；文案长度约定就是这个口径）。 */
function clip(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value : ''
  return s.length > max ? s.slice(0, max) : s
}

/** 一行压掉换行/多余空白：digest 的一行必须真是一行。 */
function oneLine(value: unknown, max: number): string {
  return clip(String(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim(), max)
}

/** 新鲜度相对描述（`3h ago`）——模型看相对时间比看绝对时间戳有用。 */
function ageLabel(at: number, now: number): string {
  if (!Number.isFinite(at) || at <= 0) return 'unknown'
  const delta = Math.max(0, now - at)
  const min = Math.floor(delta / 60000)
  if (min < 1) return 'now'
  if (min < 60) return `${min}m ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/** 稳定降序：at 大的在前；at 相同按 id 升序（确定性，§note 3）。 */
function byNewest<T extends { at: number }>(rows: T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => (b.at - a.at) || key(a).localeCompare(key(b)))
}

interface DigestLine {
  text: string
  /** 全局摘行时用的新鲜度键；section header / 静态行用 Infinity（永不被摘）。 */
  at: number
}

interface Section {
  /** 固定标题（不含计数）；计数在渲染时按**当时**还剩下的行数算。 */
  header: string
  lines: DigestLine[]
}

/** 形状过滤（非对象行丢弃）。**排序在前、截断在后**，所以新鲜度由调用方决定。 */
function sectionRows<T>(rows: T[] | undefined): T[] {
  if (!Array.isArray(rows)) return []
  return rows.filter((row) => row && typeof row === 'object')
}

/**
 * 纯函数：本地事实 → 有界 digest 文本。**永不抛**（任何坏形状都退化成空 section）。
 *
 * 结构：`NOW` 头 + 4 个事实 section（会话 / 产物 / 自动化运行 / 审批）+ memory。
 * 超 `maxChars` 时反复摘全局最旧的一行（`at` 最小的），摘完补一行截断说明。
 */
export function buildDigest(inputs: DigestInputs = {}, opts: BuildDigestOptions = {}): string {
  const now = Number.isFinite(opts.now) && (opts.now as number) > 0 ? (opts.now as number) : Date.now()
  const maxChars =
    Number.isFinite(opts.maxChars) && (opts.maxChars as number) > 0
      ? Math.floor(opts.maxChars as number)
      : MAX_DIGEST_CHARS

  const sessions = byNewest(sectionRows(inputs.sessions), (r) => r.id).slice(0, DIGEST_ITEMS_PER_SECTION)
  const artifacts = byNewest(sectionRows(inputs.artifacts), (r) => r.id).slice(0, DIGEST_ITEMS_PER_SECTION)
  const runs = byNewest(sectionRows(inputs.runs), (r) => `${r.jobId}:${r.at}`).slice(0, DIGEST_ITEMS_PER_SECTION)
  const approvals = byNewest(
    sectionRows(inputs.approvals),
    (r) => `${r.toolName}:${r.at}`,
  ).slice(0, DIGEST_ITEMS_PER_SECTION)

  const sections: Section[] = []

  sections.push({
    header: 'RECENT SESSIONS',
    lines: sessions.map((s) => ({
      at: s.at,
      text: `- [${ageLabel(s.at, now)}] session ${oneLine(s.id, 64)} · ${oneLine(s.title, MAX_TITLE_CHARS) || '(untitled)'}`,
    })),
  })

  sections.push({
    header: 'RECENT ARTIFACTS',
    lines: artifacts.map((a) => ({
      at: a.at,
      text:
        `- [${ageLabel(a.at, now)}] artifact ${oneLine(a.id, 64)} · ${oneLine(a.title, MAX_TITLE_CHARS) || '(untitled)'}` +
        `${a.format ? ` · ${oneLine(a.format, 24)}` : ''}${a.status ? ` · ${oneLine(a.status, 16)}` : ''}`,
    })),
  })

  sections.push({
    header: 'RECENT AUTOMATION RUNS',
    lines: runs.map((r) => ({
      at: r.at,
      text:
        `- [${ageLabel(r.at, now)}] job ${oneLine(r.jobId, 64)} · ${oneLine(r.status, 24) || 'unknown'}` +
        `${r.tool ? ` · ${oneLine(r.tool, 48)}` : ''}${r.message ? ` · ${oneLine(r.message, MAX_MESSAGE_CHARS)}` : ''}`,
    })),
  })

  sections.push({
    header: 'RECENT APPROVALS',
    lines: approvals.map((a) => ({
      at: a.at,
      text:
        `- [${ageLabel(a.at, now)}] ${oneLine(a.toolName, 64) || 'tool'} · ${a.allow ? 'allowed' : 'denied'}` +
        `${a.reason ? ` · ${oneLine(a.reason, MAX_REASON_CHARS)}` : ''}`,
    })),
  })

  const memorySummary = clip(String(inputs.memorySummary ?? '').trim(), MAX_MEMORY_CHARS)
  const memoryLines = memorySummary
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, MAX_MEMORY_LINES)
    // memory 是摘要而不是「一条事实」，没有时刻；给它 `now` 让它在摘行时不
    // 优先被牺牲（事实行按真实时刻竞争），整体长度由 MAX_MEMORY_CHARS 兜住。
    .map((line): DigestLine => ({ at: now, text: `- ${clip(line, MAX_REASON_CHARS * 2)}` }))
  if (memoryLines.length > 0) {
    sections.push({ header: 'MEMORY (summary)', lines: memoryLines })
  }

  const header = [
    'LOCAL DIGEST (newest first, times are relative to NOW)',
    `NOW: ${new Date(now).toISOString()}`,
    '',
  ]

  const render = (): string => {
    const out: string[] = [...header]
    for (const section of sections) {
      // 计数按**当前**剩余行数算：摘行之后还写「(10)」会让模型以为有 10 条
      // 却只看到 1 条，等于在 prompt 里撒谎。
      out.push(`${section.header} (${section.lines.length})`)
      if (section.lines.length === 0) out.push('- (none)')
      for (const line of section.lines) out.push(line.text)
      out.push('')
    }
    return out.join('\n').trimEnd()
  }

  let text = render()

  // 新鲜度截断：一直摘掉全局最旧的一行，直到装得下。section header 的 at=Infinity
  // 让它们永不被摘（空 section 会显示 `- (none)`，模型也看得懂）。
  let dropped = 0
  while (text.length > maxChars) {
    let victimSection = -1
    let victimIndex = -1
    let victimAt = Number.POSITIVE_INFINITY
    for (let si = 0; si < sections.length; si += 1) {
      const lines = sections[si].lines
      for (let li = 0; li < lines.length; li += 1) {
        if (lines[li].at < victimAt) {
          victimAt = lines[li].at
          victimSection = si
          victimIndex = li
        }
      }
    }
    if (victimSection < 0 || victimIndex < 0) break // 只剩静态行，摘不动了
    sections[victimSection].lines.splice(victimIndex, 1)
    dropped += 1
    text = render()
  }

  if (dropped > 0) {
    text = `${text}\n…[truncated ${dropped} older item${dropped === 1 ? '' : 's'} to stay within ${maxChars} chars]`
  }
  // 最后一道保险：单个 section header 就超长（maxChars 被调到极小）时硬截。
  return text.length > maxChars ? text.slice(0, maxChars) : text
}

/**
 * 从 digest 输入里挑**可点证据**：优先挑正文里点名的 id，其次挑最新的几条。
 *
 * 模型不会给我们结构化的 id（§3.3 只解析 title/body/reason），所以证据是
 * 「裁判这次看到的最新鲜事实」；正文里要是恰好提到了某个 id/标题，就把它
 * 挪到前面 —— 用户点开的一定是他刚读到的那条。
 */
export function pickEvidence(inputs: DigestInputs, haystack = '', limit = 3): DigestEvidence[] {
  const text = String(haystack ?? '').toLowerCase()
  const candidates: Array<DigestEvidence & { at: number; named: boolean }> = []
  const push = (kind: DigestEvidence['kind'], id: string, label: string, at: number): void => {
    if (!id) return
    const named =
      text !== '' && (text.includes(id.toLowerCase()) || (label !== '' && text.includes(label.toLowerCase())))
    candidates.push({ kind, id, label: label || id, at: Number.isFinite(at) ? at : 0, named })
  }

  for (const s of sectionRows(inputs.sessions).slice(0, DIGEST_ITEMS_PER_SECTION)) {
    push('session', oneLine(s.id, 64), oneLine(s.title, MAX_TITLE_CHARS), s.at)
  }
  for (const a of sectionRows(inputs.artifacts).slice(0, DIGEST_ITEMS_PER_SECTION)) {
    push('artifact', oneLine(a.id, 64), oneLine(a.title, MAX_TITLE_CHARS), a.at)
  }
  for (const r of sectionRows(inputs.runs).slice(0, DIGEST_ITEMS_PER_SECTION)) {
    push('run', oneLine(r.jobId, 64), `${oneLine(r.jobId, 64)} ${oneLine(r.status, 24)}`.trim(), r.at)
  }

  // 正文点名的排前面（用户刚读到的就是它），其次按新鲜度，最后按 kind:id 保证确定性。
  candidates.sort((a, b) => {
    const namedDiff = (b.named ? 1 : 0) - (a.named ? 1 : 0)
    if (namedDiff !== 0) return namedDiff
    const atDiff = b.at - a.at
    if (atDiff !== 0) return atDiff
    return `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)
  })

  const seen = new Set<string>()
  const out: DigestEvidence[] = []
  for (const row of candidates) {
    const key = `${row.kind}:${row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: row.kind, id: row.id, label: row.label })
    if (out.length >= limit) break
  }
  return out
}
