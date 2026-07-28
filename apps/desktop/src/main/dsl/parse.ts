// Parse Chinese DSL line → { action, argsRaw }
// Format: 动作名(参数1,参数2,...)  optionally ending with ;
// Control-flow markers parsed as action names for runner warn-skip (S21 prune).

export interface ParsedLine {
  action: string
  argsRaw: string
}

/** Regex: capture action name before first '(', and raw args inside parens */
const LINE_RE = /^([^(]+)\(([^)]*)\);?\s*$/

// Bare control-flow markers: exact token → action name (S21: runner warns + skips)
const BARE_MARKERS: Record<string, string> = {
  '﹁循环始': '﹁循环始',
  '﹂循环末': '﹂循环末',
  '﹁如果始': '﹁如果始',
  '﹂如果末': '﹂如果末'
}
// Bare marker with optional args: ﹁循环始(N), ﹁如果始(cond)
const BARE_WITH_ARGS_RE = /^(﹁循环始|﹁如果始)\(([^)]*)\);?\s*$/

export function parseLine(line: string): ParsedLine | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  // Skip 停用: prefix lines entirely
  if (trimmed.startsWith('停用:')) return null

  // ── Bare markers without args: ﹂循环末, ﹂如果末, ﹁循环始, ﹁如果始 ──
  if (BARE_MARKERS[trimmed] || BARE_MARKERS[trimmed.replace(/;$/, '')]) {
    const key = trimmed.replace(/;$/, '')
    return { action: BARE_MARKERS[key] ?? key, argsRaw: '' }
  }

  // ── Bare markers with args: ﹁循环始(N), ﹁如果始(cond) ──
  const bw = trimmed.match(BARE_WITH_ARGS_RE)
  if (bw) return { action: bw[1], argsRaw: bw[2] ?? '' }

  // ── Standard func-call shape ──

  const m = trimmed.match(LINE_RE)
  if (!m) return null

  const action = m[1].trim()
  // Skip comment lines (or anything that resolved to just "注释")
  if (!action || action === '注释') return null

  return { action, argsRaw: m[2] }
}
