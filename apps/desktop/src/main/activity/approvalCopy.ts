/**
 * approvalCopy.ts — 把审批审计行翻成人话（lane B2-b 原先的版，lane D 重写成「自然语句」）。
 *
 * 真实数据长这样：
 *   {"ts":1792838341521,"toolName":"plugin_agent-phone_numbers","allow":true,
 *    "source":"yolo","reason":"run permission 跳过 (skip)"}
 * lane D 之后还多一个派生字段：
 *   {"toolName":"bash","target":"npm",…}   → 「执行了 npm 命令」
 *   {"toolName":"edit","target":"report.docx"} → 「修改了 report.docx 的内容」
 *   {"toolName":"web.fetch","target":"example.com"} → 「允许联网访问 example.com」
 *
 * 用户口径（spec §4 Lane D-2）：审批必须读成一句人话，不是「允许了 文件读写」。
 * 所以 title 现在是一句完整的句子，detail 仍保留「模式 · 原因」（可读的诊断信息）。
 *
 * wave2 / lane R1（打包后按真实审计行量出来的四个病）：
 *  (a) 中英文之间没空格 ⇒「修改了report.docx」「执行了npm命令」。中文字排要有空格，
 *      这件事**只在最后一句上做一次**（`cjkLatinSpaced()`），不是逐条模板手改。
 *  (b) 文件名目标要读成一个文件 ⇒「修改了 report.docx 文件的内容」。只给 file 家族
 *      （read/write/edit）加名词「文件」；`npm` 这种命令不是文件、`example.com` 是
 *      web 家族自己的 host —— 两者都不能长出错名词（见 `looksLikeFileName()`）。
 *  (c) `source: 'ask'` 曾经原样印成英文 `ask` ⇒ SOURCE_LABELS 补「需要你确认」。
 *      其余未知 source 至少首字母大写，绝不把裸小写英文词摊给用户。
 *  (d) 审计 reason 是英文黑话 ⇒ 认识的两条翻人话（'user denied' / 'run permission
 *      允许 (allow)'，含无空格变体），'跳过 (skip)' 仍是纯噪声 ⇒ 空串；不认识的
 *      仍然原样透出（不猜）。
 *
 * 最终 zh 句子（打包验收口径）：
 *   「修改了 report.docx 文件的内容」 / 「需要你确认 · 你拒绝了」
 *   「执行了 npm 命令」              / 「需要你确认 · 允许」
 * en 句子（英文动词本身已经说明「文件」，故不再追加 file 名词）：
 *   'Blocked editing report.docx' / 'Edited report.docx' / 'Ran the npm command'
 *
 * 硬约束：
 *  1. **纯函数**：没有 IO、没有 electron、不读时钟、不读 locale 全局 —— 同一个入参
 *     永远出同一个结果，`approvalCopy.selfcheck.mjs` 在普通 node 里直接打。
 *  2. **绝不抛**：工具名可以是任何脏字符串（空串 / 裸 `_` / 超长 / 非字符串），
 *     未知 source、空 reason、脏 target 都要有确定输出。
 *  3. **不糊弄**：未知工具名去 `plugin_` 前缀、`_` 换空格，绝不回一个空标题；
 *     没有 target 时用 `activity.noTarget` 的同义文案（zh「某个文件」/ en「a file」）。
 */

export interface ApprovalCopy {
  title: string
  detail: string
  risk?: string
}

export type ApprovalLocale = 'zh' | 'en'

/** 输入只取这五列（审计白名单的前五列；target 是 lane D 新增的派生字段）。 */
export interface ApprovalCopyInput {
  toolName: string
  allow: boolean
  source: string
  reason: string
  /**
   * 派生的人话目标（toolApproval.ts#deriveApprovalTarget）：basename / 命令首 token /
   * host / 工具名。缺省 / 脏值 / 空串 ⇒ 用「某个文件」兜底。
   */
  target?: string
}

/** target 的长度上限（approvals.ts 的 APPROVALS_TARGET_MAX_CHARS 同值）。 */
export const APPROVAL_COPY_TARGET_MAX_CHARS = 80

/** 危险原因的关键词表：命中的给一句短风险提示（§B4 逐条照抄）。 */
const DANGER_DELETE = /rm\s*-rf|delete|remove/i
const DANGER_SECRET = /credential|secret|key/i

