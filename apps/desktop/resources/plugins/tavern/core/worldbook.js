// Tavern core — World Info (worldbook / lorebook) activation engine.
//
// Pure ESM, node builtins only, no top-level await, no dependencies. Sibling of
// card.js / preset.js / macros.js. The pipeline calls activateWorldInfo() once
// per generation to learn which lore entries to inject, and where.
//
// ── book shape (frozen contract) ────────────────────────────────────────────
//   book = {
//     name: string,
//     description: string,
//     entries: WorldInfoEntry[],        // always an array internally
//     ...unknownTopLevelFields,         // preserved verbatim on round trips
//   }
//
//   WorldInfoEntry = {
//     uid, key: string[], keysecondary: string[],
//     comment: string, content: string,
//     constant: boolean, disable: boolean,
//     selective: boolean, selectiveLogic: 0|1|2|3,
//     order: number,
//     position: WI_POSITION,
//     depth: number, role: 0|1|2,        // role: 0 system / 1 user / 2 assistant
//     excludeRecursion, preventRecursion: boolean,
//     delayUntilRecursion: number,       // 0 = immediate, N = only from round N
//     probability: number, useProbability: boolean,
//     group: string[], groupOverride: boolean, groupWeight: number,
//     useGroupScoring: boolean|null,
//     scanDepth: number|null, caseSensitive: boolean|null,
//     matchWholeWords: boolean|null,
//     triggers: string[],
//     characterFilter: { names: string[], tags: string[], isExclude: boolean, ... },
//     useRegex: boolean, outletName: string,
//     ...unknownEntryFields,             // preserved verbatim
//   }
//
// normalizeBook() accepts BOTH the SillyTavern shape (entries as a uid-keyed
// object, `keys`/`keysecondary`/`enabled`/`insertion_order`) and the CCv2/V3
// shape (entries as an array, `keys`/`secondary_keys`/`enabled`/`insertion_order`
// /`name`). Unknown top-level and per-entry fields survive a round trip.
// bookToStJson() writes the SillyTavern shape back out (entries -> uid object).
//
// ── positions ───────────────────────────────────────────────────────────────
// Following SillyTavern, the six non-injected positions collapse into two
// buckets: BEFORE_CHAR / AFTER_CHAR / BEFORE_EM / AFTER_EM go into `before`,
// BEFORE_AN / AFTER_AN go into `after`. AT_DEPTH produces depth injections and
// OUTLET accumulates named outlet text (joined by '\n', in `order` ascending).
// The concrete position of each hit is reported in `matched[].reason`.
//
// ── recursion ───────────────────────────────────────────────────────────────
// opt.maxRecursionSteps is the number of extra recursion passes:
//   0 (default)  -> recursion off, a single evaluation pass
//   N > 0        -> up to N extra passes; activated content feeds the scan buffer
//   N < 0        -> unlimited (bounded by DEFAULT_MAX_RECURSION_ROUNDS)
// `excludeRecursion` keeps an entry out of the recursion passes (it is only
// evaluated in pass 0); `preventRecursion` keeps its content out of the scan
// buffer (it cannot trigger others); `delayUntilRecursion` makes it eligible
// only from pass N onward.

export const WI_POSITION = {
  BEFORE_CHAR: 0,
  AFTER_CHAR: 1,
  BEFORE_AN: 2,
  AFTER_AN: 3,
  AT_DEPTH: 4,
  BEFORE_EM: 5,
  AFTER_EM: 6,
  OUTLET: 7,
}

const POSITION_NAMES = [
  'before_char',
  'after_char',
  'before_an',
  'after_an',
  'at_depth',
  'before_em',
  'after_em',
  'outlet',
]

const POSITION_BY_NAME = {}
for (let i = 0; i < POSITION_NAMES.length; i++) POSITION_BY_NAME[POSITION_NAMES[i]] = i

// SillyTavern's two injection buckets (see the header note).
const BEFORE_POSITIONS = new Set([
  WI_POSITION.BEFORE_CHAR,
  WI_POSITION.AFTER_CHAR,
  WI_POSITION.BEFORE_EM,
  WI_POSITION.AFTER_EM,
])
const AFTER_POSITIONS = new Set([WI_POSITION.BEFORE_AN, WI_POSITION.AFTER_AN])

const ROLE_NAMES = ['system', 'user', 'assistant']

const SELECTIVE_BY_NAME = {
  and_any: 0,
  andany: 0,
  not_all: 1,
  notall: 1,
  not_any: 2,
  notany: 2,
  and_all: 3,
  andall: 3,
}

const SOURCE_KINDS = new Set(['chat', 'persona', 'character', 'global'])

