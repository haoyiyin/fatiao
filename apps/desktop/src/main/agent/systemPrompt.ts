/**
 * Fatiao Agent Prompt — version: template-owns-everything (kernel retired).
 *
 * Product: task chat → tools do work → ask_user when unclear → artifacts for deliverables.
 * Shell guidance is runtime-aware via buildSystemPrompt.
 *
 * 2026-09 (discuss/tool-stitching-in-prompt): the registry-generated kernel
 * prompt — the “可调工具” tool list, the Stage ladder, the disabled-family
 * attribution lines and the sandbox-permission-model section — is RETIRED.
 * Rationale:
 * - Tool discovery is owned by the API `tools` array (JSON Schema name +
 *   description per tool); disabled plugins' tools are unregistered
 *   (fail-closed bridge gates), so the model cannot see them at all.
 * - All tools are approval-free; Stage-2/3 were always-empty hooks.
 * - Sandbox enforcement is 100% code-side (restricted-token worker + fsJail
 *   + token self-test); the prompt described modes that no code path ever
 *   routes to (every path hardcodes danger-full-access).
 *
 * The composed prompt is now: fatiao-prompt pack template (the ONLY product
 * copy — identity, reply language, intent split, artifacts, hard rules) +
 * per-plugin promptAppendix templates + runtime env facts + shell probe.
 * fail-open: if no pack template resolves, callers get runtime facts +
 * shell probe only (template-owns-everything per product decision B).
 */
import type { ShellRuntime } from './shellDetect'
import { listPluginCapabilities } from '../pluginHost/capabilityRegistry'
import { getPluginDetail } from '../pluginsStore'

/**
 * Format runtime facts (platform / shell) appended to the composed prompt.
 */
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
 * Resolve the editable fatiao-prompt pack template — the sole product copy
 * of the system prompt. Returns '' when the pack is missing/disabled or no
 * template resolves, so callers get a template-only prompt on any failure
 * (fail-open; never throws at spawn).
 */
export function resolvePromptTemplate(dataRoot: string | undefined): string {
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
    const out = template
    // stale {{TOKEN}} from old saved configs must not leak into the prompt
    return out.replace(/\{\{[A-Z0-9_]+\}\}/g, '')
  } catch {
    return ''
  }
}

/**
 * Production system prompt: pack template + appendix + runtime env + shell probe.
 *
 * Template-owns-everything (decision B): the fatiao-prompt pack template is
 * the sole product copy. When no template resolves (pack missing/disabled/
 * config.prompt='' / no declarer), the base is '' — callers get runtime env
 * + shell probe only. Enforcement (sandbox, deny list, enablement) lives in
 * code and never depended on this prompt.
 */
export function buildSystemPrompt(
  runtime?: ShellRuntime,
  kbs?: Array<{ id: string; name: string }>,
  dataRoot?: string,
  mounts: Record<string, unknown> = {},
): string {
  const base = [resolvePromptTemplate(dataRoot)].filter(Boolean).join('\n\n')
  const appendix = buildAppendixes(dataRoot, mounts, kbs)
  if (!runtime) return base + appendix
  const parts = [base, formatRuntimeEnv(runtime), shellProbeFor(runtime), appendix].filter(Boolean)
  return parts.join('\n')
}