/** 内置工具名 → 人话（§B4 的表）。`mouse.*` / `web.*` 走前缀规则。 */
const TOOL_LABELS: Record<string, { zh: string; en: string }> = {
  bash: { zh: '执行命令', en: 'Run a command' },
  'mouse.click': { zh: '鼠标点击', en: 'Mouse click' },
  // #8 — agent tapbacks: without this the audit row fell back to the raw tool id
  // (`允许了 chat.react` / `Allowed chat.react`).
  'chat.react': { zh: '消息表情回应', en: 'Emoji reaction' },
  read: { zh: '文件读写', en: 'File access' },
  write: { zh: '文件读写', en: 'File access' },
  edit: { zh: '文件读写', en: 'File access' },
}

/** 前缀规则：`mouse.anything` → 鼠标操作，`web.anything` → 联网。 */
const PREFIX_LABELS: { prefix: string; label: { zh: string; en: string } }[] = [
  { prefix: 'mouse.', label: { zh: '鼠标操作', en: 'Mouse action' } },
  { prefix: 'web.', label: { zh: '联网', en: 'Network access' } },
]

/** 模式（`source`）→ 人话；未知的至少首字母大写（wave2 (c)：绝不再印裸 `ask`）。 */
const SOURCE_LABELS: Record<string, { zh: string; en: string }> = {
  yolo: { zh: '跳过模式', en: 'Skip mode' },
  auto: { zh: '自动模式', en: 'Auto mode' },
  user: { zh: '你手动确认', en: 'You approved it' },
  // (c) 真实审计行里最常见的 source：用户在确认框上做了决定。
  ask: { zh: '需要你确认', en: 'Needs your OK' },
  guardian: { zh: '智能评审', en: 'Smart review' },
  'user-allow': { zh: '你手动确认', en: 'You approved it' },
  'user-deny': { zh: '你拒绝了', en: 'You denied it' },
  'user-timeout': { zh: '确认超时', en: 'Approval timed out' },
  allowlist: { zh: '永久允许列表', en: 'Permanent allowlist' },
  denylist: { zh: '永久禁止列表', en: 'Deny rule' },
  unattended: { zh: '无人值守拦截', en: 'Blocked unattended' },
}

/**
 * 保持原样的 source id：`rules` 是上游 Layer-0 的稳定 id，活动页以外还有按 id 前缀
 * 匹配的地方（`activityIpc.selfcheck.mjs` 的「source 'rules' 原样透出」），改文案会
 * 连带打断别的面。其余未知 source 一律走首字母大写。
 */
const VERBATIM_SOURCE_IDS = new Set(['rules'])

/**
 * 已知审计原因 → 人话。key 用 `reasonKey()` 规范化（小写 + 去掉所有空白），
 * 这样 `允许 (allow)` 与 `允许(allow)` 两条野外变体命中同一条。
 */
const REASON_LABELS: Record<string, { zh: string; en: string }> = {
  userdenied: { zh: '你拒绝了', en: 'you denied it' },
  'runpermission允许(allow)': { zh: '允许', en: 'allowed' },
}

/** 纯噪声的原因：只显示模式，别再重复一遍英文缩写（同上，按规范化 key 比对）。 */
const NOISE_REASON_KEYS = new Set(['runpermission跳过(skip)'])

/** 原因的规范化 key：小写 + 去掉所有空白（不改变语义，只让变体归一）。 */
function reasonKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '')
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** CJK 字符（含扩展 A / 兼容区 / 假名）：用来判定「要不要补中英文之间的空格」。 */
const CJK_CHAR_RE = /[\u3005\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/
/** 拉丁字母或数字（目标文件名 / 命令名 / host 都落在这里）。 */
const LATIN_CHAR_RE = /[A-Za-z0-9]/

/**
 * (a) 中文排版：CJK 与相邻的拉丁字母/数字之间补一个空格。
 * **只在一句话的最后做一次**（模板里不手写空格），所以：
 *   「修改了report.docx的内容」→「修改了 report.docx 的内容」
 * 已有的空格不会重复补（相邻判定看的是紧贴的两字符），全角标点（`（）`）不算 CJK
 * 字母，所以「操作了鼠标（npm）」保持不动。脏输入（非字符串 / 空串）⇒ 空串。
 */
export function cjkLatinSpaced(sentence: unknown): string {
  const input = text(sentence)
  if (input === '') return ''
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const cur = input[i]
    out += cur
    const next = input[i + 1]
    if (next === undefined) break
    if (
      (CJK_CHAR_RE.test(cur) && LATIN_CHAR_RE.test(next)) ||
      (LATIN_CHAR_RE.test(cur) && CJK_CHAR_RE.test(next))
    ) {
      out += ' '
    }
  }
  return out
}

