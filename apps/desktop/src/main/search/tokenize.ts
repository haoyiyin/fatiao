/**
 * search/tokenize.ts — tokenizer shared by the search INDEX writer and the QUERY
 * parser (issue #233). Pure: no fs, no electron, no dependencies. The whole
 * truth table is driven by `tokenize.selfcheck.mjs`.
 *
 * WHY A CUSTOM TOKENIZER
 * pi's memory pack uses FTS5's default `unicode61` tokenizer, which treats a
 * whole CJK run as one token — so `新增搜索功能` is not findable by the substring
 * `搜索`. We emit our own token stream instead and let FTS5 only store what we
 * hand it:
 *   · a CJK run of length ≥ 2  → every overlapping bigram (`搜索`, `索功`, `功能`)
 *   · a CJK run of length 1    → the character itself
 *   · a Latin/digit run        → one lowercased word
 * FTS5 then matches token equality; the service re-verifies CJK hits as真
 * substrings (see `textMatchesQuery`) so `搜索功能` cannot be faked by two
 * unrelated bigrams.
 */

/** Codepoint ranges treated as "CJK" (Han + kana + Hangul; ext A/B compat). */
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3040, 0x30ff], // Hiragana + Katakana
  [0x31f0, 0x31ff], // Katakana phonetic extensions
  [0x3400, 0x4dbf], // CJK Unified Ideographs Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0xac00, 0xd7af], // Hangul Syllables
  [0x20000, 0x2fa1f], // CJK Extension B+ (astral)
]

export function isCjkCodePoint(cp: number): boolean {
  for (const [lo, hi] of CJK_RANGES) if (cp >= lo && cp <= hi) return true
  return false
}

export function isCjkChar(ch: string): boolean {
  const cp = ch.codePointAt(0)
  return cp !== undefined && isCjkCodePoint(cp)
}

/** Unicode letter or number that is NOT CJK (one Latin/digit "word" char). */
const WORD_CHAR_RE = /[\p{L}\p{N}]/u
export function isWordChar(ch: string): boolean {
  return !isCjkChar(ch) && WORD_CHAR_RE.test(ch)
}

export function normalizeForSearch(s: unknown): string {
  return String(s ?? '').normalize('NFKC').toLowerCase()
}

/** Token stream the index stores for one block of text. */
export function searchTokens(text: unknown): string[] {
  const out: string[] = []
  let run = ''
  let runKind: 'cjk' | 'word' | null = null
  const flush = (): void => {
    if (!run) return
    if (runKind === 'word') {
      out.push(normalizeForSearch(run))
    } else {
      const chars = Array.from(run)
      if (chars.length === 1) out.push(chars[0])
      else for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1])
    }
    run = ''
    runKind = null
  }
  for (const ch of Array.from(String(text ?? ''))) {
    if (isCjkChar(ch)) {
      if (runKind !== 'cjk') flush()
      run += ch
      runKind = 'cjk'
    } else if (isWordChar(ch)) {
      if (runKind !== 'word') flush()
      run += ch
      runKind = 'word'
    } else {
      flush()
    }
  }
  flush()
  return out
}

/**
 * Frozen query contract (documented + tested):
 *   · Latin/digit words match whole indexed words (case-insensitive).
 *   · a CJK run of ≥ 2 chars matches as a SUBSTRING of the indexed text.
 *   · a single CJK char matches as a substring too (no bigram to index).
 */
export interface SearchQuery {
  /** FTS5 tokens that must ALL be present (empty for a single-CJK-char query). */
  tokens: string[]
  /** CJK runs (≥2 chars) re-verified as substrings.
   */
  cjk: string[]
  /** Single CJK characters, matched by substring scan.
   */
  singleCjk: string[]
  /** Latin/digit words (already token-equal); kept for snippet picking.
   */
  words: string[]
  /** True when there is nothing to search for after trimming.
   */
  empty: boolean
}

export function parseQuery(raw: unknown): SearchQuery {
  const s = String(raw ?? '').trim()
  const q: SearchQuery = { tokens: [], cjk: [], singleCjk: [], words: [], empty: true }
  if (!s) return q
  let run = ''
  let runKind: 'cjk' | 'word' | null = null
  const flush = (): void => {
    if (!run) return
    if (runKind === 'word') {
      const w = normalizeForSearch(run)
      q.words.push(w)
      q.tokens.push(w)
    } else {
      const chars = Array.from(run)
      if (chars.length === 1) {
        q.singleCjk.push(chars[0])
      } else {
        q.cjk.push(run)
        for (let i = 0; i + 1 < chars.length; i++) q.tokens.push(chars[i] + chars[i + 1])
      }
    }
    run = ''
    runKind = null
  }
  for (const ch of Array.from(s)) {
    if (isCjkChar(ch)) {
      if (runKind !== 'cjk') flush()
      run += ch
      runKind = 'cjk'
    } else if (isWordChar(ch)) {
      if (runKind !== 'word') flush()
      run += ch
      runKind = 'word'
    } else {
      flush()
    }
  }
  flush()
  q.empty = q.tokens.length === 0 && q.singleCjk.length === 0
  return q
}

/** FTS5 MATCH expression: every token quoted and ANDed. Empty string for none. */
export function buildMatchExpr(tokens: readonly string[]): string {
  return tokens.map((t) => '"' + t.replace(/"/g, '""') + '"').join(' AND ')
}

/**
 * True when `text` really satisfies the query: CJK runs as substrings, single
 * CJK chars as substrings. Latin tokens are already guaranteed by the FTS
 * candidate step (token equality), so they are not re-checked here.
 */
export function textMatchesQuery(text: unknown, query: SearchQuery): boolean {
  if (query.empty) return false
  const norm = normalizeForSearch(text)
  for (const run of query.cjk) if (!norm.includes(run)) return false
  for (const ch of query.singleCjk) if (!norm.includes(ch)) return false
  return true
}

/**
 * Snippet around the first query term found in `text`; the raw (un-normalized)
 * text is sliced so the UI can show original casing. Falls back to a lead-in
 * window when nothing matches (a token hit whose surrounding text is odd).
 */
export function makeSnippet(text: unknown, query: SearchQuery, radius = 60): string {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const norm = normalizeForSearch(raw)
  const needles = [...query.cjk, ...query.singleCjk, ...query.words].filter(Boolean)
  let at = -1
  for (const n of needles) {
    const i = norm.indexOf(n)
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  if (at < 0) return raw.length > radius * 2 ? raw.slice(0, radius * 2) + '…' : raw
  const start = Math.max(0, at - radius)
  const end = Math.min(raw.length, at + radius)
  return (start > 0 ? '…' : '') + raw.slice(start, end) + (end < raw.length ? '…' : '')
}
