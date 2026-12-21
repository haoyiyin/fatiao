/**
 * approvalPolicy.ts — user-configurable approval matchers and shell-safety guards.
 *
 * Pure logic (no Electron, no clock, no IO). The settings store owns persistence;
 * this module reads/writes it through the exported helpers, with a test seam
 * (`setApprovalPolicyForTest`) so plain-node selfchecks do not need a dataRoot.
 */
import {
  DEFAULT_APPROVAL_SETTINGS,
  APPROVAL_PATTERN_MAX_CHARS,
  APPROVAL_PATTERN_MAX_COUNT,
  getApprovalSettings,
  sanitizeApprovalSettings,
  setApprovalSettings,
  type ApprovalSettings,
} from '../settings/store'

function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

/**
 * Convert a shell-style glob (`*`, `?`, `[abc]`, `[!abc]`) to an anchored RegExp.
 * Malformed classes degrade to a literal `[` instead of throwing.
 */
export function fnmatchToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  const pattern = typeof glob === 'string' ? glob : ''
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      out += '.*'
    } else if (ch === '?') {
      out += '.'
    } else if (ch === '[') {
      let j = i + 1
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j++
      if (j < pattern.length && pattern[j] === ']') j++
      while (j < pattern.length && pattern[j] !== ']') j++
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let body = pattern.slice(i + 1, j)
        let negate = false
        if (body.startsWith('!') || body.startsWith('^')) {
          negate = true
          body = body.slice(1)
        }
        let escapedBody = ''
        for (const c of body) {
          if (c === '\\' || c === ']' || c === '[') escapedBody += `\\${c}`
          else escapedBody += c
        }
        if (escapedBody.length === 0) out += '\\[\\]'
        else out += `[${negate ? '^' : ''}${escapedBody}]`
        i = j
      }
    } else {
      out += escapeRegExpChar(ch)
    }
  }
  out += '$'
  return new RegExp(out, caseInsensitive ? 'i' : '')
}

export function globMatches(text: string, pattern: string, caseInsensitive = false): boolean {
  if (typeof text !== 'string' || typeof pattern !== 'string') return false
  return fnmatchToRegExp(pattern, caseInsensitive).test(text)
}

// ── Shell operator guard ────────────────────────────────────────────────────

const QUOTED_CONTROL_CHARS = new Set(';&|<>`$\n\r(){}[]')
const UNQUOTED_CONTROL_CHARS = new Set(';&|<>`\n\r')
const ANSI_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
}

function decodeAnsiC(content: string): string {
  let out = ''
  for (let i = 0; i < content.length; i++) {
    const c = content[i]
    if (c !== '\\') {
      out += c
      continue
    }
    const next = content[++i]
    if (next === undefined) {
      out += '\\'
      break
    }
    if (ANSI_ESCAPES[next] !== undefined) {
      out += ANSI_ESCAPES[next]
    } else if (next === 'x') {
      const hex = content.slice(i + 1, i + 3)
      const m = /^[0-9a-fA-F]{1,2}/.exec(hex)
      if (m) {
        out += String.fromCharCode(parseInt(m[0], 16))
        i += m[0].length
      } else {
        out += 'x'
      }
    } else if (next === 'u' || next === 'U') {
      const maxLen = next === 'u' ? 4 : 8
      const hex = content.slice(i + 1, i + 1 + maxLen)
      const m = /^[0-9a-fA-F]{1,8}/.exec(hex)
      if (m) {
        const cp = parseInt(m[0], 16)
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) out += String.fromCodePoint(cp)
        i += m[0].length
      } else {
        out += next
      }
    } else if (next >= '0' && next <= '7') {
      let digits = next
      while (digits.length < 3 && content[i + 1] >= '0' && content[i + 1] <= '7') {
        digits += content[++i]
      }
      out += String.fromCharCode(parseInt(digits, 8) & 0xff)
    } else if (next === 'c') {
      const ctrl = content[++i]
      if (ctrl !== undefined) out += String.fromCharCode(ctrl.toUpperCase().charCodeAt(0) & 0x1f)
    } else {
      out += `\\${next}`
    }
  }
  return out
}

