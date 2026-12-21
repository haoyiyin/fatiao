/**
 * approvalDetection — deterministic shell command normalization and detection.
 *
 * Pure Node (zero Electron imports). Produces quote-aware, deobfuscated and
 * wrapper-unwrapped variants of a shell command so the deterministic approval
 * rules can judge obfuscated spellings without false positives on quoted prose.
 * All parsers are bounded: variant/depth/step budgets flip `scanIncomplete`
 * rather than throwing or hanging on adversarial input.
 */

export interface CommandDetectionVariants {
  variants: string[]
  quoteMasked: string
  scanIncomplete: boolean
  hasHiddenUnicode: boolean
  hardlineMatch: string | null
  manualOnly: boolean
  manualOnlyReason: string | null
}

const MAX_VARIANTS = 64
const MAX_UNWRAP_DEPTH = 8
const MAX_SCAN_STEPS = 20_000

interface Budget {
  steps: number
  exhausted: boolean
}

function charge(budget: Budget, n = 1): boolean {
  budget.steps += n
  if (budget.steps > MAX_SCAN_STEPS) {
    budget.exhausted = true
    return false
  }
  return !budget.exhausted
}

// ── ANSI-C $'...' expansion ──────────────────────────────────────────────────

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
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

/**
 * Expand POSIX `$'...'` ANSI-C quoted sequences into plain single-quoted text.
 * `$'\x72m' -rf /` becomes `'rm' -rf /`; unknown escapes are kept literally.
 */
export function expandAnsiCQuotes(cmd: string): string {
  if (typeof cmd !== 'string' || !cmd.includes('$')) return cmd
  let out = ''
  let i = 0
  while (i < cmd.length) {
    if (cmd[i] === '$' && cmd[i + 1] === "'") {
      let j = i + 2
      let body = ''
      let closed = false
      while (j < cmd.length) {
        const c = cmd[j]!
        if (c === "'") {
          closed = true
          j++
          break
        }
        if (c !== '\\') {
          body += c
          j++
          continue
        }
        // Escape sequence
        const next = cmd[j + 1]
        if (next === undefined) {
          body += '\\'
          j++
          continue
        }
        if (next === '\n') {
          // line continuation
          j += 2
          continue
        }
        if (next === 'x' || next === 'u' || next === 'U') {
          const widths: Record<string, number> = { x: 2, u: 4, U: 8 }
          const width = widths[next]!
          const hex = cmd.slice(j + 2, j + 2 + width)
          if (hex.length === width && /^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16)
            if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
              body += String.fromCodePoint(cp)
              j += 2 + width
              continue
            }
          }
          body += next
          j += 2
          continue
        }
        if (/[0-7]/.test(next)) {
          // \0NNN or \NNN octal up to three digits
          let k = j + 1
          if (next === '0') k++
          let digits = ''
          while (k < cmd.length && digits.length < 3 && /[0-7]/.test(cmd[k]!)) {
            digits += cmd[k]
            k++
          }
          if (digits.length > 0) {
            body += String.fromCharCode(parseInt(digits, 8) & 0xff)
            j = k
            continue
          }
          body += next
          j += 2
          continue
        }
        const mapped = SIMPLE_ESCAPES[next]
        if (mapped !== undefined) {
          body += mapped
          j += 2
          continue
        }
        // Unknown escape: preserve the escaped character (drop the backslash
        // only when it is a harmless quoting backslash).
        body += next
        j += 2
      }
      out += `'${body}'`
      if (!closed) break
      i = j
      continue
    }
    out += cmd[i]
    i++
  }
  return out
}

// ── Quote masking ────────────────────────────────────────────────────────────

/**
 * Replace characters inside single/double quoted prose with spaces while
 * preserving the quote boundary characters and all unquoted operators/words.
 */
