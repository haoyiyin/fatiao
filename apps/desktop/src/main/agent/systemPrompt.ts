/**
 * Fatiao Agent Prompt — version: actions-artifacts-only (workflow removed).
 *
 * Product: task chat → Stage-1 tools do work → ask_user when unclear → artifacts for deliverables.
 * Shell guidance is runtime-aware via buildSystemPrompt.
 *
 * The product copy (identity, reply-language, skills/plugins, intent split,
 * artifacts, sub-agents, hard rules) now lives in the fatiao-prompt pack
 * template (resources/plugins/fatiao-prompt/options.json default). KERNEL_PROMPT
 * keeps only the registry-generated tool list and the sandbox permission model;
 * the stitch of kernel + pack template arrives in a later step.
 */
import type { ShellRuntime } from './shellDetect'
import {
  STAGE1_FREE_TOOLS,
  AGENT_BRIDGE_DENY,
  WEB_TOOL_SET,
  BROWSER_TOOL_SET,
  KOFFI_TOOL_SET,
  CAPABILITY_TOOL_SETS,
} from './bridgePolicy'
import { ASK_MAX_QUESTIONS, ASK_OPTIONS_MAX, ASK_OPTIONS_MIN } from './askUserNormalize'
import { capabilityEnabled, listPluginCapabilities } from '../pluginHost/capabilityRegistry'
import type { CapabilityKey } from '../pluginHost/capabilityRegistry'
import { getPluginDetail } from '../pluginsStore'

// ── Generated tool lists（单源 bridgePolicy；prompt 内勿再手抄工具名）──

/** registry 点号 id → pi API 下划线 id（本地镜像 piTools.toApiToolName；避免 prompt 模块拉 registry/koffi 进沙箱 worker）。 */
function api(id: string): string {
  return id.replace('.', '_')
}
function apiList(ids: readonly string[]): string {
  return ids.map(api).join(' / ')
}

// Remaining koffi-related prefixes only; app/clipboard/system/file/browser families are
// now capability-gated and merged dynamically (see desktopFreeLine / familyStatusLine).
const DESKTOP_FREE = [...STAGE1_FREE_TOOLS].filter((id) =>
  ['window', 'vision'].some((p) => id.startsWith(`${p}.`)),
)
const FILE_ARTIFACT_FREE = [...STAGE1_FREE_TOOLS].filter((id) =>
  ['artifact', 'skill', 'knowledge', 'plugin'].some((p) => id.startsWith(`${p}.`)),
)

const TOOL_FREE_FILE_ARTIFACT = apiList(FILE_ARTIFACT_FREE)

/**
 * Stage-1 desktop free line. Static Stage-1 desktop tools are always present;
 * capability-gated families (clipboard/systemNotify) are merged in only when
 * their capability is enabled (no dataRoot → open). web/browser are handled on
 * their own lines; windowsOps is kept on its own Windows操作 status line so the
 * koffi family is listed exactly once (ON → 免批, OFF → 停用).
 */
function desktopFreeLine(dataRoot?: string): string {
  const ids: string[] = [...DESKTOP_FREE]
  for (const entry of CAPABILITY_TOOL_SETS) {
    if (entry.cap === 'web' || entry.cap === 'browser' || entry.cap === 'windowsOps') continue
    if (capabilityEnabled(dataRoot, entry.cap)) ids.push(...entry.set)
  }
  return apiList(ids)
}

/** One-line status for the five capability-gated tool families (剪贴板/桌面通知/联网搜索/内置浏览器/文件搜索). */
function familyStatusLine(dataRoot?: string): string {
  const rows: Array<[string, CapabilityKey]> = [
    ['剪贴板', 'clipboard'],
    ['桌面通知', 'systemNotify'],
    ['联网搜索', 'web'],
    ['内置浏览器', 'browser'],
    ['文件搜索', 'file'],
  ]
  return rows
    .map(([label, cap]) => {
      const on = capabilityEnabled(dataRoot, cap)
      return `${label}=${on ? '已启用（免批）' : '已停用（插件未启用，相关工具不可调）'}`
    })
    .join('；')
}
const TOOL_DENY = apiList(AGENT_BRIDGE_DENY)
export const ASK_LIMIT_TEXT = `（1～${ASK_MAX_QUESTIONS} 题，每题 ${ASK_OPTIONS_MIN}～${ASK_OPTIONS_MAX} 选项）`

