import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'

const KIND_LABEL_KEYS: Record<string, string> = {
  start: 'node.kind.start',
  end: 'node.kind.end',
  wait: 'node.kind.wait',
  if: 'node.kind.if',
  loop: 'node.kind.loop',
  switch: 'node.kind.switch',
  parallel: 'node.kind.parallel',
  tool: 'node.kind.tool',
  code: 'node.kind.code',
  action: 'node.kind.action',
  // future-friendly (i18n may fall back to raw kind if key missing)
  script: 'node.kind.script',
  command: 'node.kind.command',
  skill: 'node.kind.skill',
  bash: 'node.kind.command'
}

function humanizeKind(kind: string, locale: AppLocale): string {
  const key = KIND_LABEL_KEYS[kind]
  if (!key) return kind
  const s = t(locale, key as never)
  return s || kind
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms)
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${ms}ms`
}

function shortArg(v: unknown, max = 28): string {
  if (v == null) return ''
  const sv = typeof v === 'string' ? v : JSON.stringify(v)
  return sv.length <= max ? sv : sv.slice(0, max - 1) + '…'
}

/** Pick first present string field from data. */
function pickStr(data: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!data) return undefined
  for (const k of keys) {
    const v = data[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

/**
 * Canvas node title (locale-aware).
 *
 * Priority:
 * 1) data.label — short title in **user language** (agent should set this)
 * 2) kind-aware auto summary (wait ms / toolId+args / script path / skill name…)
 * 3) humanized kind / type
 *
 * data.comment is drawer-only — never title.
 */
export function getNodeTitle(
  node: {
    data?: {
      comment?: string
      label?: string
      kind?: string
      toolId?: string
      args?: unknown
      ms?: unknown
      [key: string]: unknown
    }
    type?: string
  },
  locale: AppLocale
): string {
  const data = node.data as Record<string, unknown> | undefined
  const label = data?.label
  if (typeof label === 'string' && label.trim().length > 0) {
    return label.trim()
  }

  const kind = String(data?.kind ?? node.type ?? '')

  // wait — 等待 1s / Wait 1s
  if (kind === 'wait') {
    const ms = typeof data?.ms === 'number' ? data.ms : undefined
    const base = humanizeKind('wait', locale)
    return ms != null ? `${base} ${formatMs(ms)}` : base
  }

  // tool — prefer toolId; short args when 1–2 keys
  if (kind === 'tool') {
    const toolId = typeof data?.toolId === 'string' ? data.toolId : undefined
    if (toolId) {
      const args = data?.args
      if (args && typeof args === 'object' && args !== null) {
        const entries = Object.entries(args as Record<string, unknown>)
        if (entries.length > 0 && entries.length <= 2) {
          return `${toolId}(${entries.map(([, v]) => shortArg(v)).join(', ')})`
        }
      }
      return toolId
    }
    return humanizeKind('tool', locale)
  }

  // loop — 循环 ×3 / Loop ×3
  if (kind === 'loop') {
    const base = humanizeKind('loop', locale)
    const mode = data?.mode
    if (mode === 'count' && typeof data?.count === 'number') return `${base} ×${data.count}`
    if (mode === 'while') return `${base} while`
    return base
  }

  // code — 代码 / Code + first line of module/code truncated
  if (kind === 'code') {
    const base = humanizeKind('code', locale)
    const firstLine = pickStr(data, ['code', 'module'])
    if (firstLine) {
      const line = firstLine.split('\n')[0].trim()
      return `${base}: ${shortArg(line, 40)}`
    }
    return base
  }

  // action — 动作 / Action + actionId
  if (kind === 'action') {
    const base = humanizeKind('action', locale)
    const actionId = typeof data?.actionId === 'string' ? data.actionId : undefined
    return actionId ? `${base}: ${shortArg(actionId, 32)}` : base
  }

  // Future / generic action-like nodes: script, command, skill, bash
  // Prefer common identity fields if present without requiring schema yet.
  if (kind === 'script' || kind === 'command' || kind === 'skill' || kind === 'bash') {
    const id =
      pickStr(data, ['name', 'skillId', 'script', 'command', 'path', 'cmd', 'id']) ??
      (typeof data?.toolId === 'string' ? data.toolId : undefined)
    const base = humanizeKind(kind, locale)
    return id ? `${base}: ${shortArg(id, 32)}` : base
  }

  // if / switch / parallel / start / end — i18n kind only
  if (kind in KIND_LABEL_KEYS) {
    return humanizeKind(kind, locale)
  }

  return kind || node.type || 'node'
}

export { humanizeKind, formatMs }