// Default order when an entry specifies none (matches SillyTavern's 100).
const DEFAULT_ORDER = 100
const DEFAULT_GROUP_WEIGHT = 100
const DEFAULT_DEPTH = 4
const DEFAULT_SCAN_DEPTH = 4
const DEFAULT_MAX_RECURSION_ROUNDS = 1000 // safety cap for the "unlimited" mode

// Every entry field the normalizer owns: aliases are consumed here and the
// canonical field is regenerated on export, so they are never duplicated as
// "unknown" fields. Anything NOT listed is preserved verbatim. `name` is
// intentionally absent: CCv2's `name` is a real field that SillyTavern keeps,
// so it survives as an unknown field while also seeding `comment`.
const ENTRY_CONSUMED = new Set([
  'uid',
  'id',
  'key',
  'keys',
  'keysecondary',
  'secondary_keys',
  'comment',
  'content',
  'constant',
  'disable',
  'enabled',
  'selective',
  'selectiveLogic',
  'order',
  'insertion_order',
  'priority',
  'position',
  'depth',
  'role',
  'excludeRecursion',
  'preventRecursion',
  'delayUntilRecursion',
  'probability',
  'useProbability',
  'group',
  'groupOverride',
  'groupPrioritize',
  'groupWeight',
  'useGroupScoring',
  'scanDepth',
  'caseSensitive',
  'matchWholeWords',
  'triggers',
  'characterFilter',
  'useRegex',
  'outletName',
  'outlet',
])

// ── small coercion helpers ──────────────────────────────────────────────────

function deepCopy(value) {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

// Normalization must never hand back references into the caller's object.
function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? deepCopy(value) : {}
}

function num(v, d) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return d
}

function bool(v, d) {
  if (typeof v === 'boolean') return v
  if (v === undefined || v === null) return d
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true') return true
    if (s === 'false') return false
  }
  return !!v
}

function boolOrNull(v) {
  if (v === undefined || v === null) return null
  return bool(v, null)
}

function str(v, d) {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return d
  return String(v)
}

// Non-empty string list. `d` is returned when `v` carries nothing usable.
function strArr(v, d = []) {
  let arr
  if (Array.isArray(v)) arr = v
  else if (typeof v === 'string' && v !== '') arr = [v]
  else return d
  const out = []
  for (const item of arr) {
    if (item === undefined || item === null) continue
    const s = typeof item === 'string' ? item : String(item)
    if (s !== '') out.push(s)
  }
  return out
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

function uniqueOrdered(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

// ── field normalizers ───────────────────────────────────────────────────────

function toPosition(v) {
  if (typeof v === 'string') {
    const s = v
      .trim()
      .replace(/([a-z])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/[-\s]+/g, '_')
    if (Object.prototype.hasOwnProperty.call(POSITION_BY_NAME, s)) return POSITION_BY_NAME[s]
    const n = Number(v)
    if (Number.isFinite(n) && n >= 0 && n <= 7) return Math.trunc(n)
    return WI_POSITION.BEFORE_CHAR
  }
  const n = num(v, WI_POSITION.BEFORE_CHAR)
  return n >= 0 && n <= 7 ? Math.trunc(n) : WI_POSITION.BEFORE_CHAR
}

function toRole(v) {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'user') return 1
    if (s === 'assistant' || s === 'char' || s === 'ai') return 2
    return 0
  }
  const n = num(v, 0)
  return n === 1 ? 1 : n === 2 ? 2 : 0
}

function toSelectiveLogic(v) {
  if (typeof v === 'string') {
    const key = v.trim().toLowerCase().replace(/[-\s]+/g, '_')
    if (Object.prototype.hasOwnProperty.call(SELECTIVE_BY_NAME, key)) return SELECTIVE_BY_NAME[key]
    const n = Number(v)
    if (Number.isFinite(n)) return clamp(Math.trunc(n), 0, 3)
    return 0
  }
  return clamp(Math.trunc(num(v, 0)), 0, 3)
}

function toGroup(v) {
  if (Array.isArray(v)) {
    const out = []
    for (const item of v) {
      if (item === undefined || item === null) continue
      const s = String(item).trim()
      if (s !== '') out.push(s)
    }
    return uniqueOrdered(out)
  }
  if (typeof v === 'string') {
    return uniqueOrdered(
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    )
  }
  return []
}

function toCharacterFilter(v) {
  const r = plainObject(v)
  return {
    ...r, // unknown filter fields preserved verbatim
    isExclude: bool(r.isExclude, false),
    names: strArr(r.names),
    tags: strArr(r.tags),
  }
}

function toDelay(v) {
  if (v === true) return 1
  if (v === false || v === undefined || v === null) return 0
  return Math.max(0, Math.trunc(num(v, 0)))
}

// ── normalizeBook / bookToStJson ────────────────────────────────────────────