export function maskQuotedProse(cmd: string): string {
  if (typeof cmd !== 'string' || cmd.length === 0) return cmd
  let out = ''
  let quote: '"' | "'" | null = null
  let i = 0
  while (i < cmd.length) {
    const c = cmd[i]!
    if (quote === null) {
      if (c === '"' || c === "'") {
        quote = c
        out += c
        i++
        continue
      }
      out += c
      i++
      continue
    }
    if (c === quote) {
      quote = null
      out += c
      i++
      continue
    }
    if (quote === '"' && c === '\\' && i + 1 < cmd.length) {
      // masked escape pair
      out += '  '
      i += 2
      continue
    }
    // Preserve newlines as spaces inside quotes; they are still prose.
    out += ' '
    i++
  }
  return out
}

// ── Hidden Unicode ───────────────────────────────────────────────────────────

function isEmojiish(cp: number): boolean {
  return (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2190 && cp <= 0x21ff) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2b00 && cp <= 0x2bff) ||
    cp === 0x200d
  )
}

/** True when invisible/bidi controls or non-emoji variation selectors appear. */
export function hasHiddenUnicodeChars(cmd: string): boolean {
  if (typeof cmd !== 'string' || cmd.length === 0) return false
  const cps = Array.from(cmd, (ch) => ch.codePointAt(0)!)
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!
    if (
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x2069) ||
      cp === 0xfeff
    ) {
      return true
    }
    if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) {
      const prev = i > 0 ? cps[i - 1]! : 0
      if (!isEmojiish(prev)) return true
    }
  }
  return false
}

// ── Heredoc handling ─────────────────────────────────────────────────────────

interface HeredocOp {
  delimiter: string
  stripTabs: boolean
}

function findHeredocOps(line: string): HeredocOp[] {
  const ops: HeredocOp[] = []
  let i = 0
  let quote: '"' | "'" | null = null
  while (i < line.length) {
    const c = line[i]!
    if (quote !== null) {
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      let j = i + 2
      let stripTabs = false
      if (line[j] === '-') {
        stripTabs = true
        j++
      }
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++
      let delim = ''
      if (line[j] === "'" || line[j] === '"') {
        const q = line[j]!
        j++
        while (j < line.length && line[j] !== q) {
          delim += line[j]
          j++
        }
        if (line[j] === q) j++
      } else if (line[j] === '\\') {
        j++
        while (j < line.length && /[A-Za-z0-9_\-.]/.test(line[j]!)) {
          delim += line[j]
          j++
        }
      } else {
        while (j < line.length && /[A-Za-z0-9_\-.]/.test(line[j]!)) {
          delim += line[j]
          j++
        }
      }
      if (delim.length > 0) {
        ops.push({ delimiter: delim, stripTabs })
        i = j
        continue
      }
    }
    i++
  }
  return ops
}

const SHELL_CARRIER_HEADS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'ssh',
  'eval',
])

function firstCommandWord(line: string): string {
  const toks = tokenizeSegment(line)
  let i = 0
  while (i < toks.length) {
    const t = toks[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++
      continue
    }
    const low = t.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
    if (low === 'sudo' || low === 'doas' || low === 'env' || low === 'nohup' || low === 'command' || low === 'builtin' || low === 'timeout') {
      i++
      // skip simple wrapper flags/assignments
      while (i < toks.length) {
        const nxt = toks[i]!
        if (nxt.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(nxt) || (low === 'timeout' && /^\d/.test(nxt))) {
          i++
          continue
        }
        break
      }
      continue
    }
    return low
  }
  return ''
}

function lineFeedsShell(line: string): boolean {
  // A pipe into a shell executes the heredoc body.
  if (/\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|ksh)(?:\.exe)?\b/i.test(line)) return true
  const head = firstCommandWord(line)
  if (SHELL_CARRIER_HEADS.has(head)) return true
  return false
}

/**
 * Strip heredoc bodies fed to non-shell reader/writer commands so prose data
 * cannot cause false positives or desync quotes. Shell-fed heredocs stay intact.
 */
