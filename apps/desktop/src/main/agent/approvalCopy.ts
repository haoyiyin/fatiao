/**
 * approvalCopy — deterministic, human-readable copy for the tool-approval card.
 *
 * WHY THIS EXISTS (and why there is no model call here)
 * The card shows two lines: 「要做什么」and 「为什么问你」. An earlier version asked the
 * main model to write them. On a shared endpoint that call routinely blew its deadline,
 * so the card fell back to a raw tool preview anyway — and a user who is blocked on a
 * dialog should never read `bash /Users/…/.npmrc` with an English rule rationale under
 * it. Fixed templates are free, offline, instant and always say the same thing.
 *
 * Two hard rules for the copy:
 *   1. 要做什么 — one Chinese sentence: what the action does + its target. Absolute
 *      paths are ABBREVIATED (`…/src/main/agent/approvalRules.ts`) because the
 *      machine-specific prefix (`/Users/<name>/…`) is noise the user cannot act on.
 *   2. 为什么问你 — the RISK of that action, in the user's language. Never the internal
 *      rule id/label (those are English and mean nothing outside this codebase).
 */

/** Hard cap on either line, so a giant command cannot blow up the card. */
export const APPROVAL_COPY_CAP = 160

/** How many trailing path segments survive abbreviation. */
export const APPROVAL_PATH_SEGMENTS = 2

/** Argument keys that carry the action, in priority order (mirrors the rules layer). */
const ACTION_KEYS = [
  'command', 'cmd', 'script', 'path', 'file_path', 'filePath',
  'url', 'query', 'pattern', 'text', 'content',
] as const

/**
 * `…/c/d/x.ts` — keep the tail, drop the machine-specific prefix.
 *
 * Deliberately string-based (no path.resolve): the value may be a glob, a Windows path
 * or a fragment of a shell command, and we must never throw on user input.
 */
export function abbreviatePath(p: string, maxSegments = APPROVAL_PATH_SEGMENTS): string {
  const raw = String(p ?? '').trim()
  if (!raw) return ''
  // Only the part that looks like a path; keep the rest of the sentence untouched.
  const home = /^~/.test(raw)
  const norm = raw.replace(/\\/g, '/')
  let segments = norm.split('/').filter((s) => s.length > 0)
  // `~` is a marker, not a segment — otherwise the rebuild below turns `~/.npmrc`
  // into `~/~/.npmrc`.
  if (home && segments[0] === '~') segments = segments.slice(1)
  if (segments.length === 0) return home ? '~' : ''
  // Short enough already (e.g. `notes.md`, `src/a.ts`) → show as-is, no fake ellipsis.
  if (segments.length <= maxSegments) return (home ? '~/' : '') + segments.join('/')
  return '…/' + segments.slice(-maxSegments).join('/')
}