function normalizeEntry(raw, objectKey, index) {
  const r = plainObject(raw)

  // Unknown per-entry fields are copied first, then the canonical fields are
  // written on top. Aliases (keys/secondary_keys/enabled/...) are dropped so a
  // later export regenerates exactly one spelling of each field.
  const out = {}
  for (const [k, v] of Object.entries(r)) {
    if (ENTRY_CONSUMED.has(k)) continue
    out[k] = v
  }

  let uid = null
  if (objectKey !== undefined && objectKey !== null && objectKey !== '') {
    uid = num(objectKey, null)
    if (uid === null) uid = String(objectKey)
  }
  if (r.uid !== undefined && r.uid !== null) uid = num(r.uid, r.uid)
  if (uid === null && r.id !== undefined && r.id !== null) uid = num(r.id, r.id)
  if (uid === null) uid = index != null ? index : 0

  out.uid = uid
  out.key = strArr(r.key !== undefined ? r.key : r.keys)
  out.keysecondary = strArr(r.keysecondary !== undefined ? r.keysecondary : r.secondary_keys)
  out.comment = str(r.comment !== undefined ? r.comment : r.name, '')
  out.content = str(r.content, '')
  out.constant = bool(r.constant, false)
  out.disable =
    r.disable !== undefined
      ? bool(r.disable, false)
      : r.enabled !== undefined
        ? !bool(r.enabled, true)
        : false
  out.selective = bool(r.selective, false)
  out.selectiveLogic = toSelectiveLogic(r.selectiveLogic)
  out.order = num(r.order !== undefined ? r.order : r.insertion_order !== undefined ? r.insertion_order : r.priority, DEFAULT_ORDER)
  out.position = toPosition(r.position)
  out.depth = Math.max(0, Math.trunc(num(r.depth, DEFAULT_DEPTH)))
  out.role = toRole(r.role)
  out.excludeRecursion = bool(r.excludeRecursion, false)
  out.preventRecursion = bool(r.preventRecursion, false)
  out.delayUntilRecursion = toDelay(r.delayUntilRecursion)
  out.probability = clamp(num(r.probability, 100), 0, 100)
  out.useProbability = bool(r.useProbability, false)
  out.group = toGroup(r.group)
  out.groupOverride = bool(r.groupOverride !== undefined ? r.groupOverride : r.groupPrioritize, false)
  out.groupWeight = num(r.groupWeight, DEFAULT_GROUP_WEIGHT)
  out.useGroupScoring = boolOrNull(r.useGroupScoring)
  out.scanDepth = r.scanDepth === undefined || r.scanDepth === null || r.scanDepth === '' ? null : Math.max(0, Math.trunc(num(r.scanDepth, DEFAULT_SCAN_DEPTH)))
  out.caseSensitive = boolOrNull(r.caseSensitive)
  out.matchWholeWords = boolOrNull(r.matchWholeWords)
  out.triggers = strArr(r.triggers)
  out.characterFilter = toCharacterFilter(r.characterFilter)
  out.useRegex = bool(r.useRegex, false)
  out.outletName = str(r.outletName !== undefined ? r.outletName : r.outlet, '')

  return out
}

function rawEntries(raw) {
  if (Array.isArray(raw)) return raw.map((entry, i) => ['', entry, i])
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([key, entry], i) => [key, entry, i])
  }
  return []
}

/**
 * Normalize any accepted world book into the frozen book shape.
 *
 * Accepts a SillyTavern book (entries keyed by uid) and a CCv2/V3
 * `character_book` (entries as an array). Unknown top-level and per-entry
 * fields are preserved verbatim; the returned object never aliases `raw`.
 *
 * @param {object} raw
 * @returns {{name:string, description:string, entries:object[]}}
 */
export function normalizeBook(raw) {
  const r = plainObject(raw)
  const out = {}
  for (const [k, v] of Object.entries(r)) {
    if (k === 'entries') continue
    out[k] = v
  }

  out.name = str(r.name, '')
  out.description = str(r.description, '')
  out.entries = rawEntries(r.entries).map(([objectKey, entry, index]) => normalizeEntry(entry, objectKey, index))
  return out
}

// ST stores a book's meta as a JSON *string* inside extensions; keep that
// quirk so files we re-import look exactly like the ones SillyTavern writes.
function stMetaJson(value) {
  return JSON.stringify({ ...(value && typeof value === 'object' ? value : {}), entries: {} }, null, 4)
}

/**
 * Serialize a normalized book back to the SillyTavern shape.
 *
 * `entries` becomes a uid-keyed object, `group` becomes the comma-joined string
 * ST uses, aliases are regenerated, and unknown fields survive. Output is
 * 2-space indented JSON text (utf8, no BOM).
 *
 * @param {object} book a book from normalizeBook()
 * @returns {string}
 */
