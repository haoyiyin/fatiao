/**
 * approvalGroups.ts — 审批行的「一个意图一行」聚合（QA-174 §3c）。
 *
 * 用户口径（issue #174 §3）：一次 run 里的三条审批不该占三行 —— 它们是**同一个意图**，
 * 应该塌成一行「允许 3 项」，点开才看到三句话。所以本模块把审计行（已由
 * `approvalCopy()` 翻成人话的 title）聚成组：
 *
 *   分组键 = 有 runId 就按 runId（一次 run 就是一个意图），
 *            没有 runId 就按 sessionId + 时间窗（`APPROVAL_GROUP_GAP_MS` = 10 分钟：
 *            时间排好序的行，同会话里相邻两条间隔 ≤ 10 分钟即同组）。
 *
 * 一组 → 一行（形状逐字段照 spec §3c）：
 *   { id, ts（组内**最新**）, sessionId?, runId?, allowCount, denyCount, title, detail,
 *     decisions: [{ ts, title, allow }] }
 *   - title：组的**主导决策文案**（按条数降序、同数取最早），并把动词从整句里提出来
 *     （「修改了 report.docx 文件的内容」⇒「修改 report.docx」）；组里出现多种动作形状时
 *     改用中性文案（zh「批准了 3 项操作」/「处理了 4 项操作」，en 同构）。
 *   - detail：**只有计数**（「允许 3 项 · 拒绝 1 项」）—— 模式/原因这些诊断信息留在
 *     展开后的每句里，折叠状态的副标题不复读。
 *   - decisions[]：每一条原始决策句（展开后的清单就是它），按时间正序，读起来像经过。
 *
 * 三条硬约束：
 *  1. **纯函数**：不 import electron、不读文件、不读时钟 —— 同一入参永远同一输出
 *     （入参顺序不同也一样：先按 (ts, title, allow, sessionId, runId) 排成全序再分组）。
 *     自检 `approvalGroups.selfcheck.mjs` 在普通 node 里直接打。
 *  2. **绝不抛**：rows 可以是任何脏东西（非数组 / 数组里混 null / ts 不是数字 / title
 *     不是字符串），脏行整条丢掉，好行照常成组。空入参 ⇒ `[]`。
 *  3. **审计隐私（AGENTS.md §3 #9）**：输出的键集恰好是 spec 那 9 个（id / ts /
 *     sessionId? / runId? / allowCount / denyCount / title / detail / decisions）——
 *     没有 args、没有原始参数、没有 goal。title/detail 再过一遍 `scrubText()`：绝对
 *     路径只留 basename，`sk-…` / `Bearer …` / `token=…` 这类密钥一律 `***`。所以即使
 *     上游把脏句子塞进来，活动页也不会把用户目录和 token 摊到屏幕上。
 */
/** 没有 runId 时的聚合时间窗：同会话相邻两条审批间隔 ≤ 10 分钟 ⇒ 同一个意图。 */
export const APPROVAL_GROUP_GAP_MS = 10 * 60 * 1000

/** 每条决策句的长度上限（一行放得下；也防脏输入把行撑爆）。 */
export const APPROVAL_GROUP_TITLE_MAX_CHARS = 300

export type ApprovalGroupLocale = 'zh' | 'en'

/**
 * 一行的输入：审计白名单前几列（`ApprovalAuditRow`）+ `approvalCopy()` 出的 title。
 * 写成 `unknown` 入参在 `groupApprovalRows` 里逐键筛，所以这里只描述「理想的」形状。
 */
export interface ApprovalGroupInput {
  ts: number
  allow: boolean
  /** 主进程 `approvalCopy()` 出的成品句子（本模块不重新拼一份）。 */
  title: string
  toolName?: string
  /** 派生的人话目标（basename / 命令首 token / host），只用于把动词从整句里提出来。 */
  target?: string
  sessionId?: string
  runId?: string
}