function singleQuoteShellLiteral(content: string): string {
  return `'${content.replace(/'/g, "'\\''")}'`
}

/**
 * Expand POSIX ANSI-C quotes (`$'...'` / `$"..."`) into ordinary shell quotes so
 * the quote tracker below sees the same quoting bash sees. An unterminated ANSI-C
 * quote becomes an unterminated ordinary quote (the caller rejects it).
 */
function expandAnsiCQuotes(command: string): string {
  let out = ''
  let state: 'none' | 'single' | 'double' = 'none'
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (state === 'single') {
      out += c
      if (c === "'") state = 'none'
      continue
    }
    if (state === 'double') {
      if (c === '\\' && i + 1 < command.length) {
        out += c + command[i + 1]
        i++
        continue
      }
      if (c === '"') state = 'none'
      out += c
      continue
    }
    if (c === '\\' && i + 1 < command.length) {
      out += c + command[i + 1]
      i++
      continue
    }
    if (c === "'") {
      state = 'single'
      out += c
      continue
    }
    if (c === '"') {
      state = 'double'
      out += c
      continue
    }
    if (c === '$' && command[i + 1] === "'") {
      let j = i + 2
      let body = ''
      let closed = false
      while (j < command.length) {
        const ch = command[j]
        if (ch === '\\' && j + 1 < command.length) {
          body += ch + command[j + 1]
          j += 2
          continue
        }
        if (ch === "'") {
          closed = true
          j++
          break
        }
        body += ch
        j++
      }
      if (!closed) {
        // Leave an unterminated ordinary quote so the scanner rejects the command.
        out += "'" + body
        return out
      }
      out += singleQuoteShellLiteral(decodeAnsiC(body))
      i = j - 1
      continue
    }
    if (c === '$' && command[i + 1] === '"') {
      let j = i + 2
      let body = ''
      let closed = false
      while (j < command.length) {
        const ch = command[j]
        if (ch === '\\' && j + 1 < command.length) {
          body += ch + command[j + 1]
          j += 2
          continue
        }
        if (ch === '"') {
          closed = true
          j++
          break
        }
        body += ch
        j++
      }
      if (!closed) {
        out += '"' + body
        return out
      }
      out += `"${body}"`
      i = j - 1
      continue
    }
    out += c
  }
  return out
}

interface ShellToken {
  text: string
  clean: boolean
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let text = ''
  let has = false
  let clean = true
  let state: 'none' | 'single' | 'double' = 'none'
  const flush = () => {
    if (has) tokens.push({ text, clean })
    text = ''
    has = false
    clean = true
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (state === 'single') {
      if (c === "'") state = 'none'
      else text += c
      continue
    }
    if (state === 'double') {
      if (c === '\\' && i + 1 < command.length) {
        text += command[i + 1]
        i++
      } else if (c === '"') {
        state = 'none'
      } else {
        text += c
      }
      continue
    }
    if (/\s/.test(c)) {
      flush()
      continue
    }
    if (c === '\\' && i + 1 < command.length) {
      has = true
      clean = false
      text += command[i + 1]
      i++
      continue
    }
    if (c === "'") {
      has = true
      clean = false
      state = 'single'
      continue
    }
    if (c === '"') {
      has = true
      clean = false
      state = 'double'
      continue
    }
    has = true
    text += c
  }
  flush()
  return tokens
}

const INTERPRETERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish',
  'powershell', 'pwsh', 'cmd',
  'node', 'nodejs', 'deno', 'bun',
  'python', 'python2', 'python3', 'perl', 'ruby', 'php', 'lua',
  'awk', 'gawk', 'mawk', 'nawk',
])