export function bookToStJson(book) {
  const b = book && typeof book === 'object' ? book : {}
  const out = {}
  for (const [k, v] of Object.entries(b)) {
    if (k === 'entries') continue
    out[k] = v
  }

  out.entries = {}
  const entries = Array.isArray(b.entries) ? b.entries : []
  const usedUids = new Set()
  entries.forEach((entry, index) => {
    const e = entry && typeof entry === 'object' ? entry : {}
    const o = {}
    for (const [k, v] of Object.entries(e)) {
      if (ENTRY_CONSUMED.has(k)) continue
      o[k] = v
    }
    o.uid = e.uid !== undefined && e.uid !== null ? e.uid : index
    o.key = Array.isArray(e.key) ? [...e.key] : strArr(e.key)
    o.keysecondary = Array.isArray(e.keysecondary) ? [...e.keysecondary] : strArr(e.keysecondary)
    o.comment = str(e.comment, '')
    o.content = str(e.content, '')
    o.constant = bool(e.constant, false)
    o.disable = bool(e.disable, false)
    o.selective = bool(e.selective, false)
    o.selectiveLogic = toSelectiveLogic(e.selectiveLogic)
    o.order = num(e.order, DEFAULT_ORDER)
    o.position = toPosition(e.position)
    o.depth = Math.max(0, Math.trunc(num(e.depth, DEFAULT_DEPTH)))
    o.role = toRole(e.role)
    o.excludeRecursion = bool(e.excludeRecursion, false)
    o.preventRecursion = bool(e.preventRecursion, false)
    o.delayUntilRecursion = toDelay(e.delayUntilRecursion)
    o.probability = clamp(num(e.probability, 100), 0, 100)
    o.useProbability = bool(e.useProbability, false)
    o.group = toGroup(e.group).join(', ')
    o.groupOverride = bool(e.groupOverride, false)
    o.groupWeight = num(e.groupWeight, DEFAULT_GROUP_WEIGHT)
    o.useGroupScoring = boolOrNull(e.useGroupScoring)
    o.scanDepth = e.scanDepth ?? null
    o.caseSensitive = boolOrNull(e.caseSensitive)
    o.matchWholeWords = boolOrNull(e.matchWholeWords)
    o.triggers = Array.isArray(e.triggers) ? [...e.triggers] : strArr(e.triggers)
    o.characterFilter = toCharacterFilter(e.characterFilter)
    o.useRegex = bool(e.useRegex, false)
    o.outletName = str(e.outletName, '')
    o.extensions = e.extensions !== undefined ? e.extensions : { position: toPosition(e.position) }
    // The ST shape keys entries by uid, so a duplicate silently drops one on
    // export. Input can carry duplicates (the editor reused `length + 1` after
    // a delete), so renumber the collision instead of losing data.
    let uid = o.uid
    if (usedUids.has(String(uid))) {
      let next = index
      while (usedUids.has(String(next))) next += 1
      uid = next
      o.uid = uid
    }
    usedUids.add(String(uid))
    out.entries[String(uid)] = o
  })

  // Only reshape extensions when it is a plain object; an ST-authored string
  // (ST stores its meta as a JSON string) is preserved verbatim.
  if (out.extensions !== undefined && out.extensions !== null && typeof out.extensions === 'object') {
    out.extensions = stMetaJson(out.extensions)
  }
  return JSON.stringify(out, null, 2)
}

// ── history scanning ────────────────────────────────────────────────────────

// historyText convention (frozen): messages are pre-joined with '\n' and every
// message starts with '\x01{name}: '. Any line that does not begin with '\x01'
// is a continuation of the message above it (i.e. content with embedded
// newlines). Splitting therefore anchors on '\x01', not on '\n'.
function splitHistory(historyText) {
  const text = typeof historyText === 'string' ? historyText : ''
  if (text === '') return []
  const messages = []
  let current = null
  for (const line of text.split('\n')) {
    if (line.charAt(0) === '\x01') {
      current = line
      messages.push(current)
    } else if (current !== null) {
      current += '\n' + line
    }
    // A leading continuation line (no preceding message) is dropped: it can
    // never carry a `\x01{name}: ` prefix, so it is not attributable to anyone.
  }
  return messages
}

// Depth is measured in messages back from the end: 1 = the most recent line.
/**
 * Cheap ReDoS guard for world-book regex keys (user data, evaluated on every
 * turn against the whole scan buffer). Node cannot time out a synchronous
 * regex, so reject the patterns that actually blow up: absurd length, nested
 * quantifiers around a group (`(a+)+`, `(a*)*`, `(x+){2,}` ...), and a
 * quantified group of alternatives that can start the same way
 * (`(a|aa)+$` — the shape the nested-quantifier rule misses; measured 3.4 s at
 * 33 chars, >10 s at 35, on the request thread).
 * A rejected pattern simply never matches — never throws, never hangs.
 */
const MAX_REGEX_SOURCE = 200
const NESTED_QUANTIFIER = /\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\d+,)/