export const INTENT_D_SELF_IMPROVE = `复杂多步桌面操作成功完成且套路可复用后（非纯问答/单步/琐碎），**不要 ask_user_question 问是否保存**，直接调用 **skill_author** 写入 agent/skills/<slug>/SKILL.md：
- slug：kebab-case，≤3 词
- description：一行「何时用」
- body：分节写清 When to Use / Procedure / Pitfalls / Verification
写完后回复用户**一句话**：技能已保存为 <slug>。/ 英文 "Skill saved as <slug>."
无草稿档：落盘即正式技能，下次会话加载。**禁止**说「草稿/未确认/不能用」。
琐碎/一次性/单步任务：**禁止**写技能。`

export const INTENT_D_ASK = `复杂多步桌面操作成功完成且套路可复用后（非纯问答/单步/琐碎），**至多一次** ask_user_question 「是否保存成技能以便下次复用？」/ "Save as a skill for next time?"：
- header：**保存技能** / "Save skill"（≤16 字符）
- options：保存成技能（推荐）/ 不需要（英文 "Save as a skill (recommended)" / "No, thanks"）
用户选保存 → 再写入 agent/skills/<slug>/SKILL.md；琐碎/一次性/单步任务：**禁止**问。`

export const INTENT_D_HEADING = '### D. 可复用技能 → 直接保存'
export const INTENT_D_HEADING_ASK = '### D. 可复用技能 → 询问用户'

/** Kernel prompt: registry-generated tool list + sandbox permission model. Product copy lives in the fatiao-prompt pack. */
/**
 * Builtin tool list on the always-free Stage-1 line. `read/bash/edit/write`
 * are always present; ask_user_question / todo / subagent are gated by the
 * matching plugin capability (open when no dataRoot yet).
 */
function kernelBuiltinsLine(dataRoot?: string): string {
  const builtins = ['read', 'bash', 'edit', 'write']
  if (capabilityEnabled(dataRoot, 'askUser')) builtins.push('ask_user_question')
  if (capabilityEnabled(dataRoot, 'todo')) builtins.push('todo')
  if (capabilityEnabled(dataRoot, 'subagent'))
    builtins.push('Agent', 'get_subagent_result', 'steer_subagent')
  return `- 内置：${builtins.join(' / ')}`
}

/** Kernel prompt: registry-generated tool list + sandbox permission model. */
export function buildKernelPrompt(dataRoot?: string): string {
  const koffiOn = capabilityEnabled(dataRoot, 'windowsOps')
  const webTools = capabilityEnabled(dataRoot, 'web')
    ? apiList(WEB_TOOL_SET)
    : '已停用（插件未启用，相关工具不可调）'
  const browserTools = capabilityEnabled(dataRoot, 'browser')
    ? apiList(BROWSER_TOOL_SET)
    : '已停用（插件未启用，相关工具不可调）'
  // koffi family listed once here (Windows操作 line only). ON → tool list + 免批;
  // OFF → 停用 copy, tool names omitted. Keeps the family present exactly once.
  const koffiTools = koffiOn
    ? `${apiList(KOFFI_TOOL_SET)}；已启用（免批）`
    : '已停用（插件未启用，相关工具不可调）'
  return `## 可调工具（清单由注册表自动生成，勿手抄）

**免批准（Stage-1）：**
- 桌面操作（剪贴板/通知/窗口查询/视觉）：${desktopFreeLine(dataRoot)}
- 上网与搜索：${webTools}
- 内置浏览器：${browserTools}
- 文件与产物：${TOOL_FREE_FILE_ARTIFACT}
- ${kernelBuiltinsLine(dataRoot)}
- Windows操作（mouse/key/vision/window/提示音）：${koffiTools}
- 剪贴板/桌面通知/联网搜索/内置浏览器/文件搜索（随插件启用）：${familyStatusLine(dataRoot)}

**需批准（Stage-2/3）：** 无静态固定清单；运行时 \`plugin.<slug>.*\` 实例工具仍需审批。
→ 直接 function call；UI 弹批准框；用户批准后才真执行；拒绝 → tool error。
**禁止**因「需批准」就谎称「无 mouse 权限/无工具」。无批准 ≠ 无工具。
**永不**：${TOOL_DENY}。Stage-1 免批。

## 沙箱权限模型（三种模式）
- **read-only（只读）**：禁止写入（write/edit/bash 写文件被拒）；Stage-2/3 桌面工具（mouse/key/窗口写操作等）直接拒绝。
- **workspace-write（工作区可写）**：文件效果限制在会话目录内，越界写入被拒。例外：制作技能可写 agent/skills/<slug>/（说明书，非任意盘）。
- **danger-full-access（完全访问）**：无文件限制。
- 批准策略（approval）：**ask** = 敏感工具弹批准框，批准后才执行；**never** = 自动放行（无人值守）。拒绝 ≠ 无工具，勿谎称无权限。`
}