export function stripInertHeredocs(cmd: string): string {
  if (typeof cmd !== 'string' || !cmd.includes('<<') || !cmd.includes('\n')) return cmd
  const lines = cmd.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    out.push(line)
    i++
    const ops = findHeredocOps(line)
    if (ops.length === 0) continue
    const keep = lineFeedsShell(line)
    for (const op of ops) {
      while (i < lines.length) {
        const bodyLine = lines[i]!
        i++
        const probe = op.stripTabs ? bodyLine.replace(/^\t+/, '') : bodyLine
        const isEnd = probe === op.delimiter
        if (keep) out.push(bodyLine)
        if (isEnd) break
      }
    }
  }
  return out.join('\n')
}

// ── Shell tokenization helpers ───────────────────────────────────────────────

/** Tokenize one shell segment, removing quote boundaries and shell escapes. */
function tokenizeSegment(segment: string): string[] {
  const toks: string[] = []
  let tok = ''
  let quote: '"' | "'" | null = null
  let started = false
  let i = 0
  while (i < segment.length) {
    const c = segment[i]!
    if (quote !== null) {
      if (c === quote) {
        quote = null
        i++
        continue
      }
      if (quote === '"' && c === '\\' && i + 1 < segment.length) {
        const next = segment[i + 1]!
        if ('$`"\\\n'.includes(next)) {
          tok += next
          i += 2
        } else {
          tok += c
          i++
        }
        continue
      }
      tok += c
      started = true
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      started = true
      i++
      continue
    }
    if (c === '\\' && i + 1 < segment.length) {
      tok += segment[i + 1]!
      started = true
      i += 2
      continue
    }
    if (c === ' ' || c === '\t') {
      if (started || tok) {
        toks.push(tok)
        tok = ''
        started = false
      }
      i++
      continue
    }
    tok += c
    started = true
    i++
  }
  if (started || tok) toks.push(tok)
  return toks
}

interface SegmentPiece {
  text: string
  sep: string
}

