/**
 * approvalCopy.ts — 把审批审计行翻成人话（lane B2-b，spec §B4）。
 *
 * 真实数据长这样：
 *   {"ts":1792838341521,"toolName":"plugin_agent-phone_numbers","allow":true,
 *    "source":"yolo","reason":"run permission 跳过 (skip)"}
 *
 * 拿这行给用户看等于没给。本模块只做一件事：把它变成
 *   title  = 「允许了 agent-phone · numbers」
 *   detail = 「跳过模式」            （reason 是纯噪声时就只留模式）
 *   risk   = 「这个操作会删除文件」   （命中危险规则才有）
 *
 * 硬约束：
 *  1. **纯函数**：没有 IO、没有 electron、不读时钟、不读 locale 全局 —— 同一个入参
 *     永远出同一个结果，`approvalCopy.selfcheck.mjs` 在普通 node 里直接打。
 *  2. **绝不抛**：工具名可以是任何脏字符串（空串 / 裸 `_` / 超长 / 非字符串），
 *     未知 source、空 reason 都要有确定输出。
 *  3. **不糊弄**：未知工具名去 `plugin_` 前缀、`_` 换空格，绝不回一个空标题。
 */

export interface ApprovalCopy {
  title: string
  detail: string
  risk?: string
}

export type ApprovalLocale = 'zh' | 'en'

/** 输入只取这四列（审计行的白名单正好也是这四个）。 */
export interface ApprovalCopyInput {
  toolName: string
  allow: boolean
  source: string
  reason: string
}

/** 危险原因的关键词表：命中的给一句短风险提示（§B4 逐条照抄）。 */
const DANGER_DELETE = /rm\s*-rf|delete|remove/i
const DANGER_SECRET = /credential|secret|key/i

/** 内置工具名 → 人话（§B4 的表）。`mouse.*` / `web.*` 走前缀规则。 */
const TOOL_LABELS: Record<string, { zh: string; en: string }> = {
  bash: { zh: '执行命令', en: 'Run a command' },
  'mouse.click': { zh: '鼠标点击', en: 'Mouse click' },
  read: { zh: '文件读写', en: 'File access' },
  write: { zh: '文件读写', en: 'File access' },
  edit: { zh: '文件读写', en: 'File access' },
}

/** 前缀规则：`mouse.anything` → 鼠标操作，`web.anything` → 联网。 */
const PREFIX_LABELS: { prefix: string; label: { zh: string; en: string } }[] = [
  { prefix: 'mouse.', label: { zh: '鼠标操作', en: 'Mouse action' } },
  { prefix: 'web.', label: { zh: '联网', en: 'Network access' } },
]

/** 模式（`source`）→ 人话；未知的原样透出（原样才是「不猜」）。 */
const SOURCE_LABELS: Record<string, { zh: string; en: string }> = {
  yolo: { zh: '跳过模式', en: 'Skip mode' },
  auto: { zh: '自动模式', en: 'Auto mode' },
  user: { zh: '你手动确认', en: 'You approved it' },
}

/** 纯噪声的原因：只显示模式，别再重复一遍英文缩写。 */
const NOISE_REASONS = new Set(['run permission 跳过 (skip)', 'run permission 跳过(skip)'])

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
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
  if (raw === '' || NOISE_REASONS.has(raw)) return ''
  if (DANGER_DELETE.test(raw)) return locale === 'en' ? 'This deletes files' : '这个操作会删除文件'
  if (DANGER_SECRET.test(raw)) return locale === 'en' ? 'It touches credentials' : '涉及凭据'
  return raw
}

/** 命中危险规则 ⇒ 一句短提示；否则 undefined（不写空串占位）。 */
function riskOf(reason: string, locale: ApprovalLocale): string | undefined {
  const raw = text(reason)
  if (DANGER_DELETE.test(raw)) return locale === 'en' ? 'This deletes files' : '这个操作会删除文件'
  if (DANGER_SECRET.test(raw)) return locale === 'en' ? 'It touches credentials' : '涉及凭据'
  return undefined
}

function sourceLabel(source: string, locale: ApprovalLocale): string {
  const hit = SOURCE_LABELS[source]
  return hit ? hit[locale] : source
}

/**
 * 一行审批审计 → 可读的三段。**永不抛**：脏输入（非字符串、空串、未知 source）
 * 都落在一个确定的句子上。
 */
export function approvalCopy(row: ApprovalCopyInput, locale: ApprovalLocale): ApprovalCopy {
  const loc: ApprovalLocale = locale === 'en' ? 'en' : 'zh'
  const allow = row?.allow === true
  const tool = prettyTool(text(row?.toolName), loc)
  const title = allow
    ? loc === 'en'
      ? `Allowed ${tool}`
      : `允许了 ${tool}`
    : loc === 'en'
      ? `Denied ${tool}`
      : `拒绝了 ${tool}`

  const mode = sourceLabel(text(row?.source).trim(), loc)
  const reason = prettyReason(text(row?.reason), loc)
  const detail = reason ? `${mode} · ${reason}` : mode
  const risk = riskOf(text(row?.reason), loc)

  return risk === undefined ? { title, detail } : { title, detail, risk }
}