/** True when the quantified group's branches can overlap at their first atom. */
function overlappingAlternation(src) {
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '(') continue
    let depth = 0
    let j = i
    let closed = false
    for (; j < src.length; j += 1) {
      const ch = src[j]
      if (ch === '\\') {
        j += 1
        continue
      }
      if (ch === '[') {
        j += 1
        while (j < src.length && src[j] !== ']') {
          if (src[j] === '\\') j += 1
          j += 1
        }
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          closed = true
          break
        }
      }
    }
    if (!closed) return false // unbalanced — let RegExp reject it later
    const inner = src.slice(i + 1, j)
    const quantified = /^\s*(?:[+*]|\{\d+,)/.test(src.slice(j + 1))
    if (quantified && inner.includes('|')) {
      // Top-level branches only; nested groups make the head unknown.
      const branches = []
      let d = 0
      let cur = ''
      for (let k = 0; k < inner.length; k += 1) {
        const ch = inner[k]
        if (ch === '\\') {
          cur += ch + String(inner[k + 1] || '')
          k += 1
          continue
        }
        if (ch === '(') d += 1
        if (ch === ')') d -= 1
        if (ch === '|' && d === 0) {
          branches.push(cur)
          cur = ''
          continue
        }
        cur += ch
      }
      branches.push(cur)
      const heads = new Set()
      for (const raw of branches) {
        const branch = raw.replace(/^\^/, '').trim()
        if (!branch) return true // an empty branch is optional = overlaps
        const head = branch.charAt(0) === '\\' ? branch.slice(0, 2) : branch.charAt(0)
        if (head === '.') return true // wildcard overlaps everything
        if (heads.has(head)) return true
        heads.add(head)
      }
    }
  }
  return false
}

function safeRegexSource(source) {
  const src = typeof source === 'string' ? source : ''
  if (src.length > MAX_REGEX_SOURCE) return false
  if (NESTED_QUANTIFIER.test(src)) return false
  return !overlappingAlternation(src)
}

function recentDepthMessages(historyText, scanDepth) {
  const messages = splitHistory(historyText)
  const depth = scanDepth == null ? DEFAULT_SCAN_DEPTH : Math.max(0, Math.trunc(scanDepth))
  if (depth <= 0) return []
  return messages.slice(Math.max(0, messages.length - depth))
}

function entryScanDepth(entry, fallback) {
  if (entry.scanDepth !== null && entry.scanDepth !== undefined) return entry.scanDepth
  return fallback == null ? DEFAULT_SCAN_DEPTH : fallback
}

// ── keyword matching ────────────────────────────────────────────────────────

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// `text` is the raw haystack; case folding happens inside keyMatches per the
// entry's case policy.
function keyMatches(text, key, entry) {
  const caseSensitive = entry.caseSensitive === true
  let source = key
  let flags = caseSensitive ? '' : 'i'

  // A key shaped `/pattern/flags` is a regex regardless of `useRegex`.
  if (source.length >= 2 && source.charAt(0) === '/' && source.lastIndexOf('/') > 0) {
    const last = source.lastIndexOf('/')
    const body = source.slice(1, last)
    const declared = source.slice(last + 1)
    if (/^[a-z]*$/.test(declared)) {
      source = body
      flags = declared
      if (!caseSensitive && !flags.includes('i')) flags += 'i'
    }
  }

  if (entry.useRegex || source !== key) {
    if (!safeRegexSource(source)) return false
    try {
      const re = new RegExp(source, flags)
      re.lastIndex = 0
      return re.test(text)
    } catch {
      return false // invalid regex never matches (skip, never throw)
    }
  }

  if (entry.matchWholeWords) {
    if (!safeRegexSource(key)) return false
    try {
      return new RegExp(`\\b${escapeRegExp(key)}\\b`, flags).test(text)
    } catch {
      return false
    }
  }

  const hay = caseSensitive ? text : text.toLowerCase()
  return hay.includes(caseSensitive ? key : key.toLowerCase())
}

// A constant entry needs no keys; every other entry must match >= 1 primary key.
function primaryHit(entry, haystack) {
  if (entry.constant) return true
  for (const key of entry.key) {
    if (key === '') continue
    if (keyMatches(haystack, key, entry)) return true
  }
  return false
}

function secondaryHit(entry, haystack) {
  for (const key of entry.keysecondary) {
    if (key === '') continue
    if (keyMatches(haystack, key, entry)) return true
  }
  return false
}