const INTERPRETER_FLAGS = new Set([
  '-c', '-e', '--command', '--eval', '-command', '-encodedcommand',
])

const SUBSCRIPT_BUILTINS = new Set([
  'unset', 'declare', 'local', 'export', 'typeset', 'read', 'let', '[', '[[',
])

function commandBasename(token: string): string {
  const parts = token.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1].toLowerCase().replace(/\.exe$/, '')
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

/** Index of the first real command token, skipping leading env assignments. */
function firstCommandIndex(tokens: ShellToken[]): number {
  let i = 0
  while (i < tokens.length && isEnvAssignment(tokens[i].text)) i++
  return i
}

function hasInterpreterCodeFlag(tokens: ShellToken[]): boolean {
  const start = firstCommandIndex(tokens)
  if (start >= tokens.length) return false
  const first = tokens[start]
  if (!INTERPRETERS.has(commandBasename(first.text))) return false
  const limit = Math.min(tokens.length, start + 4)
  for (let i = start + 1; i < limit; i++) {
    const tok = tokens[i]
    if (!tok.clean) continue
    const lower = tok.text.toLowerCase()
    const flag = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower
    if (INTERPRETER_FLAGS.has(flag)) return true
  }
  return false
}

function invokesSubscriptBuiltin(tokens: ShellToken[]): boolean {
  const start = firstCommandIndex(tokens)
  if (start >= tokens.length) return false
  const cmd = tokens[start].text
  if (SUBSCRIPT_BUILTINS.has(cmd)) return true
  const next = tokens[start + 1]?.text
  if (cmd === 'test' && next === '-v') return true
  if (cmd === 'printf' && next === '-v') return true
  return false
}

/**
 * Quote-aware shell-operator check mirroring Hermes `approval/floors.py`.
 * Returns true when an allowlist shortcut must NOT apply: unquoted control
 * operators/expansions, expansion characters inside double quotes, unterminated
 * quotes, or quoted/escaped control characters combined with an interpreter
 * code-execution flag or a subscript-evaluating builtin.
 */
export function hasAllowlistShellOperator(command: string): boolean {
  if (typeof command !== 'string') return true
  const expanded = expandAnsiCQuotes(command)
  let state: 'none' | 'single' | 'double' = 'none'
  let hasQuotedOrEscapedControl = false

  for (let i = 0; i < expanded.length; i++) {
    const c = expanded[i]
    if (state === 'single') {
      if (c === "'") state = 'none'
      else if (QUOTED_CONTROL_CHARS.has(c)) hasQuotedOrEscapedControl = true
      continue
    }
    if (state === 'double') {
      if (c === '\\' && i + 1 < expanded.length) {
        const next = expanded[i + 1]
        if (QUOTED_CONTROL_CHARS.has(next)) hasQuotedOrEscapedControl = true
        i++
        continue
      }
      if (c === '"') {
        state = 'none'
        continue
      }
      if (c === '$' || c === '`') return true
      if (QUOTED_CONTROL_CHARS.has(c)) hasQuotedOrEscapedControl = true
      continue
    }
    if (c === '\\' && i + 1 < expanded.length) {
      const next = expanded[i + 1]
      if (QUOTED_CONTROL_CHARS.has(next)) hasQuotedOrEscapedControl = true
      i++
      continue
    }
    if (c === "'") {
      state = 'single'
      continue
    }
    if (c === '"') {
      state = 'double'
      continue
    }
    if (UNQUOTED_CONTROL_CHARS.has(c)) return true
    if (c === '$') {
      const next = expanded[i + 1]
      if (next === '(' || next === '{' || next === '[') return true
      continue
    }
    if (c === '{') return true
  }

  if (state !== 'none') return true
  if (!hasQuotedOrEscapedControl) return false
  const tokens = tokenizeShell(expanded)
  return hasInterpreterCodeFlag(tokens) || invokesSubscriptBuiltin(tokens)
}

