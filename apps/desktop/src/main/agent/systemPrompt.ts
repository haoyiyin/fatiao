/**
 * Fatiao Agent Prompt — version: template-owns-everything (kernel retired).
 *
 * Product: task chat → tools do work → ask_user when unclear → artifacts for deliverables.
 *
 * 2026-09 (discuss/tool-stitching-in-prompt): the registry-generated kernel
 * prompt — the “可调工具” tool list, the Stage ladder and disabled-family
 * attribution lines — is RETIRED.
 * Rationale:
 * - Tool discovery is owned by the API `tools` array (JSON Schema name +
 *   description per tool); disabled plugins' tools are unregistered
 *   (fail-closed bridge gates), so the model cannot see them at all.
 * - All tools pass bridge policy; unknown tools are denied.
 * - Sandbox enforcement is 100% code-side (restricted-token worker + fsJail
 *   + token self-test); the prompt described modes that no code path ever
 *   routes to (every path hardcodes danger-full-access).
 *
 * 2026-09 (second cut): runtime env facts and shell probe rules are RETIRED
 * too — OS/shell guidance duplicated what the bash tool description already
 * carries, and per-session facts belonged to code, not prompt. The composed
 * prompt is now: prompt pack template (the ONLY product copy) + per-plugin
 * promptAppendix templates.
 * fail-open: if no pack template resolves, callers get appendixes only
 * (template-owns-everything per product decision B).
 */
import { listPluginCapabilities } from '../pluginHost/capabilityRegistry'
import { getPluginDetail } from '../pluginsStore'
import { DEFAULT_BOT_ID, type BotRecord } from '../bots/types'
import { getBot } from '../bots/store'

/**
 * Render bot context into system prompt.
 *
 * Product decision: the target bot's identity (name + soul) is part of every
 * run's system prompt. The soul text is user-configured and may be large; we
 * never interpolate it directly into code paths — only into the prompt string.
 * Prompt length remains bounded by the template mechanism; the soul semantics
 * are preserved exactly as the user wrote them.
 */
export function resolveBotContext(dataRoot?: string, botId?: string): string {
  if (!dataRoot || !botId) return ''
  try {
    const bot = getBot(dataRoot, botId)
    if (!bot) return ''
    const lines: string[] = []
    lines.push(`# Bot Identity`)
    lines.push(`- id: ${bot.id}`)
    lines.push(`- name: ${bot.name}`)
    if (bot.soul && bot.soul.trim()) {
      lines.push('')
      lines.push('# Soul (user-defined persona)')
      lines.push(bot.soul)
    }
    return lines.join('\n')
  } catch {
    // bot store unavailable — empty context
    return ''
  }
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
 * When no enabled plugin declares a promptAppendix, the appendix is empty — the
 * KB section now lives in the knowledge pack manifest (S1.6c). The `kbs` input is
 * generic prompt-input infrastructure: since 2026-09-29 nothing in the product
 * feeds it (the composer @ picker and the pack's mount scope are both gone), but
 * a third-party pack may still declare {{kbs}} in its own appendix.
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
    // manifest (knowledge pack promptAppendix template).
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
 * Resolve the editable prompt pack template — the sole product copy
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
 * Production system prompt: pack template + appendix + bot context.
 *
 * Template-owns-everything (decision B): the prompt pack template is
 * the sole product copy. When no template resolves (pack missing/disabled/
 * config.prompt='' / no declarer), the base is '' — callers get appendixes
 * only. Enforcement (sandbox, deny list, enablement) lives in code and
 * never depended on this prompt.
 */
export function buildSystemPrompt(
  runtime?: unknown,
  kbs?: Array<{ id: string; name: string }>,
  dataRoot?: string,
  mounts: Record<string, unknown> = {},
  botId?: string,
): string {
  void runtime
  const base = [resolvePromptTemplate(dataRoot)].filter(Boolean).join('\n\n')
  const appendix = buildAppendixes(dataRoot, mounts, kbs)
  const botContext = resolveBotContext(dataRoot, botId)
  return [base, appendix, botContext].filter(Boolean).join('\n')
}