/** 文件名后缀：`.` 后面 1..8 个词字符（`docx` / `ts` / `xlsx` …）。 */
const FILE_EXT_RE = /\.[A-Za-z0-9_]{1,8}$/
/**
 * web 家族自己的「顶层域」名单：`example.com` 的 `.com` 也满足「1..8 个词字符」，
 * 但它显然是网址不是文件。只有「末段是常见 TLD」才算 host —— `docx`/`ts`/`md`
 * 这些真扩展名不在名单里，所以不会误伤。
 */
const HOST_TLDS = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'co', 'ai', 'app', 'dev', 'info',
  'biz', 'xyz', 'site', 'online', 'tech', 'store', 'cloud', 'page', 'link', 'top', 'space',
  'website', 'host', 'news', 'blog', 'shop', 'name', 'pro', 'mobi', 'asia',
  'cn', 'uk', 'de', 'jp', 'fr', 'ru', 'us', 'ca', 'au', 'br', 'in', 'kr', 'es', 'it', 'nl',
  'se', 'no', 'ch', 'at', 'pl', 'tr', 'tw', 'hk', 'sg', 'nz', 'za', 'mx', 'ar', 'eu',
])

/** 看着像 host（web 家族拥有它）⇒ true。带 scheme / `www.` / 末段是常见 TLD。 */
export function looksLikeHost(value: unknown): boolean {
  const lower = text(value).replace(/\s+/g, ' ').trim().toLowerCase()
  if (lower === '') return false
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(lower) || lower.startsWith('www.')) return true
  const labels = lower.split('.')
  if (labels.length < 2) return false
  const last = labels[labels.length - 1]
  return /^[a-z]{2,24}$/.test(last) && HOST_TLDS.has(last)
}

/**
 * (b) 文件名样目标：basename 带 `.扩展名`（1..8 个词字符），且**不是** web 家族的
 * host。`report.docx` / `Q3 报告.xlsx` ⇒ true；`npm` / `***` / `某个文件` ⇒ false；
 * `example.com` ⇒ false（它是 `.com` 的 host，web 家族拥有它，不能长出「文件」名词）。
 */
export function looksLikeFileName(value: unknown): boolean {
  const flat = text(value).replace(/\s+/g, ' ').trim()
  if (flat === '') return false
  const parts = flat.split(/[\\/]/).filter((p) => p !== '')
  const leaf = parts.length > 0 ? parts[parts.length - 1] : ''
  if (!leaf) return false
  if (looksLikeHost(leaf)) return false
  return FILE_EXT_RE.test(leaf)
}

/**
 * 文件家族模板里的「文件」名词：zh 前缀一个空格（配合 (a) 的排版），en 为空串 ——
 * 英文动词（Read / Edited / Blocked editing）本身已经说明这是文件，再追加 file 会
 * 变成「Edited port.docx file」这种机器胶水，且与验收口径 'Edited report.docx' 冲突。
 */
const FILE_NOUN = { zh: ' 文件', en: '' }

function fileNounFor(target: string, locale: ApprovalLocale): string {
  return looksLikeFileName(target) ? FILE_NOUN[locale] : ''
}