/** Default kernel prompt (dataRoot unset → all capabilities open). */
export const KERNEL_PROMPT = buildKernelPrompt()

function formatRuntimeEnv(runtime: ShellRuntime): string {
  const shell = runtime.shellPath ?? 'unresolved'
  return [
    '## Runtime env (facts; do not invent conflicting OS claims)',
    `- platform: ${runtime.platform}  arch: ${runtime.arch}`,
    `- bash tool shell: ${shell} (${runtime.shellSource})`,
    `- ${runtime.note}`,
  ].join('\n')
}

const SHELL_PROBE_COMMON = `## Shell / command probe (hard rules)
- bash 在工具列表中；一次性命令优先 bash。
- **先探测再断言：** 路径/命令不明 → 先小 read/bash，看 stderr/exit 再改。**禁止**在未失败的 tool 调用前声称「机器没有 shell/bash/PowerShell/命令行」。
- **试错：** tool 报错 → 按错误改命令（拼写/路径/flag）。同一命令连续失败 8 次会被系统硬性停止（此时必须换方案或报告，勿重试）。`

const SHELL_PROBE_FULL = `${SHELL_PROBE_COMMON}
- **Windows (platform=win32)：** 外层是 bash（Git Bash/MSYS）。要 PowerShell/cmd 原生能力时在 bash 内显式调用，例如：
  powershell.exe -NoProfile -Command "..."
  cmd.exe /c "..."
  勿默认用户只有 Unix 工具，也勿把 bash tool 当成 cmd。
- 非 Windows：优先 POSIX；bash 缺失时 pi 可能用 sh — 仍先探测。
- 命令勿写密钥。`

const SHELL_PROBE_CMD = `${SHELL_PROBE_COMMON}
- **Windows sandbox (platform=win32, bash tool = cmd.exe)：** 外层是 cmd.exe /d /s /c，不是 Git Bash。用 cmd 语法：
  echo hello
  dir
  type file.txt
  powershell.exe -NoProfile -Command "..."
  禁止 bash 操作符（&& 、; 、tail）当外层语法。禁止再包一层 cmd.exe /c（已经是 cmd）。
- 命令勿写密钥。`

function shellProbeFor(runtime: ShellRuntime): string {
  return runtime.platform === 'win32' && runtime.shellSource === 'cmd'
    ? SHELL_PROBE_CMD
    : SHELL_PROBE_FULL
}

/**
 * Generic per-session prompt appendix (S1.6c).
 *
 * Every enabled plugin may declare `capabilities.promptAppendix.template`.
 * Each such template is rendered with the placeholder set below and the
 * outputs are concatenated into the system prompt.
 *
 * Placeholders:
 *   {{kbs}}            → JSON string of the kb list items (id/name)
 *   {{mounts.<type>}}  → JSON string of that mount value
 * Unknown placeholders render as empty string (never throw).
 *
 * When no enabled plugin declares a promptAppendix, the appendix is empty —
 * the KB section now lives in the fatiao-knowledge pack manifest (S1.6c), so
 * knowledgeBaseIds is no longer the primary input.
 */