// ── User policy matchers ────────────────────────────────────────────────────

/**
 * Match a command's normalized variants against the user's deny patterns.
 * Case-insensitive glob; returns the first matching pattern from `denyPatterns`.
 */
export function matchUserDenyRule(variants: readonly string[], denyPatterns: readonly string[]): string | null {
  if (!Array.isArray(variants) || !Array.isArray(denyPatterns)) return null
  const normalized = variants
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length > 0)
  if (normalized.length === 0) return null
  for (const rawPattern of denyPatterns) {
    if (typeof rawPattern !== 'string') continue
    const pattern = rawPattern.trim()
    if (pattern.length === 0) continue
    for (const variant of normalized) {
      if (globMatches(variant, pattern, true)) return rawPattern
    }
  }
  return null
}

/**
 * Match a simple command against permanent allowlist patterns. Any shell-operator
 * ambiguity (or an incomplete scan) refuses the shortcut and returns null.
 */
export function matchPermanentAllowlist(
  command: string,
  allowPatterns: readonly string[],
  scanIncomplete = false,
): string | null {
  if (scanIncomplete) return null
  if (typeof command !== 'string') return null
  const cmd = command.trim()
  if (cmd.length === 0) return null
  if (hasAllowlistShellOperator(cmd)) return null
  if (!Array.isArray(allowPatterns)) return null
  for (const rawPattern of allowPatterns) {
    if (typeof rawPattern !== 'string') continue
    const pattern = rawPattern.trim()
    if (pattern.length === 0) continue
    const isWildcard = /[*?[]/.test(pattern)
    if (isWildcard ? globMatches(cmd, pattern, false) : cmd === pattern) return pattern
  }
  return null
}

// ── Active policy helpers ───────────────────────────────────────────────────

let testOverride: ApprovalSettings | null = null

/** Test seam for plain-node selfchecks that do not initialize the settings root. */
export function setApprovalPolicyForTest(override: Partial<ApprovalSettings> | null): void {
  testOverride = override === null ? null : sanitizeApprovalSettings(override)
}

export function readActiveApprovalPolicy(): ApprovalSettings {
  if (testOverride) {
    return {
      ...testOverride,
      allowPatterns: [...testOverride.allowPatterns],
      denyPatterns: [...testOverride.denyPatterns],
    }
  }
  try {
    const fromStore = getApprovalSettings()
    return {
      ...fromStore,
      allowPatterns: [...fromStore.allowPatterns],
      denyPatterns: [...fromStore.denyPatterns],
    }
  } catch {
    return sanitizeApprovalSettings(DEFAULT_APPROVAL_SETTINGS)
  }
}

export function addPermanentAllowPattern(pattern: string): { ok: boolean; pattern?: string; reason?: string } {
  if (typeof pattern !== 'string') return { ok: false, reason: 'pattern must be a string' }
  const trimmed = pattern.trim()
  if (trimmed.length === 0) return { ok: false, reason: 'pattern is empty' }
  if (trimmed.length > APPROVAL_PATTERN_MAX_CHARS) {
    return { ok: false, reason: `pattern exceeds ${APPROVAL_PATTERN_MAX_CHARS} characters` }
  }
  if (hasAllowlistShellOperator(trimmed)) {
    return { ok: false, reason: 'pattern contains shell operators' }
  }
  const current = testOverride ?? readActiveApprovalPolicy()
  const nextAllow = [...current.allowPatterns, trimmed]
  if (nextAllow.length > APPROVAL_PATTERN_MAX_COUNT) {
    return { ok: false, reason: `allowlist exceeds ${APPROVAL_PATTERN_MAX_COUNT} entries` }
  }
  if (testOverride) {
    testOverride = sanitizeApprovalSettings({ ...current, allowPatterns: nextAllow })
  } else {
    setApprovalSettings({ allowPatterns: nextAllow })
  }
  return { ok: true, pattern: trimmed }
}