// selectiveLogic: 0 AND ANY / 1 NOT ALL / 2 NOT ANY / 3 AND ALL.
// With no secondary keys the condition is trivially satisfied (ST behaviour).
function selectivePass(entry, haystack) {
  if (!entry.selective) return true
  const keys = entry.keysecondary
  if (keys.length === 0) return true
  const notAll = () => !keys.every((k) => k !== '' && keyMatches(haystack, k, entry))
  switch (entry.selectiveLogic) {
    case 1:
      return notAll()
    case 2:
      return !secondaryHit(entry, haystack)
    case 3:
      return keys.every((k) => k !== '' && keyMatches(haystack, k, entry))
    case 0:
    default:
      return secondaryHit(entry, haystack)
  }
}

// ── probability / triggers / character filter ───────────────────────────────

function probabilityPass(entry, rng) {
  if (!entry.useProbability) return true
  const p = clamp(num(entry.probability, 100), 0, 100)
  if (p <= 0) return false
  if (p >= 100) return true
  return rng() * 100 < p
}

function triggerPass(entry, genType) {
  const triggers = entry.triggers
  if (triggers.length === 0) return true
  return genType != null && triggers.includes(genType)
}

// When the caller supplies no character context at all (no name, no tags), a
// filter is treated as unfiltered. But once a filter exists and the character
// name is unknown, the entry cannot be judged, so it stays off to avoid
// inserting unrelated lore into someone else's card.
function characterFilterPass(entry, ctx) {
  const filter = entry.characterFilter
  const names = filter.names || []
  const tags = filter.tags || []
  if (names.length === 0 && tags.length === 0) return true

  const name = ctx.name
  const charTags = ctx.tags
  const hasName = name !== undefined && name !== null && name !== ''
  // Tag matching needs an explicit tag list; an empty list is a real "no tags"
  // answer rather than missing context.
  const hasTagContext = Array.isArray(charTags)
  if (!hasName && !hasTagContext) return false

  const nameHit = hasName && names.includes(name)
  const tagHit = hasTagContext && tags.length > 0 && tags.some((t) => charTags.includes(t))
  const hit = nameHit || tagHit
  return filter.isExclude ? !hit : hit
}

// ── grouping ────────────────────────────────────────────────────────────────

// Keep one activated entry per inclusion group. `useGroupScoring` first narrows
// each group to the entries with the highest matched-key count. Then
// groupOverride/groupPrioritize picks the highest `order`; otherwise one entry
// is drawn at random weighted by `groupWeight`. The winner is decided once and
// cached for the whole activation, so a losing entry never resurfaces later.
function applyGroups(activated, rng, decided) {
  const groups = new Map()
  for (const record of activated) {
    for (const group of record.entry.group) {
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(record)
    }
  }

  const dropped = new Set()
  const winners = new Map()
  for (const [group, candidates] of groups) {
    if (decided.has(group)) {
      const kept = decided.get(group)
      for (const record of candidates) if (record !== kept) dropped.add(record)
      continue
    }

    const pool = candidates.filter((record) => !dropped.has(record))
    if (pool.length === 0) continue

    let scored = pool
    if (pool.some((record) => record.entry.useGroupScoring)) {
      const max = Math.max(...pool.map((record) => record.matchCount))
      scored = pool.filter((record) => record.matchCount === max)
    }

    let winner
    if (scored.some((record) => record.entry.groupOverride)) {
      winner = scored.reduce((best, record) => (record.entry.order > best.entry.order ? record : best))
    } else {
      winner = pickWeighted(scored, rng)
    }

    winners.set(group, winner)
    for (const record of pool) if (record !== winner) dropped.add(record)
  }

  for (const [group, winner] of winners) decided.set(group, winner)
  return activated.filter((record) => !dropped.has(record))
}

function pickWeighted(records, rng) {
  let total = 0
  for (const record of records) total += Math.max(0, num(record.entry.groupWeight, DEFAULT_GROUP_WEIGHT))
  if (total <= 0) {
    // No usable weight: fall back to the highest order, then a coin flip.
    const withOrder = records.reduce((best, record) => (record.entry.order > best.entry.order ? record : best))
    const top = records.filter((record) => record.entry.order === withOrder.entry.order)
    return top[0]
  }
  let target = rng() * total
  for (const record of records) {
    target -= Math.max(0, num(record.entry.groupWeight, DEFAULT_GROUP_WEIGHT))
    if (target < 0) return record
  }
  return records[records.length - 1]
}

// ── engine ──────────────────────────────────────────────────────────────────

function countMatchedKeys(entry, haystack) {
  let n = 0
  for (const key of entry.key) {
    if (key !== '' && keyMatches(haystack, key, entry)) n += 1
  }
  return n
}

// Build the haystack an entry sees: the card text plus the entry's recent
// message window (message lines, as ST scans them).
function entryHaystack(entry, cardText, historyText, globalScanDepth) {
  const messages = recentDepthMessages(historyText, entryScanDepth(entry, globalScanDepth))
  const parts = []
  if (cardText) parts.push(cardText)
  if (messages.length) parts.push(messages.join('\n'))
  return parts.join('\n')
}

