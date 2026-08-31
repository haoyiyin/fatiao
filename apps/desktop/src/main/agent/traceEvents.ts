/**
 * Slice 2A: visible trace taxonomy + bounded redacted prompt previews.
 *
 * Dependency-free by construction: no npm imports and no node builtins, so the
 * module loads identically in the Electron main process (piSession / hostRunner)
 * and inside the sandboxed worker (agentWorker). The only cross-module edge is
 * the `AgentTraceCategory` TYPE import, which is erased at compile time — there
 * is no runtime dependency on ./types.
 *
 * Two responsibilities, deliberately kept small:
 *   1. classifyToolName — map a tool name to one visible trace category.
 *   2. safeSystemPromptPreview — turn a composed system prompt into a bounded,
 *      secret-free preview; never the full prompt, never logged.
 *
 * The renderer consumes these in Slice 2B/3; nothing here emits events.
 */

import type { AgentTraceCategory } from './types'

/** UTF-8 byte cap for a prompt preview. Metadata only — never full content. */
export const PROMPT_PREVIEW_MAX_BYTES = 4096

export type PromptPreview = {
  /**
   * Redacted + byte-capped preview. '' when the source could not be composed
   * safely (withheld entirely rather than risking raw content).
   */
  preview: string
  /**
   * true when the source was cut to fit {@link PROMPT_PREVIEW_MAX_BYTES} OR
   * withheld entirely. Consumers must not infer "full prompt" from false alone
   * when preview is ''.
   */
  truncated: boolean
}

/**
 * Classify a tool name into one visible trace category.
 *
 * Matches the EXACT raw tool name first (case-sensitive), which is what pi
 * emits on tool_execution_start/end. `registryName` is the dotted registry form
 * (fromApiToolName) and is only consulted when the raw name matched nothing —
 * that single fallback is what makes api-style names (`plugin_<slug>_<tool>`,
 * `skill_author`) classify the same as their mapped forms.
 *
 * Precedence: bash → terminal, skill.* / skill_author → skill,
 * plugin.* → plugin, everything else → tool.
 */
export function classifyToolName(rawName: string, registryName?: string): AgentTraceCategory {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name === 'bash') return 'terminal'
  if (name === 'skill_author') return 'skill'
  if (name.startsWith('skill.') || name.startsWith('skill_')) return 'skill'
  if (name.startsWith('plugin.') || name.startsWith('plugin_')) return 'plugin'
  if (typeof registryName === 'string' && registryName !== name) {
    return classifyToolName(registryName)
  }
  return 'tool'
}

/**
 * Spread-able field for AgentEvent `call` payloads. Always present (never
 * conditional) so every synthesized row in a producer carries the same shape —
 * unknown/failed calls still get a category, which is exactly the case where
 * the UI needs it (a failed bash call must still render as terminal).
 */
export function traceCategoryField(
  rawName: string,
  registryName?: string,
): { traceCategory: AgentTraceCategory } {
  return { traceCategory: classifyToolName(rawName, registryName) }
}

// ── Redaction ─────────────────────────────────────────────────────────────
// Patterns are declared as [source, flags, replacement] and compiled per call:
// a module-level /g regex is stateful via lastIndex, and a preview builder that
// silently degraded after N calls is a secret-leak waiting to happen.
const REDACTIONS: ReadonlyArray<readonly [string, string, string]> = [
  // Authorization: Bearer / Basic <token>
  ['\\b((?:Bearer|Basic)\\s+)[A-Za-z0-9._~+/=-]{4,}', 'gi', '$1[REDACTED]'],
  // key/secret assignments: api_key: "..." / token=... / password: '…'
  [
    '\\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?secret|private[_-]?key|secret|token|password|passwd|pwd)\\b(\\s*[:=]\\s*)("[^"\\n]{0,256}"|\'[^\'\\n]{0,256}\'|[A-Za-z0-9._~+/@!$*()%,#?\\[\\]-]{1,256})',
    'gi',
    '$1$2[REDACTED]',
  ],
  // vendor key prefixes (OpenAI / GitHub / Slack / AWS / Google)
  [
    '\\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abpsr]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{20,})',
    'g',
    '[REDACTED]',
  ],
  // JWTs (three base64url segments)
  ['\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}', 'g', '[REDACTED]'],
]

/** Replace common secret shapes with `[REDACTED]`. Fail-safe: over-redacts. */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  let out = text
  for (const [source, flags, replacement] of REDACTIONS) {
    out = out.replace(new RegExp(source, flags), replacement)
  }
  return out
}

// ── Byte-bounded truncation ───────────────────────────────────────────────
const encoder = new TextEncoder()

function byteLength(text: string): number {
  return encoder.encode(text).length
}

const TRUNCATED_MARKER = '…[truncated]'

/**
 * Cut to a UTF-8 byte budget on a code-point boundary (never mid-surrogate)
 * and append a marker. Redact FIRST, truncate after: truncating first could
 * slice a credential in half and leave a partially-visible value that no
 * pattern matches any more.
 */
function truncateUtf8(text: string, maxBytes: number): PromptPreview {
  if (byteLength(text) <= maxBytes) return { preview: text, truncated: false }
  const budget = Math.max(0, maxBytes - byteLength(TRUNCATED_MARKER))
  const out: string[] = []
  let used = 0
  for (const ch of text) {
    const n = byteLength(ch)
    if (used + n > budget) break
    out.push(ch)
    used += n
  }
  return { preview: out.join('') + TRUNCATED_MARKER, truncated: true }
}

/** Redact + cap an already-composed prompt. Safe to call with any string. */
export function buildPromptPreview(text: string): PromptPreview {
  if (typeof text !== 'string' || text === '') return { preview: '', truncated: false }
  return truncateUtf8(redactSecrets(text), PROMPT_PREVIEW_MAX_BYTES)
}

/**
 * Preview built from a composition callback, so a producer never has to hold
 * the full prompt anywhere it could be logged.
 *
 * If composition throws (or returns a non-string) we emit the safe placeholder
 * `{ preview: '', truncated: true }` rather than raw content — a run must still
 * get exactly one prompt row, just an empty one.
 */
export function safeSystemPromptPreview(compose: () => string): PromptPreview {
  try {
    const composed = compose()
    if (typeof composed !== 'string' || composed === '') {
      return { preview: '', truncated: true }
    }
    return buildPromptPreview(composed)
  } catch {
    return { preview: '', truncated: true }
  }
}