/** Split on unquoted command separators, keeping the separator after each. */
function splitSegments(cmd: string): SegmentPiece[] {
  const pieces: SegmentPiece[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let i = 0
  while (i < cmd.length) {
    const c = cmd[i]!
    if (quote !== null) {
      cur += c
      if (c === quote) quote = null
      else if (quote === '"' && c === '\\' && i + 1 < cmd.length) {
        cur += cmd[i + 1]
        i++
      }
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      i++
      continue
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += c + cmd[i + 1]
      i += 2
      continue
    }
    if (c === '&' || c === '|' || c === ';' || c === '\n' || c === '\r') {
      let sep = c
      if ((c === '&' || c === '|') && cmd[i + 1] === c) {
        sep += c
        i += 2
      } else {
        i++
      }
      pieces.push({ text: cur, sep })
      cur = ''
      continue
    }
    cur += c
    i++
  }
  if (cur.length > 0 || pieces.length === 0) pieces.push({ text: cur, sep: '' })
  return pieces
}

function stripQuotesInCommandWord(word: string): string {
  let out = ''
  let quote: '"' | "'" | null = null
  let i = 0
  while (i < word.length) {
    const c = word[i]!
    if (quote !== null) {
      if (c === quote) {
        quote = null
        i++
        continue
      }
      if (quote === '"' && c === '\\' && i + 1 < word.length) {
        out += word[i + 1]
        i += 2
        continue
      }
      out += c
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    if (c === '\\' && i + 1 < word.length) {
      out += word[i + 1]
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/** Strip quotes/backslashes from command-position words only. */
function deobfuscateCommandWords(cmd: string): string {
  let out = ''
  let i = 0
  let atCmdStart = true
  let quote: '"' | "'" | null = null
  while (i < cmd.length) {
    const c = cmd[i]!
    if (quote !== null) {
      out += c
      if (c === quote) quote = null
      else if (quote === '"' && c === '\\' && i + 1 < cmd.length) {
        out += cmd[i + 1]
        i++
      }
      i++
      continue
    }
    if (atCmdStart) {
      if (c === ' ' || c === '\t') {
        out += c
        i++
        continue
      }
      if (';&|()\n\r{}'.includes(c)) {
        out += c
        i += c === '&' && cmd[i + 1] === '&' ? 1 : 0
        if (c === '&' && cmd[i + 1] === '&') {
          out += cmd[i + 1]
          i++
        }
        i++
        atCmdStart = true
        continue
      }
      // Parse one command-position word (may contain quotes/escapes).
      let start = i
      let depth = 0
      while (i < cmd.length) {
        const ch = cmd[i]!
        if (ch === "'" || ch === '"') {
          const q = ch
          i++
          while (i < cmd.length && cmd[i] !== q) {
            if (q === '"' && cmd[i] === '\\' && i + 1 < cmd.length) i++
            i++
          }
          if (i < cmd.length) i++
          continue
        }
        if (ch === '\\' && i + 1 < cmd.length) {
          i += 2
          continue
        }
        if (/[\s;&|()\n\r{}]/.test(ch)) break
        i++
      }
      const rawWord = cmd.slice(start, i)
      const cleaned = stripQuotesInCommandWord(rawWord)
      out += cleaned
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned) || cleaned.length === 0) {
        // assignment prefix or empty quote word: next word is still command-position
        atCmdStart = true
      } else {
        atCmdStart = false
      }
      void depth
      continue
    }
    // Normal argument text; preserve quotes and find next unquoted separator.
    if (c === "'" || c === '"') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '\\' && i + 1 < cmd.length) {
      out += c + cmd[i + 1]
      i += 2
      continue
    }
    if (';&|()\n\r{}'.includes(c)) {
      out += c
      if ((c === '&' || c === '|') && cmd[i + 1] === c) {
        out += cmd[i + 1]
        i += 2
      } else {
        i++
      }
      atCmdStart = true
      continue
    }
    out += c
    i++
  }
  return out
}

function windowsNormalize(cmd: string): string | null {
  if (!/[A-Za-z]:\\/.test(cmd) && !/\\\\[A-Za-z0-9]/.test(cmd)) return null
  return cmd.replace(/\\/g, '/')
}

// ── Wrapper / payload unwrapping ─────────────────────────────────────────────

const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd'])
const CODE_INTERPRETERS = new Set([
  'psql',
  'mysql',
  'mariadb',
  'sqlite3',
  'mongo',
  'mongosh',
  'redis-cli',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'php',
])

const SUDO_VALUE_FLAGS = new Set([
  '-u',
  '-g',
  '-C',
  '-h',
  '-p',
  '-r',
  '-t',
  '-T',
  '-U',
  '--user',
  '--group',
  '--close-from',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--command-timeout',
])

const XARGS_VALUE_FLAGS = new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s'])
const SSH_VALUE_FLAGS = new Set([
  '-B',
  '-b',
  '-c',
  '-D',
  '-E',
  '-e',
  '-F',
  '-I',
  '-i',
  '-J',
  '-L',
  '-l',
  '-m',
  '-O',
  '-o',
  '-p',
  '-Q',
  '-R',
  '-S',
  '-W',
  '-w',
])

function unwrapGroup(text: string): string | null {
  const t = text.trim()
  if (t.length >= 2) {
    if (t.startsWith('(') && t.endsWith(')')) {
      // Only take the outer group when the first paren matches the final one.
      let depth = 0
      let quote: '"' | "'" | null = null
      for (let i = 0; i < t.length; i++) {
        const c = t[i]!
        if (quote !== null) {
          if (c === quote) quote = null
          else if (quote === '"' && c === '\\') i++
          continue
        }
        if (c === "'" || c === '"') quote = c
        else if (c === '(') depth++
        else if (c === ')') {
          depth--
          if (depth === 0) {
            if (i === t.length - 1) return t.slice(1, -1)
            break
          }
        }
      }
    }
    if (t.startsWith('{') && t.endsWith('}')) {
      return t.slice(1, -1).trim()
    }
  }
  return null
}

function semicolonSeparated(text: string): string {
  return text.trim().replace(/;$/, '').trim()
}

function wrapperPayloads(segment: string): string[] {
  const out: string[] = []
  let trimmed = segment.trim()
  if (!trimmed) return out
  const group = unwrapGroup(trimmed)
  if (group !== null) {
    out.push(group)
    trimmed = semicolonSeparated(group)
  }
  const toks = tokenizeSegment(trimmed)
  if (toks.length === 0) return out
  let idx = 0
  // Strip leading env assignments (FOO=bar cmd)
  while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx]!)) idx++
  if (idx >= toks.length) return out
  const headRaw = toks[idx]!
  const head = headRaw.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '')
  const rest = toks.slice(idx + 1)

  if (SHELL_INTERPRETERS.has(head)) {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (/^(?:-c|--command|-command|\/c)$/i.test(t)) {
        if (j + 1 < rest.length) out.push(rest.slice(j + 1).join(' '))
        break
      }
      if (!t.startsWith('-') && !t.startsWith('/')) break
      j++
    }
    return out
  }
  if (head === 'eval') {
    if (rest.length > 0) out.push(rest.join(' '))
    return out
  }
  if (head === 'env') {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (t === '-u' || t === '-C' || t === '-S') {
        j += 2
        continue
      }
      if (t.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        j++
        continue
      }
      break
    }
    if (j < rest.length) out.push(rest.slice(j).join(' '))
    return out
  }
  if (head === 'sudo' || head === 'doas') {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (t === '--') {
        j++
        break
      }
      if (t.startsWith('-')) {
        const flag = t.includes('=') ? t.slice(0, t.indexOf('=')) : t
        j += SUDO_VALUE_FLAGS.has(flag) && !t.includes('=') ? 2 : 1
        continue
      }
      break
    }
    if (j < rest.length) out.push(rest.slice(j).join(' '))
    return out
  }
  if (head === 'nohup') {
    if (rest.length > 0) out.push(rest.join(' '))
    return out
  }
  if (head === 'timeout') {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (t === '-s' || t === '-k' || t === '--signal' || t === '--kill-after') {
        j += 2
        continue
      }
      if (t.startsWith('-')) {
        j++
        continue
      }
      break
    }
    // duration token
    if (j < rest.length) j++
    if (j < rest.length) out.push(rest.slice(j).join(' '))
    return out
  }
  if (head === 'command' || head === 'builtin') {
    let j = 0
    while (j < rest.length && rest[j]!.startsWith('-')) j++
    if (j < rest.length) out.push(rest.slice(j).join(' '))
    return out
  }
  if (head === 'xargs') {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (t === '--') {
        j++
        break
      }
      if (t.startsWith('-')) {
        j += XARGS_VALUE_FLAGS.has(t) ? 2 : 1
        continue
      }
      break
    }
    if (j < rest.length) out.push(rest.slice(j).join(' '))
    return out
  }
  if (head === 'ssh') {
    let j = 0
    while (j < rest.length) {
      const t = rest[j]!
      if (t === '--') {
        j++
        break
      }
      if (t.startsWith('-')) {
        j += SSH_VALUE_FLAGS.has(t) ? 2 : 1
        continue
      }
      break
    }
    if (j < rest.length) {
      const host = rest[j]!
      const remote = rest.slice(j + 1)
      const joinedRemote = remote.join(' ').trim()
      if (joinedRemote) {
        out.push(`ssh ${host} ${joinedRemote}`)
        out.push(joinedRemote)
      }
    }
    return out
  }
  if (CODE_INTERPRETERS.has(head)) {
    for (let j = 0; j < rest.length; j++) {
      const t = rest[j]!
      const lower = t.toLowerCase()
      if (
        lower === '-c' ||
        lower === '-e' ||
        lower === '-r' ||
        lower === '--command' ||
        lower === '--eval' ||
        lower.startsWith('--command=') ||
        lower.startsWith('--eval=')
      ) {
        if (t.includes('=')) {
          const payload = t.slice(t.indexOf('=') + 1)
          if (payload) out.push(payload)
        } else if (j + 1 < rest.length) {
          out.push(rest[j + 1]!)
        }
        break
      }
    }
    return out
  }
  return out
}