function mergeVars(vars) {
  const src = vars && typeof vars === 'object' ? vars : {}
  return { char: src.char !== undefined && src.char !== null ? src.char : null, user: src.user !== undefined && src.user !== null ? src.user : null }
}

function emptyResult() {
  return { before: [], after: [], atDepth: [], outlets: {}, matched: [] }
}

/**
 * Evaluate every worldbook source against the generation context and return
 * the entries to inject.
 *
 * @param {object} opts
 * @param {{kind:string, book:object}[]} opts.sources chat/persona/character/global books
 * @param {string} opts.historyText pre-joined history ('\x01{name}: ' lines)
 * @param {string} opts.cardText card description / personality / scenario text
 * @param {string} opts.genType normal|continue|swipe|regenerate|impersonate|quiet
 * @param {string} opts.strategy evenly|character-first|global-first
 * @param {number} opts.scanDepth default recent-message depth (default 4)
 * @param {number} opts.tokenBudget token cap for injection (<=0 = unlimited)
 * @param {number} opts.maxRecursionSteps extra recursion passes (0 = off)
 * @param {() => number} opts.rng
 * @param {{char:any,user:any}} opts.vars
 * @param {string} [opts.characterName] char name for characterFilter
 * @param {string[]} [opts.characterTags] char tags for characterFilter
 * @returns {{before:string[], after:string[], atDepth:object[], outlets:object, matched:object[]}}
 */