/** 从未知工具名里削出可读的一段：去 `plugin_`、`_`→空格、折叠空白、去掉空段。 */
function cleanUnknownTool(raw: string): string {
  return raw
    .replace(/^plugin_/, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 工具名 → 人话。
 *
 * 顺序很重要：先认 `plugin_<pack>_<tool>`（包名里可能带 `-`，工具名里可能带 `_`），
 * 再认内置表，再认前缀表，最后才走「去前缀 + 下划线换空格」的兜底 —— 兜底永远
 * 返回非空串（连空串都能兜成 `未知操作`），title 因此不可能缺主语。
 */
export function prettyTool(toolName: string, locale: ApprovalLocale): string {
  const raw = text(toolName).trim()
  if (raw === '') return locale === 'en' ? 'Unknown action' : '未知操作'

  // plugin_<pack>_<tool> → `<pack> · <tool>`
  if (raw.startsWith('plugin_')) {
    const rest = raw.slice('plugin_'.length)
    const cut = rest.indexOf('_')
    if (cut > 0) {
      const pack = rest.slice(0, cut)
      const tool = rest.slice(cut + 1).replace(/_/g, ' ').trim()
      if (tool) return `${pack} · ${tool}`
    }
    const cleaned = cleanUnknownTool(raw)
    return cleaned || (locale === 'en' ? 'Unknown action' : '未知操作')
  }

  const builtin = TOOL_LABELS[raw]
  if (builtin) return builtin[locale]

  for (const rule of PREFIX_LABELS) {
    if (raw.startsWith(rule.prefix) && raw.length > rule.prefix.length) return rule.label[locale]
  }

  const cleaned = cleanUnknownTool(raw)
  return cleaned || (locale === 'en' ? 'Unknown action' : '未知操作')
}

/** reason → 人话；纯噪声 / 空串 ⇒ 空串（调用侧此时只显示模式）。 */
export function prettyReason(reason: string, locale: ApprovalLocale): string {
  const raw = text(reason).trim()
  if (raw === '') return ''
  const key = reasonKey(raw)
  if (NOISE_REASON_KEYS.has(key)) return ''
  // (d) 已知的英文审计黑话翻人话（含 `允许 (allow)` / `允许(allow)` 两条变体）。
  const known = REASON_LABELS[key]
  if (known) return known[locale]
  if (DANGER_DELETE.test(raw)) return locale === 'en' ? 'This deletes files' : '这个操作会删除文件'
  if (DANGER_SECRET.test(raw)) return locale === 'en' ? 'It touches credentials' : '涉及凭据'
  // 不认识的仍然原样透出（不猜）。
  return raw
}

/** 命中危险规则 ⇒ 一句短提示；否则 undefined（不写空串占位）。 */
function riskOf(reason: string, locale: ApprovalLocale): string | undefined {
  const raw = text(reason)
  if (DANGER_DELETE.test(raw)) return locale === 'en' ? 'This deletes files' : '这个操作会删除文件'
  if (DANGER_SECRET.test(raw)) return locale === 'en' ? 'It touches credentials' : '涉及凭据'
  return undefined
}

/** 未知 source 的兜底：至少首字母大写（'mode-xyz' ⇒ 'Mode-xyz'），绝不印裸小写词。 */
function titleCaseSource(raw: string): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat === '') return ''
  const first = flat[0]
  const head = /[a-z]/.test(first) ? first.toUpperCase() : first
  return head + flat.slice(1)
}

function sourceLabel(source: string, locale: ApprovalLocale): string {
  const raw = text(source).trim()
  if (raw === '') return ''
  const hit = SOURCE_LABELS[raw]
  if (hit) return hit[locale]
  if (VERBATIM_SOURCE_IDS.has(raw)) return raw
  return titleCaseSource(raw)
}

/**
 * target → 可读目标。脏值 / 空串 ⇒ 兜底文案；命中密钥词 ⇒ `***`（与
 * approvals.ts#sanitizeAuditTarget 同一规则，渲染端只负责显示）。
 */
const SECRET_TARGET_RE = /(token|key|secret|password|bearer)/i

export function prettyTarget(target: unknown, locale: ApprovalLocale, toolName = ''): string {
  const fallback = () => {
    const raw = text(toolName).trim().toLowerCase()
    if (SHELL_TOOL_RE.test(raw)) return raw || (locale === 'en' ? 'a command' : '某个命令')
    if (raw.startsWith('web.')) return locale === 'en' ? 'a site' : '某个网址'
    return locale === 'en' ? 'a file' : '某个文件'
  }
  const flat = text(target).replace(/\s+/g, ' ').trim()
  if (flat === '') return fallback()
  if (SECRET_TARGET_RE.test(flat)) return '***'
  // 防御式：即使盘上的行里塞了绝对路径，显示侧也只留 basename（spec：绝不写绝对路径）。
  const parts = flat.split(/[\\/]/).filter((p) => p !== '')
  const leaf = parts.length > 0 ? parts[parts.length - 1] : flat
  if (!leaf) return fallback()
  if (SECRET_TARGET_RE.test(leaf)) return '***'
  return leaf.length > APPROVAL_COPY_TARGET_MAX_CHARS ? leaf.slice(0, APPROVAL_COPY_TARGET_MAX_CHARS) : leaf
}

/** 一句话的两面：允许时「做了什么」，拒绝时「拦下了什么」。 */
interface SentenceParts {
  allow: { zh: string; en: string }
  deny: { zh: string; en: string }
}

/**
 * 内置工具名 → 句子模板（spec §4 Lane D-2 的三句规范句 + 同族工具）。
 * `{file}` 只有 file 家族（read/write/edit）带 —— web / shell / mouse 家族不许有，
 * 否则「执行了 npm 文件命令」这种病句会回来（wave2 (b)）。
 */