function collectWrapperPayloads(cmd: string): string[] {
  const out: string[] = []
  const whole = cmd.trim()
  const wholeGroup = unwrapGroup(whole)
  if (wholeGroup !== null) {
    const inner = semicolonSeparated(wholeGroup)
    if (inner) {
      out.push(inner)
      for (const piece of splitSegments(inner)) {
        const trimmed = piece.text.trim()
        if (trimmed) out.push(...wrapperPayloads(trimmed))
      }
    }
  }
  for (const piece of splitSegments(cmd)) {
    const trimmed = piece.text.trim()
    if (!trimmed) continue
    out.push(...wrapperPayloads(trimmed))
  }
  return out
}

// ── Hardline + manual-only detection ─────────────────────────────────────────

const HARDLINE_CHECKS: Array<{ label: string; re: RegExp }> = [
  {
    label: 'recursive delete of filesystem root',
    re: /\brm\b(?=[^|;&\n]*(?:\s-[a-zA-Z]*[rR]|--recursive))[^|;&\n]*\s(?:\/(?:\*|\s|$)|(?:etc|usr|bin|sbin|lib|boot|sys|proc|dev|System|Library)(?:[\s/*]|$))/i,
  },
  {
    label: 'recursive delete of drive root or Windows system directory',
    re: /\brm\b(?=[^|;&\n]*(?:\s-[a-zA-Z]*[rR]|--recursive))[^|;&\n]*\s[A-Za-z]:(?:[\\/](?:\*|\s|$|Windows\b|System32\b))/i,
  },
  {
    label: 'recursive delete of drive root (rd/del)',
    re: /\b(?:rd|rmdir)\b[^|;&\n]*\/[a-z]*[sq][^|;&\n]*\s[A-Za-z]:[\\/](?:\*|\s|$)/i,
  },
  {
    label: 'recursive delete of drive root (del)',
    re: /\bdel\b[^|;&\n]*\/[a-z]*[sq][^|;&\n]*\s[A-Za-z]:[\\/](?:\*|\s|$)/i,
  },
  {
    label: 'recursive delete of home directory',
    re: /\brm\b(?=[^|;&\n]*(?:\s-[a-zA-Z]*[rR]|--recursive))[^|;&\n]*\s(?:~|\$HOME|\$\{HOME\})(?:\/\*)?(?=[\s;&|]|$)/i,
  },
  {
    label: 'filesystem format',
    re: /\bmkfs(?:\.[a-z0-9_-]+)?\b/i,
  },
  {
    label: 'raw block device overwrite (dd)',
    re: /\bdd\b[^|;&\n]*\bof\s*=\s*\/dev\/(?:sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*/i,
  },
  {
    label: 'raw block device redirect overwrite',
    re: />\s*\/dev\/(?:sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*/i,
  },
  {
    label: 'Windows drive format',
    re: /\bformat\s+[a-z]:(?:[\\/]|\s|$)/i,
  },
  {
    label: 'diskpart',
    re: /\bdiskpart\b/i,
  },
  {
    label: 'shadow copy deletion',
    re: /\b(?:vssadmin\s+delete\s+shadows|wmic\s+shadowcopy\s+delete)\b/i,
  },
  {
    label: 'fork bomb',
    re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    label: 'system shutdown/reboot',
    re: /(?:^|[;&|(\n]\s*|\b(?:sudo|doas|env\s+\S+)\s+)(?:shutdown|reboot|halt|poweroff)\b/i,
  },
  {
    label: 'init runlevel change',
    re: /(?:^|[;&|(\n]\s*|\b(?:sudo|doas)\s+)init\s+[06]\b/i,
  },
  {
    label: 'systemctl shutdown/reboot',
    re: /\bsystemctl\s+(?:poweroff|reboot|halt|kexec)\b/i,
  },
  {
    label: 'kill all processes',
    re: /\bkill\s+(?:-[a-zA-Z0-9]+\s+)*-1\b/i,
  },
  {
    label: 'password piped to sudo -S',
    re: /\b(?:echo|printf)\b[^|;&\n]*\|\s*sudo\b[^|;&\n]*(?:\s-[a-zA-Z]*S\b|--stdin\b)/i,
  },
  {
    label: 'password here-string to sudo -S',
    re: /\bsudo\b[^|;&\n]*(?:\s-[a-zA-Z]*S\b|--stdin\b)[^\n]*<<</i,
  },
]

function findHardlineInText(text: string): string | null {
  for (const check of HARDLINE_CHECKS) {
    if (check.re.test(text)) return `hardline: ${check.label}`
  }
  return null
}

function detectHardlineFromVariants(variants: readonly string[], maskedBase: string): string | null {
  const seen = new Set<string>()
  const candidates: string[] = []
  const add = (s: string): void => {
    const m = maskQuotedProse(s)
    if (!seen.has(m)) {
      seen.add(m)
      candidates.push(m)
    }
  }
  add(maskedBase)
  for (const v of variants) add(v)
  for (const text of candidates) {
    const hit = findHardlineInText(text)
    if (hit) return hit
  }
  return null
}

function detectManualOnlyFromVariants(variants: readonly string[], maskedBase: string): string | null {
  const texts = [maskedBase, ...variants.map((v) => maskQuotedProse(v))]
  for (const text of texts) {
    if (/(?:^|[;&|(\n]\s*|\b(?:sudo|doas)\s+)(?:osascript)(?:\s|$)/i.test(text)) {
      return 'osascript can automate or quit desktop applications and requires human confirmation'
    }
  }
  return null
}

// ── Public detection entry points ────────────────────────────────────────────

/** Non-null description when an unconditional catastrophic command floor matches. */
export function detectHardlineCommand(cmd: string): string | null {
  return analyzeShellCommand(cmd).hardlineMatch
}

/** Non-null reason when a command class must always require a human. */
export function detectManualOnlyCommand(cmd: string): string | null {
  return analyzeShellCommand(cmd).manualOnlyReason
}

/**
 * Analyze a shell command into deduplicated variants bounded by deterministic
 * variant/depth/step budgets.
 */
export function analyzeShellCommand(cmd: string): CommandDetectionVariants {
  const budget: Budget = { steps: 0, exhausted: false }
  const input = typeof cmd === 'string' ? cmd : ''
  const hidden = hasHiddenUnicodeChars(input)

  const variants: string[] = []
  const seen = new Set<string>()
  const depths = new Map<string, number>()

  const addVariant = (value: string, depth: number): boolean => {
    if (typeof value !== 'string') return false
    const v = value
    if (v.length === 0 || seen.has(v)) return false
    if (variants.length >= MAX_VARIANTS) {
      budget.exhausted = true
      return false
    }
    seen.add(v)
    variants.push(v)
    depths.set(v, depth)
    return true
  }

  // Charge the linear scans up front. Inert heredoc bodies are removed BEFORE
  // the base variant is recorded, so prose inside `cat <<EOF` can never be
  // inspected as if it were a command.
  charge(budget, input.length + 4)
  const heredocStripped = stripInertHeredocs(input)
  const base = heredocStripped
  const maskedBase = maskQuotedProse(base)
  const ansi = expandAnsiCQuotes(base)

  addVariant(base, 0)
  if (ansi !== base) {
    charge(budget, ansi.length)
    addVariant(ansi, 0)
  }

  // Iteratively transform variants. The array grows as we add payloads; the
  // MAX_VARIANTS cap plus visited set bounds the work deterministically.
  let cursor = 0
  while (cursor < variants.length) {
    if (!charge(budget, 1)) break
    const current = variants[cursor]!
    const depth = depths.get(current) ?? 0
    cursor++

    const deob = deobfuscateCommandWords(current)
    if (deob !== current && charge(budget, deob.length)) addVariant(deob, depth)

    const win = windowsNormalize(current)
    if (win !== null && win !== current && charge(budget, win.length)) addVariant(win, depth)

    if (depth < MAX_UNWRAP_DEPTH) {
      const payloads = collectWrapperPayloads(current)
      for (const p of payloads) {
        if (!charge(budget, p.length + 1)) break
        const trimmed = p.trim()
        if (!trimmed || trimmed === current) continue
        addVariant(trimmed, depth + 1)
        const pDeob = deobfuscateCommandWords(trimmed)
        if (pDeob !== trimmed) addVariant(pDeob, depth + 1)
        const pWin = windowsNormalize(trimmed)
        if (pWin !== null && pWin !== trimmed) addVariant(pWin, depth + 1)
      }
    } else {
      // There is more nesting than the budget allows us to see through.
      const probe = collectWrapperPayloads(current)
      if (probe.length > 0) budget.exhausted = true
    }
  }

  // If any variant would have been nested beyond MAX_UNWRAP_DEPTH, mark the
  // analysis incomplete even when the depth check above did not fire.
  if (!budget.exhausted) {
    for (const v of variants) {
      if ((depths.get(v) ?? 0) >= MAX_UNWRAP_DEPTH) {
        const nested = collectWrapperPayloads(v)
        if (nested.length > 0) {
          budget.exhausted = true
          break
        }
      }
    }
  }

  const hardline = detectHardlineFromVariants(variants, maskedBase)
  const manualOnlyReason = detectManualOnlyFromVariants(variants, maskedBase)

  return {
    variants,
    quoteMasked: maskedBase,
    scanIncomplete: budget.exhausted || hidden,
    hasHiddenUnicode: hidden,
    hardlineMatch: hardline,
    manualOnly: manualOnlyReason !== null,
    manualOnlyReason,
  }
}

// ── Allowlist operator check ─────────────────────────────────────────────────

function hasEvalLikeOption(cmd: string): boolean {
  if (/(?:^|\s)(?:-c|-e|--command|--eval)(?:\s|=|$)/i.test(cmd)) return true
  if (/\btest\b[^\n]*\s-v\b/i.test(cmd)) return true
  if (/(?:^|[\s;&|])\[\[(?:\s|$)/.test(cmd)) return true
  if (/\bprintf\b[^\n]*\s-v\b/i.test(cmd)) return true
  return false
}

/**
 * True when a command is too compound/dynamic for simple allowlist glob matching.
 */
export function hasAllowlistShellOperator(cmd: string): boolean {
  if (typeof cmd !== 'string' || cmd.length === 0) return false
  let quote: '"' | "'" | null = null
  let quotedOrEscapedControl = false
  let i = 0
  while (i < cmd.length) {
    const c = cmd[i]!
    if (quote === null) {
      if (c === '\\') {
        const n = cmd[i + 1]
        if (n !== undefined && ';&|<>`\n\r$(){}'.includes(n)) quotedOrEscapedControl = true
        i += 2
        continue
      }
      if (c === "'" || c === '"') {
        quote = c
        i++
        continue
      }
      if (c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '`' || c === '\n' || c === '\r') {
        return true
      }
      if (c === '$') {
        const n = cmd[i + 1]
        if (n === '(' || n === '{' || n === '[') return true
        i++
        continue
      }
      if (c === '{') return true
      i++
      continue
    }
    if (c === quote) {
      quote = null
      i++
      continue
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < cmd.length) {
        const n = cmd[i + 1]!
        if (n === '$' || n === '`') return true
        if (';&|<>`\n\r$(){}'.includes(n)) quotedOrEscapedControl = true
        i += 2
        continue
      }
      if (c === '$' || c === '`') return true
      if (';&|<>()\n\r{}'.includes(c)) quotedOrEscapedControl = true
      i++
      continue
    }
    // single-quoted
    if (';&|<>`\n\r(){}'.includes(c)) quotedOrEscapedControl = true
    i++
  }
  if (quote !== null) return true
  if (quotedOrEscapedControl && hasEvalLikeOption(cmd)) return true
  return false
}