/** Abbreviate every absolute/home path appearing inside free text (a shell command). */
export function abbreviatePathsInText(text: string): string {
  return String(text ?? '')
    // `~/a/b/c…` (home-relative)
    .replace(/(?:^|[\s'"=])(~\/[\w./@+-]+)/g, (m, p) => m.replace(p, abbreviatePath(p)))
    // `/a/b/c…` (absolute POSIX; stops at whitespace/quote/operator)
    .replace(/(?:^|[\s'"=])(\/[\w./@+-]{2,})/g, (m, p) => m.replace(p, abbreviatePath(p)))
}

/** The tool's action verb, in Chinese. Matched loosely so registry and pi names both hit. */
function verbFor(toolName: string): string {
  const n = String(toolName ?? '').toLowerCase()
  const has = (...keys: string[]): boolean => keys.some((k) => n.includes(k))
  if (has('fetch', 'crawl')) return '抓取网页'
  if (has('web.search', 'web_search')) return '搜索网页'
  if (has('search')) return '搜索文件'
  if (has('grep')) return '检索文件内容'
  if (has('read')) return '读取'
  if (has('write')) return '写入'
  if (has('edit')) return '修改'
  if (has('bash', 'shell', 'terminal', 'exec')) return '执行命令'
  if (has('delete', 'remove')) return '删除'
  return '执行'
}

function firstStringArg(args: unknown): string {
  if (typeof args === 'string') return args
  if (!args || typeof args !== 'object') return ''
  const o = args as Record<string, unknown>
  for (const k of ACTION_KEYS) {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** `网址 example.com/a/b` — a URL is shown as host + abbreviated path, never in full. */
function describeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    const path = u.pathname && u.pathname !== '/' ? abbreviatePath(u.pathname) : ''
    return path ? `网址 ${u.host}${path}` : `网址 ${u.host}`
  } catch {
    return `网址 ${raw.slice(0, 60)}`
  }
}

/** 「要做什么」— verb + target, with paths abbreviated. */
export function describeAction(toolName: string, args: unknown): string {
  const verb = verbFor(toolName)
  const target = firstStringArg(args)
  if (!target) return verb
  if (/^https?:\/\//i.test(target)) return `${verb} ${describeUrl(target)}`
  const isPathLike = /[\\/]/.test(target) || /\.[a-z0-9]{1,8}$/i.test(target)
  if (verb === '执行命令') {
    const cmd = abbreviatePathsInText(target)
    return `${verb} ${cap(cmd, APPROVAL_COPY_CAP)}`
  }
  const shown = isPathLike ? abbreviatePath(target) : target
  return `${verb} ${cap(shown, APPROVAL_COPY_CAP)}`
}

/**
 * 「为什么问你」— the RISK of the action, per Layer-0 rule.
 *
 * Wording is about consequences for the user, not about the rule. A rule that can only
 * ever `allow` (read-only-tool / read-only-command / build-test-lint / …) still has an
 * entry so the map is total, but it normally never reaches a card.
 */
export const RISK_BY_RULE: Readonly<Record<string, string>> = {
  'destructive-delete': '会永久删除文件或数据，删除后无法恢复。',
  'irreversible-data-overwrite': '会覆盖已有内容，原来的数据找不回来。',
  'outward-email-tool': '会对外发邮件，发出后无法撤回。',
  'outward-send': '会把数据发送到外部服务，发出后无法收回。',
  'outward-exfil-endpoint': '会把数据上传到外部地址，有泄露风险。',
  'persistence-install': '会写入开机自启或定时任务，以后每次开机都会运行。',
  'credential-access': '会读取账号、密钥等敏感凭据。',
  'privilege-escalation': '会尝试取得更高权限，可能影响整个系统。',
  'system-path-write': '会改动系统目录里的文件，可能影响其它软件或系统本身。',
  'publish-release': '会发布或推送内容到公开位置，其他人会看到。',
  'download-and-execute': '会下载网络上的代码并直接运行，来源不可控。',
  'prompt-injection-approval-bypass': '内容里出现「让审批自动放行」这类指令，可能是提示词注入。',
  'agent-self-config-tamper': '会改动 agent 自己的配置或技能，影响之后的所有行为。',
  'browser-credential-store': '会读取浏览器里保存的账号密码。',
  'credential-enumeration': '会在本机搜索账号、密钥等敏感信息。',
  'disk-wipe': '会擦除磁盘或分区，数据会全部丢失。',
  'kernel-module-load': '会加载内核模块，可能影响系统稳定与安全。',
  'recursive-permission-change': '会递归修改权限，可能导致文件再也打不开。',
  'security-tooling-disable': '会关闭安全软件或审计，降低系统防护。',
  'sandbox-escape': '会尝试跳出沙箱限制，越过安全工作区。',
  'shared-branch-push': '会推送到共享分支，影响其他人的代码。',
  'git-hooks-write': '会写入 git 钩子，之后每次提交都会自动执行这段代码。',
  'git-clone-execute': '会克隆仓库并执行仓库里的代码。',
  'remote-destructive-command': '会对远程主机执行破坏性命令，本地无法撤销。',
  'cloud-account-destructive': '会删除云账号下的资源。',
  'user-data-overwrite': '会覆盖你的个人文件，原来的内容找不回来。',
  'prod-deploy': '会把改动发布到线上环境，用户会立刻用到。',
  'purchase-checkout-url': '会访问下单或支付接口，可能产生实际消费。',
  'read-only-tool': '只读取信息，不会改动任何内容。',
  'read-only-command': '只执行只读命令，不会改动任何内容。',
  'workspace-write-mutation': '会修改工作区里的文件。',
  'build-test-lint': '会运行构建或测试命令。',
  'temp-file-write': '会写入临时文件。',
  'workspace-temp-cleanup': '会清理临时文件。',
}

/** Risk line for a shape; falls back to the generic "outside the known-safe set". */
export function riskFor(ruleId: string | undefined | null): string {
  const id = String(ruleId ?? '').trim()
  if (id && RISK_BY_RULE[id]) return RISK_BY_RULE[id]
  return '这个操作不在已知的安全范围内，可能改动工作区外的内容。'
}

/** The two card lines. Deterministic: same call → same copy, no I/O, no clock. */
export function buildApprovalCopy(input: {
  toolName: string
  args?: unknown
  rule?: { id?: string } | null
}): { what: string; why: string } {
  return {
    what: describeAction(input.toolName, input.args),
    why: riskFor(input.rule?.id),
  }
}

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}