/** 展开后的一条决策（渲染端点开审批行时逐条显示）。 */
export interface ApprovalDecision {
  ts: number
  title: string
  allow: boolean
}

/** 一组的对外形状（spec §3c 逐字段照抄；缺的可选键不写空串占位）。 */
export interface ApprovalGroupRow {
  id: string
  /** 组内**最新**一条的时刻（列表排序 / 时间戳都用它）。 */
  ts: number
  sessionId?: string
  runId?: string
  allowCount: number
  denyCount: number
  title: string
  detail: string
  decisions: ApprovalDecision[]
}

export interface ApprovalGroupOptions {
  /** 覆盖时间窗（自检用；缺省 = `APPROVAL_GROUP_GAP_MS`）。非正数/脏值 ⇒ 缺省。 */
  gapMs?: number
  /** 文案语言：zh / en（其余按 zh —— 与 approvalCopy.ts 同一条规则）。 */
  locale?: ApprovalGroupLocale
}

// ── 文本净化（审计隐私的唯一出口）──────────────────────────────────────────

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/**
 * 路径：任何带分隔符的「词」只留最后一段（basename）。
 * `report.docx` / `npm` / `example.com` 不动；`/Users/x/secret/report.docx` ⇒ `report.docx`。
 */
const PATHISH_RE = /(?:[A-Za-z]:)?[^\s'"`()<>[\]{}]*[\\/][^\s'"`()<>[\]{}]*/g

function scrubPaths(input: string): string {
  return input.replace(PATHISH_RE, (whole) => {
    const parts = whole.split(/[\\/]/).filter((p) => p !== '')
    return parts.length > 0 ? parts[parts.length - 1] : whole
  })
}

/**
 * 密钥样式：厂商前缀 token（`sk-…` / `ghp_…` / `xoxb-…`）、`Bearer …`、以及
 * `token=…` / `password: …` / `api_key = …` 这种键值对。命中整段 `***`。
 */
const SECRET_RES: RegExp[] = [
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|xox[abprs]|aws)[-_][A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*[^\s,;]+/gi,
]

function scrubSecrets(input: string): string {
  let out = input
  for (const re of SECRET_RES) out = out.replace(re, '***')
  return out
}

/**
 * 一条句子/标题进输出前的净化：压平空白 → 去路径（只留 basename）→ 抹密钥 → 截长。
 * 幂等（自检里钉住）。
 */
export function scrubText(value: unknown): string {
  const flat = text(value).replace(/\s+/g, ' ').trim()
  if (flat === '') return ''
  return clip(scrubSecrets(scrubPaths(flat)), APPROVAL_GROUP_TITLE_MAX_CHARS)
}

// ── 「动词提出来」：整句 → 短标题（同时给出动作形状）──────────────────────

interface Classified {
  /** 动作形状 id：同一模板（同动词、同 allow/deny 取向）⇒ 同一个 id。 */
  shape: string
  /** 提走动词后的短标题；拿不到 ⇒ 空串（调用侧退回原句）。 */
  lifted: string
}

/**
 * zh：先剥「阻止了」变成「阻止 + 允许句的提法」，再按句模板认动词。
 * 负向对照：删掉 `修改了…的内容` 那条 ⇒ 自检里「修改 report.docx」那条红（退回原句）。
 */
function liftZh(sentence: string, depth = 0): Classified {
  const denied = sentence.startsWith('阻止了')
  if (denied && depth < 4) {
    const inner = liftZh(sentence.slice('阻止了'.length), depth + 1)
    return {
      shape: `zh:deny:${inner.shape}`,
      lifted: inner.lifted ? `阻止${inner.lifted}` : '',
    }
  }
  const rules: { re: RegExp; repl: string }[] = [
    { re: /^修改了\s*(.+?)(?:\s*文件)?\s*的内容$/, repl: '修改 $1' },
    { re: /^读取了\s*(.+?)(?:\s*文件)?$/, repl: '读取 $1' },
    { re: /^执行了\s*(.+?)\s*命令$/, repl: '执行 $1' },
    { re: /^点击了\s*(.+)$/, repl: '点击 $1' },
    { re: /^允许联网访问\s*(.+)$/, repl: '联网访问 $1' },
    { re: /^操作了鼠标（(.+)）$/, repl: '鼠标操作 $1' },
    // 拒绝句剥掉「阻止了」之后剩下的是这两种名词化写法。
    { re: /^鼠标操作（(.+)）$/, repl: '鼠标操作 $1' },
    { re: /^联网访问\s*(.+)$/, repl: '联网访问 $1' },
    { re: /^读取\s*(.+?)(?:\s*文件)?$/, repl: '读取 $1' },
    { re: /^修改\s*(.+?)(?:\s*文件)?\s*的内容$/, repl: '修改 $1' },
    { re: /^执行\s*(.+?)\s*命令$/, repl: '执行 $1' },
    { re: /^点击\s*(.+)$/, repl: '点击 $1' },
    { re: /^允许了\s*(.+)$/, repl: '允许 $1' },
    { re: /^拒绝了\s*(.+)$/, repl: '拒绝 $1' },
  ]
  for (let i = 0; i < rules.length; i++) {
    const m = rules[i].re.exec(sentence)
    if (m) return { shape: `zh:allow:${i}`, lifted: sentence.replace(rules[i].re, rules[i].repl) }
  }
  return { shape: `zh:raw:${sentence}`, lifted: '' }
}

/** en：`Blocked X` ⇒ `Block X`；再按动词表把过去式/动名词提成祈使式。 */
function liftEn(sentence: string, depth = 0): Classified {
  if (sentence.startsWith('Blocked ') && depth < 4) {
    const inner = liftEn(sentence.slice('Blocked '.length), depth + 1)
    return {
      shape: `en:deny:${inner.shape}`,
      lifted: inner.lifted ? `Block ${inner.lifted}` : '',
    }
  }
  const rules: { re: RegExp; repl: string }[] = [
    { re: /^Edited\s+(.+)$/, repl: 'Edit $1' },
    { re: /^Read\s+(.+)$/, repl: 'Read $1' },
    { re: /^Wrote to\s+(.+)$/, repl: 'Write to $1' },
    { re: /^Ran the\s+(.+?)\s+command$/, repl: 'Run $1' },
    { re: /^Clicked\s+(.+)$/, repl: 'Click $1' },
    { re: /^Accessed\s+(.+?)\s+over the network$/, repl: 'Access $1' },
    { re: /^Moved the mouse \((.+)\)$/, repl: 'Mouse action: $1' },
    { re: /^editing\s+(.+)$/, repl: 'edit $1' },
    { re: /^reading\s+(.+)$/, repl: 'read $1' },
    { re: /^writing to\s+(.+)$/, repl: 'write to $1' },
    { re: /^running the\s+(.+?)\s+command$/, repl: 'run $1' },
    { re: /^clicking\s+(.+)$/, repl: 'click $1' },
    { re: /^network access to\s+(.+)$/, repl: 'network access to $1' },
    { re: /^a mouse action \((.+)\)$/, repl: 'mouse action: $1' },
    { re: /^Allowed\s+(.+)$/, repl: 'Allow $1' },
    { re: /^Denied\s+(.+)$/, repl: 'Deny $1' },
  ]
  for (let i = 0; i < rules.length; i++) {
    const m = rules[i].re.exec(sentence)
    if (m) return { shape: `en:allow:${i}`, lifted: sentence.replace(rules[i].re, rules[i].repl) }
  }
  return { shape: `en:raw:${sentence}`, lifted: '' }
}

/**
 * 一句决策文案 → `{ shape, lifted }`。形状 id 只看**模板**（“修改了 X 的内容”里
 * X 换成任何文件名都还是同一个形状），所以「三个文件各改一次」是一条动作形状。
 */
export function classifyApprovalCopy(sentence: unknown, locale: ApprovalGroupLocale = 'zh'): Classified {
  const flat = text(sentence).replace(/\s+/g, ' ').trim()
  if (flat === '') return { shape: 'empty', lifted: '' }
  const out = locale === 'en' ? liftEn(flat) : liftZh(flat)
  return { shape: out.shape, lifted: scrubText(out.lifted) }
}

// ── 中性文案（组里出现多种动作形状时用）────────────────────────────────────

function neutralTitle(count: number, allAllow: boolean, locale: ApprovalGroupLocale): string {
  const n = Math.max(0, Math.floor(count))
  if (locale === 'en') return allAllow ? `Approved ${n} actions` : `Handled ${n} actions`
  return allAllow ? `批准了 ${n} 项操作` : `处理了 ${n} 项操作`
}

/** 计数行（**只有计数**，不带模式/原因/参数）。零项那边直接不出现。 */
function detailOf(allowCount: number, denyCount: number, locale: ApprovalGroupLocale): string {
  const parts: string[] = []
  if (allowCount > 0) parts.push(locale === 'en' ? `${allowCount} allowed` : `允许 ${allowCount} 项`)
  if (denyCount > 0) parts.push(locale === 'en' ? `${denyCount} denied` : `拒绝 ${denyCount} 项`)
  return parts.join(' · ')
}

// ── 分组 ───────────────────────────────────────────────────────────────────

interface Normalized {
  ts: number
  allow: boolean
  title: string
  shape: string
  lifted: string
  sessionId: string
  runId: string
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 全序（确定性）：ts → title → allow → sessionId → runId。 */
function cmpRow(a: Normalized, b: Normalized): number {
  return (
    a.ts - b.ts ||
    cmpStr(a.title, b.title) ||
    Number(a.allow) - Number(b.allow) ||
    cmpStr(a.sessionId, b.sessionId) ||
    cmpStr(a.runId, b.runId)
  )
}

/** 脏行整条丢掉：ts 必须是有限数字、title 必须净化后非空。 */
function normalizeRows(rows: unknown, locale: ApprovalGroupLocale): Normalized[] {
  if (!Array.isArray(rows)) return []
  const out: Normalized[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Partial<ApprovalGroupInput> & Record<string, unknown>
    const ts = row.ts
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue
    const rawTitle = text(row.title)
    if (rawTitle.trim() === '') continue
    const title = scrubText(rawTitle)
    if (title === '') continue
    const { shape, lifted } = classifyApprovalCopy(title, locale)
    out.push({
      ts,
      allow: row.allow === true,
      title,
      shape,
      lifted,
      // id 不做路径/密钥净化（它不给人看，只做分组键；乱改会让同一 run 裂成两组）。
      sessionId: clip(text(row.sessionId).trim(), 200),
      runId: clip(text(row.runId).trim(), 200),
    })
  }
  out.sort(cmpRow)
  return out
}

function buildGroup(group: Normalized[], locale: ApprovalGroupLocale): ApprovalGroupRow {
  const byTs = group.slice().sort(cmpRow)
  const decisions: ApprovalDecision[] = byTs.map((d) => ({ ts: d.ts, title: d.title, allow: d.allow }))
  const allowCount = decisions.filter((d) => d.allow).length
  const denyCount = decisions.length - allowCount

  // 主导动作形状：条数降序，同数取最早（再同则按文案，保证全序）。
  const shapes = new Map<string, { count: number; first: Normalized }>()
  for (const d of byTs) {
    const hit = shapes.get(d.shape)
    if (hit) hit.count++
    else shapes.set(d.shape, { count: 1, first: d })
  }
  const ranked = [...shapes.values()].sort(
    (a, b) => b.count - a.count || a.first.ts - b.first.ts || cmpStr(a.first.title, b.first.title),
  )
  const dominant = ranked[0]
  const mixed = shapes.size > 1
  // 组里出现多种动作形状 ⇒ 中性文案（不去猜用户「到底想干什么」）；单一形状 ⇒
  // 交互动词提出来后的短标题；提不出来（未知工具）⇒ 原句。
  const title = mixed
    ? neutralTitle(decisions.length, denyCount === 0, locale)
    : (dominant?.first.lifted ?? '') !== ''
      ? dominant.first.lifted
      : (dominant?.first.title ?? '')

  const newestTs = byTs.reduce((acc, r) => Math.max(acc, r.ts), byTs[0].ts)
  const newestFirst = byTs.slice().reverse()
  const sessionId = newestFirst.find((r) => r.sessionId !== '')?.sessionId ?? ''
  const runId = newestFirst.find((r) => r.runId !== '')?.runId ?? ''
  const firstTs = byTs[0].ts
  const id = runId !== '' ? `run:${runId}` : `session:${sessionId}:${firstTs}`

  return {
    id,
    ts: newestTs,
    ...(sessionId !== '' ? { sessionId } : {}),
    ...(runId !== '' ? { runId } : {}),
    allowCount,
    denyCount,
    title,
    detail: detailOf(allowCount, denyCount, locale),
    decisions,
  }
}

/**
 * 审批审计行 → 组行。**纯函数**，永不抛；空/脏入参 ⇒ `[]`。
 * 返回按组内最新时刻降序（最新的意图在最上面），同一时刻按 id 排（全序、可复现）。
 */
export function groupApprovalRows(rows: unknown, opts: ApprovalGroupOptions = {}): ApprovalGroupRow[] {
  const locale: ApprovalGroupLocale = opts && opts.locale === 'en' ? 'en' : 'zh'
  const gapRaw = opts && typeof opts.gapMs === 'number' && Number.isFinite(opts.gapMs) ? Math.floor(opts.gapMs) : 0
  const gapMs = gapRaw > 0 ? gapRaw : APPROVAL_GROUP_GAP_MS

  const normalized = normalizeRows(rows, locale)
  if (normalized.length === 0) return []

  // ① 有 runId 的按 runId 归（一次 run 就是一个意图，不受时间窗影响）。
  const groups: Normalized[][] = []
  const byRun = new Map<string, Normalized[]>()
  const orphans: Normalized[] = []
  for (const row of normalized) {
    if (row.runId !== '') {
      const hit = byRun.get(row.runId)
      if (hit) hit.push(row)
      else {
        const list = [row]
        byRun.set(row.runId, list)
        groups.push(list)
      }
    } else {
      orphans.push(row)
    }
  }

  // ② 没 runId 的按 sessionId + 时间窗滑（orphans 已经是 ts 升序，所以是确定性的）。
  const open = new Map<string, Normalized[]>()
  for (const row of orphans) {
    const cur = open.get(row.sessionId)
    const last = cur && cur.length > 0 ? cur[cur.length - 1] : undefined
    if (cur && last && row.ts - last.ts <= gapMs) cur.push(row)
    else {
      const list = [row]
      open.set(row.sessionId, list)
      groups.push(list)
    }
  }

  const out = groups.map((g) => buildGroup(g, locale))
  out.sort((a, b) => b.ts - a.ts || cmpStr(a.id, b.id))
  return out
}

/**
 * `activityIpc.ts` 的入参形状（审计白名单那几列 + `approvalCopy()` 出的 title）。
 * 结构上兼容 `ApprovalAuditRow & ApprovalCopy`，但**故意不 import approvals.ts**：
 * 本模块要保持零依赖（纯 node 里直接跑）。
 */
export interface ApprovalGroupSourceRow {
  ts: number
  toolName: string
  allow: boolean
  source: string
  reason: string
  target?: string
  sessionId?: string
  runId?: string
  title: string
  detail?: string
  risk?: string
}