export function buildAppendixes(
  dataRoot: string | undefined,
  mounts: Record<string, unknown> = {},
  kbs?: Array<{ id: string; name: string }>,
): string {
  const declared =
    dataRoot === undefined
      ? []
      : listPluginCapabilities(dataRoot).filter(
          (r) => r.capabilities.promptAppendix?.template,
        )
  if (declared.length === 0) {
    // S1.6c: no declaring plugin → empty appendix; KB text lives in the pack
    // manifest (fatiao-knowledge promptAppendix template).
    return ''
  }
  const kbsJson = JSON.stringify(kbs ?? [])
  return declared
    .map((r) => renderTemplate(r.capabilities.promptAppendix!.template, kbsJson, mounts))
    .join('\n')
}

function renderTemplate(
  tpl: string,
  kbsJson: string,
  mounts: Record<string, unknown>,
): string {
  return tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, raw: string) => {
    const key = raw.trim()
    if (key === 'kbs') return kbsJson
    if (key.startsWith('mounts.')) {
      const type = key.slice('mounts.'.length)
      const v = mounts[type]
      return v === undefined ? '' : JSON.stringify(v)
    }
    return ''
  })
}

/**
 * Resolve the editable fatiao-prompt pack template and stitch it after the
 * kernel prompt. Returns '' when the pack is missing/disabled or no template
 * resolves, so callers always get a kernel-only prompt on any failure
 * (fail-open; never throws at spawn).
 */
export function resolvePromptTemplate(
  dataRoot: string | undefined,
  selfImproveWanted: boolean,
): string {
  try {
    if (!dataRoot) return ''
    const declarers = listPluginCapabilities(dataRoot)
      .filter((r) => r.capabilities && r.capabilities.prompt === true)
      .map((r) => r.slug)
      .sort()
    const winner = declarers[0]
    if (!winner) return ''
    const d = getPluginDetail(dataRoot, winner)
    if (!d || d.enabled !== true) return ''
    const cfgPrompt =
      d.config && typeof d.config.prompt === 'string' ? d.config.prompt : undefined
    const template =
      cfgPrompt !== undefined
        ? cfgPrompt
        : String(
            (Array.isArray(d.options)
              ? d.options.find((o) => o.key === 'prompt')?.default
              : undefined) ?? '',
          )
    // ASK limits were plain-value interpolations in the old constant — replace
    // unconditionally (user may delete them from the template; absence is harmless).
    let out = template
      .replace(/\{\{ASK_LIMIT_TEXT\}\}/g, ASK_LIMIT_TEXT)
      .replace(/\{\{ASK_OPTIONS_MIN\}\}/g, String(ASK_OPTIONS_MIN))
      .replace(/\{\{ASK_OPTIONS_MAX\}\}/g, String(ASK_OPTIONS_MAX))
    if (!out.includes('{{INTENT_D_HEADING}}') && !out.includes('{{INTENT_D_BODY}}')) {
      return out
    }
    const heading = selfImproveWanted ? INTENT_D_HEADING : INTENT_D_HEADING_ASK
    const body = selfImproveWanted ? INTENT_D_SELF_IMPROVE : INTENT_D_ASK
    return out
      .replace(/\{\{INTENT_D_HEADING\}\}/g, heading)
      .replace(/\{\{INTENT_D_BODY\}\}/g, body)
  } catch {
    return ''
  }
}

/** Production system prompt: kernel + runtime env + shell probe rules. */
export function buildSystemPrompt(
  runtime?: ShellRuntime,
  selfImproveOn: boolean = true,
  kbs?: Array<{ id: string; name: string }>,
  dataRoot?: string,
  mounts: Record<string, unknown> = {},
): string {
  const base = buildKernelPrompt(dataRoot) + '\n\n' + resolvePromptTemplate(dataRoot, selfImproveOn)
  const appendix = buildAppendixes(dataRoot, mounts, kbs)
  if (!runtime) return base + appendix
  return `${base}\n${formatRuntimeEnv(runtime)}\n\n${shellProbeFor(runtime)}\n${appendix}`
}