const SENTENCE_TEMPLATES: Record<string, SentenceParts> = {
  read: {
    allow: { zh: '读取了{target}{file}', en: 'Read {target}' },
    deny: { zh: '阻止了读取{target}{file}', en: 'Blocked reading {target}' },
  },
  write: {
    allow: { zh: '修改了{target}{file}的内容', en: 'Wrote to {target}' },
    deny: { zh: '阻止了修改{target}{file}的内容', en: 'Blocked writing to {target}' },
  },
  edit: {
    allow: { zh: '修改了{target}{file}的内容', en: 'Edited {target}' },
    deny: { zh: '阻止了修改{target}{file}的内容', en: 'Blocked editing {target}' },
  },
  bash: {
    allow: { zh: '执行了{target}命令', en: 'Ran the {target} command' },
    deny: { zh: '阻止了执行{target}命令', en: 'Blocked running the {target} command' },
  },
  'mouse.click': {
    allow: { zh: '点击了{target}', en: 'Clicked {target}' },
    deny: { zh: '阻止了点击{target}', en: 'Blocked clicking {target}' },
  },
}

/** 前缀规则（与 PREFIX_LABELS 平行，只是这里要出句子）。 */
const SENTENCE_PREFIXES: { prefix: string; parts: SentenceParts }[] = [
  {
    prefix: 'web.',
    parts: {
      allow: { zh: '允许联网访问{target}', en: 'Accessed {target} over the network' },
      deny: { zh: '阻止了联网访问{target}', en: 'Blocked network access to {target}' },
    },
  },
  {
    prefix: 'mouse.',
    parts: {
      allow: { zh: '操作了鼠标（{target}）', en: 'Moved the mouse ({target})' },
      deny: { zh: '阻止了鼠标操作（{target}）', en: 'Blocked a mouse action ({target})' },
    },
  },
]

/** shell 族（pi 叫 `bash`，插件可能是 `plugin_*_shell` / `run_command`）。 */
const SHELL_TOOL_RE = /(?:^|_)(?:bash|shell|sh|cmd|powershell|pwsh|exec|terminal|run_command|run_terminal_cmd)$/i

function sentencePartsFor(toolName: string): SentenceParts | null {
  const raw = text(toolName).trim()
  if (raw === '') return null
  const builtin = SENTENCE_TEMPLATES[raw]
  if (builtin) return builtin
  for (const rule of SENTENCE_PREFIXES) {
    if (raw.startsWith(rule.prefix) && raw.length > rule.prefix.length) return rule.parts
  }
  if (SHELL_TOOL_RE.test(raw)) return SENTENCE_TEMPLATES['bash']
  return null
}

/**
 * 一行审批审计 → 一句人话（title）+ 模式/原因（detail）+ 可能的风险（risk）。
 * **永不抛**：脏输入（非字符串、空串、未知 source、脏 target）都落在一个确定的句子里。
 *
 * 拒绝的那一行不是「做了 X」而是「拦下了 X」—— 说清实际发生了什么。
 */
export function approvalCopy(row: ApprovalCopyInput, locale: ApprovalLocale): ApprovalCopy {
  const loc: ApprovalLocale = locale === 'en' ? 'en' : 'zh'
  const allow = row?.allow === true
  const toolName = text(row?.toolName)
  const parts = sentencePartsFor(toolName)
  // 没有 target 时的兜底要看工具族：shell 说「bash」，联网说「这个网址」，
  // 文件类说「某个文件」—— 「执行了某个文件命令」是句病句。
  const rawTarget = (row as { target?: unknown } | null | undefined)?.target
  const target = prettyTarget(rawTarget, loc, toolName)
  // 认识这个工具 ⇒ 一句自然语句；不认识 ⇒ 退回「允许了/拒绝了 <工具名>」的兜底
  // （兜底永远非空，title 因此不可能缺主语）。
  // (b) 文件名目标才带「文件」名词；(a) 排版在最后统一补一次空格。
  const filePart = fileNounFor(target, loc)
  const rawTitle = parts
    ? (allow ? parts.allow[loc] : parts.deny[loc])
        // 先填 {file} 再填 {target}（用函数式替换：目标里带 `$&` / `{file}` 也不会被当成模式）。
        .replace('{file}', () => filePart)
        .replace('{target}', () => target)
    : allow
      ? loc === 'en'
        ? `Allowed ${prettyTool(toolName, loc)}`
        : `允许了 ${prettyTool(toolName, loc)}`
      : loc === 'en'
        ? `Denied ${prettyTool(toolName, loc)}`
        : `拒绝了 ${prettyTool(toolName, loc)}`
  const title = cjkLatinSpaced(rawTitle)

  const mode = sourceLabel(text(row?.source).trim(), loc)
  const reason = prettyReason(text(row?.reason), loc)
  const detail = reason ? `${mode} · ${reason}` : mode
  const risk = riskOf(text(row?.reason), loc)

  return risk === undefined ? { title, detail } : { title, detail, risk }
}