export function activateWorldInfo(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const rng = typeof o.rng === 'function' ? o.rng : Math.random
  const genType = typeof o.genType === 'string' ? o.genType : 'normal'
  const strategy = typeof o.strategy === 'string' ? o.strategy : 'evenly'
  const globalScanDepth = o.scanDepth == null ? DEFAULT_SCAN_DEPTH : Math.max(0, Math.trunc(o.scanDepth))
  const tokenBudget = typeof o.tokenBudget === 'number' && Number.isFinite(o.tokenBudget) ? o.tokenBudget : 0
  const maxSteps = o.maxRecursionSteps == null ? 0 : Math.trunc(o.maxRecursionSteps)
  const cardText = typeof o.cardText === 'string' ? o.cardText : ''
  const historyText = typeof o.historyText === 'string' ? o.historyText : ''
  const vars = mergeVars(o.vars)

  const ctx = {
    name: typeof o.characterName === 'string' ? o.characterName : typeof vars.char === 'string' ? vars.char : null,
    tags: Array.isArray(o.characterTags) ? o.characterTags : Array.isArray(o.tags) ? o.tags : null,
  }

  const sources = Array.isArray(o.sources) ? o.sources : []

  // Flatten sources into a stable, back-to-front candidate order. `strategy`
  // decides which book kind wins a tie on `order`.
  // `evenly` (ST's default) ignores where an entry came from: everything is one
  // big file sorted by order. The other two strategies rank by source first.
  const STRATEGY_RANK = {
    evenly: { chat: 0, persona: 0, character: 0, global: 0 },
    'character-first': { character: 0, persona: 1, chat: 2, global: 3 },
    'global-first': { global: 0, chat: 1, persona: 2, character: 3 },
  }
  const kindRank = STRATEGY_RANK[strategy] || STRATEGY_RANK.evenly
  const candidates = []
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue
    const kind = SOURCE_KINDS.has(source.kind) ? source.kind : 'global'
    const book = source.book ? normalizeBook(source.book) : null
    if (!book) continue
    for (const entry of book.entries) {
      candidates.push({
        entry,
        source: kind,
        rank: kindRank[kind],
        matchCount: 0,
        round: 0,
      })
    }
  }

  // Stable sort: rank first (specific book wins ties), then order ascending.
  candidates.sort((a, b) => (a.rank - b.rank) || (a.entry.order - b.entry.order))

  const activatedSet = new Set()
  const activated = []
  const rejected = new Set()
  const decided = new Map()

  const tryActivate = (record, haystack, round) => {
    if (activatedSet.has(record) || rejected.has(record)) return
    const entry = record.entry
    if (entry.disable) {
      rejected.add(record)
      return
    }
    const isRecursionRound = round > 0
    if (isRecursionRound && entry.excludeRecursion) return // not rejected, just not yet
    if (entry.delayUntilRecursion > round) return // may activate in a later pass
    if (!primaryHit(entry, haystack)) return
    if (!selectivePass(entry, haystack)) return
    if (!triggerPass(entry, genType)) return
    if (!characterFilterPass(entry, ctx)) return
    if (!probabilityPass(entry, rng)) {
      rejected.add(record)
      return
    }
    record.matchCount = countMatchedKeys(entry, haystack)
    record.round = round
    activatedSet.add(record)
    activated.push(record)
  }

  // Pass 0: card text + recent history for every candidate.
  for (const record of candidates) {
    if (record.entry.delayUntilRecursion > 0) continue // first opportunity is pass >= delay
    tryActivate(record, entryHaystack(record.entry, cardText, historyText, globalScanDepth), 0)
  }

  // Recursion passes: activated content enlarges the scan buffer for the
  // candidates not yet activated.
  const unlimited = maxSteps < 0
  const recursionCap = unlimited ? DEFAULT_MAX_RECURSION_ROUNDS : maxSteps
  for (let round = 1; round <= recursionCap; round++) {
    const extra = []
    for (const record of activated) {
      if (record.round >= round) continue // activated this round or later: content not yet in the buffer
      const e = record.entry
      if (e.preventRecursion) continue // its content may not trigger other entries
      if (e.content) extra.push(e.content)
    }
    if (extra.length === 0) break

    let found = false
    for (const record of candidates) {
      if (activatedSet.has(record) || rejected.has(record)) continue
      const entry = record.entry
      if (entry.delayUntilRecursion > round) continue
      const haystack = [entryHaystack(entry, cardText, historyText, globalScanDepth), ...extra].join('\n')
      const before = activatedSet.size
      tryActivate(record, haystack, round)
      if (activatedSet.size > before) found = true
    }
    if (!found) {
      // Nothing new fired; stop unless a delayed entry is still waiting for a
      // later pass (the buffer cannot change, but the delay gate can open).
      const pending = candidates.some(
        (record) => !activatedSet.has(record) && !rejected.has(record) && record.entry.delayUntilRecursion > round,
      )
      if (!pending) break
    }
  }

  // Counts already reflect whichever haystack activated each entry; only the
  // group phase (which may inspect counts) runs afterwards.
  let final = applyGroups(activated, rng, decided)

  final = final.map((record) => {
    const entry = record.entry
    const reason = describeReason(entry, record)
    return { record, entry, reason }
  })

  // Drop by `order` descending (highest first) until the budget fits. KEEP the
  // low-order entries, matching ST's priority sense.
  if (tokenBudget > 0) {
    let total = 0
    for (const hit of final) total += estimateTokens(hit.entry.content)
    if (total > tokenBudget) {
      const byDropOrder = [...final].sort((a, b) => b.entry.order - a.entry.order)
      const kept = new Set(final)
      for (const hit of byDropOrder) {
        if (total <= tokenBudget) break
        kept.delete(hit)
        total -= estimateTokens(hit.entry.content)
      }
      final = final.filter((hit) => kept.has(hit))
    }
  }

  // Position dispatch.
  const result = emptyResult()
  const outletsMap = new Map()
  for (const hit of final) {
    const entry = hit.entry
    if (entry.position === WI_POSITION.OUTLET) {
      // An outlet entry without a name cannot be pulled in by {{outlet::X}}:
      // skip it instead of dumping its text under a placeholder key.
      if (!entry.outletName) continue
      const name = entry.outletName
      if (!outletsMap.has(name)) outletsMap.set(name, [])
      outletsMap.get(name).push(entry)
    } else if (entry.position === WI_POSITION.AT_DEPTH) {
      result.atDepth.push({
        depth: entry.depth,
        role: ROLE_NAMES[entry.role] || 'system',
        content: entry.content,
        order: entry.order,
      })
    } else if (AFTER_POSITIONS.has(entry.position)) {
      result.after.push(entry.content)
    } else {
      result.before.push(entry.content)
    }
  }

  // Outlets: entries sharing an outlet are joined by '\n' in `order` ascending.
  for (const [name, entries] of outletsMap) {
    const ordered = [...entries].sort((a, b) => a.order - b.order)
    result.outlets[name] = ordered.map((e) => e.content).join('\n')
  }

  // atDepth follows insertion order by numeric `order` ascending.
  result.atDepth.sort((a, b) => a.order - b.order)

  result.matched = final.map((hit) => ({
    uid: hit.entry.uid,
    source: hit.record.source,
    content: hit.entry.content,
    reason: hit.reason,
  }))

  return result
}

function describeReason(entry, record) {
  const position = POSITION_NAMES[entry.position] || 'before_char'
  const parts = [`position=${position}`]
  if (entry.constant) parts.push('constant')
  else parts.push(`keys=${entry.key.length}`)
  if (entry.selective && entry.keysecondary.length) parts.push(`selective=${entry.selectiveLogic}`)
  if (record.matchCount > 0) parts.push(`matches=${record.matchCount}`)
  if (record.round > 0) parts.push(`recursion=${record.round}`)
  return parts.join(' ')
}

// Rough token estimate: ST counts roughly one token per four characters. Only
// used for the tokenBudget comparison, so an approximation is enough.
function estimateTokens(text) {
  const s = typeof text === 'string' ? text : ''
  return Math.ceil(s.length / 4)
}
