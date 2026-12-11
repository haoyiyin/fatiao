/**
 * Fatiao Agent Prompt — version: per-bot persona owns identity/style.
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
 * carries, and per-session facts belonged to code, not prompt.
 *
 * 2026-12 (retire-soul): the bundled `soul` prompt pack is RETIRED. Identity and
 * speaking style now come ONLY from the target Bot's own `name` + `soul`
 * (persona), rendered by `resolveBotContext`. What remains in the host is
 * `DEFAULT_RUNTIME_PROMPT`: pure operational protocol (language default, intent
 * routing, deliverable/artifact.import, skills) with ZERO identity or tone.
 * A third-party pack may still declare `capabilities.prompt === true`; when one
 * is enabled it overrides the default (including overriding to ''), keeping the
 * `cloneParity` / `capabilityRegistry` contracts intact.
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
 * Host-owned operational protocol for every run.
 *
 * This is deliberately STYLE-FREE and IDENTITY-FREE: no “You are Fatiao…”, no
 * tone, no personality. A Bot's `name` + `soul` (see `resolveBotContext`) is the
 * one and only source of identity and speaking style. What lives here are the
 * four mechanics every run needs regardless of persona:
 *   1. Language default (bot persona may override it)
 *   2. Intent routing (desktop task / Q&A / ask when unclear / real tools)
 *   3. Deliverables (write files, then artifact.import)
 *   4. Skills (read the matching SKILL.md before hand-rolling a format)
 */
export const DEFAULT_RUNTIME_PROMPT = [
  '## Language',
  'Unless your bot persona specifies otherwise, user-visible output must match the dominant language of the latest user message. Do not answer in English just because these operational instructions are in English. Keep toolIds and JSON field names in English.',
  '',
  '## Intent',
  '- Desktop task → do it with the available tools; report when done',
  '- Q&A only → no tools',
  '- Unclear or missing params → ask the user first (multiple questions ok); never guess; if they cancel, wrap up in natural language',
  '- Every tool exposed in the API is real: when a name is rejected as unknown, pick another listed tool — never conclude the tools are placeholders or fake',
  '',
  '## Deliverables',
  'When the user wants a file (doc, table, report, image, page, Office, audio/video): write it in the session directory, then call artifact.import {path} on only that file. Put scratch in work/ or tmp/; do not import it. HTML may use inline CSS, no scripts. Tables get precomputed values, not formulas.',
  '',
  '## Skills',
  'When <available_skills> lists a skill whose description covers the requested',
  'deliverable, READ that SKILL.md and follow it before writing files yourself —',
  'the skill owns the format, its scripts and its delivery step. Only fall back',
  'to the generic file rule below when no skill covers the request.',
].join('\n')

/**
 * Resolve the base system prompt.
 *
 * - No `dataRoot`, no enabled `capabilities.prompt === true` pack, or a failed
 *   lookup ⇒ `DEFAULT_RUNTIME_PROMPT` (the normal shipped state; identity/style
 *   come from the Bot's persona).
 * - An enabled third-party prompt pack wins (slug-sorted first declarer): its
 *   `config.prompt` (or the option default, with stale `{{TOKEN}}` placeholders
 *   stripped). An EXPLICIT `config.prompt === ''` resolves to `''` — the pack
 *   opted out of a base prompt, and that explicit override is preserved.
 *
 * Never throws at spawn.
 */
export function resolvePromptTemplate(dataRoot: string | undefined): string {
  if (!dataRoot) return DEFAULT_RUNTIME_PROMPT
  try {
    const declarers = listPluginCapabilities(dataRoot)
      .filter((r) => r.capabilities && r.capabilities.prompt === true)
      .map((r) => r.slug)
      .sort()
    const winner = declarers[0]
    if (!winner) return DEFAULT_RUNTIME_PROMPT
    const d = getPluginDetail(dataRoot, winner)
    if (!d || d.enabled !== true) return DEFAULT_RUNTIME_PROMPT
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
    return DEFAULT_RUNTIME_PROMPT
  }
}

/**
 * Production system prompt: base prompt + appendix + bot context.
 *
 * The base is `DEFAULT_RUNTIME_PROMPT` unless an enabled third-party prompt pack
 * overrides it (an explicit `config.prompt = ''` still yields no base). Identity
 * and speaking style are 100% the Bot's persona (`# Bot Identity` + `# Soul`),
 * appended last by `resolveBotContext`. Enforcement (sandbox, deny list,
 * enablement) lives in code and never depended on this prompt.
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
