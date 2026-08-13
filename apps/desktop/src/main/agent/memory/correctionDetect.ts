/**
 * Lightweight correction detector: two-pass filter on user text.
 *
 * Port of pi-hermes-memory correction detection algorithm:
 *   1. Suppress patterns (fenced code, URLs, error descriptions, questions)
 *   2. Negative patterns → not a correction (EN + ZH)
 *   3. Strong patterns → correction (EN + ZH)
 *   4. Weak patterns only if match at index 0 AND remainder has a directive word (EN + ZH)
 *
 * Returns null if no correction detected, or { kind:'correction', snippet }.
 * Designed to be called inline during onUserMessage — no LLM, no I/O, no deps.
 *
 * NO pi-hermes-memory import.  Pure sync.
 */

// ── Types ───────────────────────────────────────────────────────────

export interface CorrectionMatch {
  kind: 'correction'
  /** The sentence/segment that triggered detection (up to 200 chars) */
  snippet: string
}

// ── Suppress patterns ──────────────────────────────────────────────
// Structural false positives: code blocks, URLs, error descriptions, questions.
// Checked first — if any match, skip correction detection entirely.

const SUPPRESS_PATTERNS: RegExp[] = [
  // Code/content quotes — user is quoting or describing code, not correcting
  /```[\s\S]*```/,                         // fenced code blocks
  /`[^`]{20,}`/,                           // long inline code (≥20 chars)
  /https?:\/\/\S+/,                         // URLs
  /(?:error|warning|bug|issue|mistake|wrong)\s+(?:message|code|line|number|output)/i,
  /it\s+says?\s+(?:wrong|error|not\s+right)/i,
  /the\s+(?:error|bug|mistake|problem)\s+(?:is|was|occurs)/i,
  /i\s+(?:got|see|found|encountered)\s+(?:an?\s+)?(?:error|bug|wrong|mistake)/i,
  /this\s+(?:code|function|script|file|program|test|output)\s+(?:is|does|returns|shows)/i,
  // Question formats — not a correction
  /^(?:is|are|does|can|should|would|will|what|why|how|where|when|who)\b/i,
]

// ── EN patterns (literal from pi-hermes-memory CORRECTION_* constants) ──

const EN_NEGATIVE_PATTERNS: RegExp[] = [
  /^no worries/i,
  /^no problem/i,
  /^no thanks/i,
  /^no need/i,
  /^actually.{0,10}(looks? great|perfect|good|correct|right)/i,
  /^stop.{0,5}(there|here|for now)/i,
]

const EN_STRONG_PATTERNS: RegExp[] = [
  /don'?t do that/i,
  /not like that/i,
  /^I said\b/i,
  /^I told you\b/i,
  /we already discussed/i,
  /^please don'?t/i,
  /^that'?s not what I/i,
  /that'?s wrong/i,
  /you'?re wrong/i,
]

const EN_WEAK_PATTERNS: RegExp[] = [
  /^no[,\.\s!]/i,
  /^wrong[,\.\s!]/i,
  /^actually[,\.\s]/i,
  /^stop[,\.\s!]/i,
]

const EN_DIRECTIVE_WORDS: string[] = [
  "use", "don't", "dont", "do", "try", "make",
  "run", "install", "add", "remove", "delete",
  "change", "fix", "put", "set", "write",
  "go", "stop", "start",
]

// ── ZH patterns (hermes-equivalent spirit — high confidence only) ──

/** ZH negative: polite dismissals, confirmations — not corrections */
const ZH_NEGATIVE_PATTERNS: RegExp[] = [
  /没关系/,
  /没事[儿啦吧嘛]?[，,。\s!]/,
  /不用了/,
  /其实(?:挺?好|可以|不错)/,
  /先停|停一下/,
]

/**
 * ZH strong: high-confidence correction signals.
 *
 * Included: 别这样, 不是这样, 你说错了, 搞/弄/记错了, 我说过/我告诉过你,
 *          请不要 (as correction), 不对 with punctuation context, 错了, 别瞎说
 *
 * NOT included (preferences/spam, not corrections):
 *          请记住, 记住这个, bare 应该是, 以后都/别, 下次不要, 其实不是, 实际上不是
 */
const ZH_STRONG_PATTERNS: RegExp[] = [
  /不对[，,。\s!]/,               // 不对，应该用 pnpm / 这个不对，应该用 pnpm (mid-sentence + punctuation)
  /别[这這]样[做说]?/,           // 别这样/别这样做/别这样说
  /不是[这這]样/,                // 不是这样/不是這樣的
  /你说错了/,                    // you said wrong
  /搞错了/,                      // made a mistake
  /弄错了/,                      // made a mistake
  /记错了/,                      // remembered wrong
  /我说过/,                      // I said (before)
  /我告诉过你/,                  // I told you
  /请不要[用做试装运行]|请不要这样/,  // please don't (as correction)
  /^错了[，,。！!\s]/,            // start-anchored 错了，… — not 「出错了」 / 「报错了」
  /别[瞎乱胡][说講弄]|别胡扯/,    // don't talk nonsense
]

/** ZH weak: start-anchored correction openers — need directive word in remainder */
const ZH_WEAK_PATTERNS: RegExp[] = [
  /^不[，,。\s!]/,
  /^错[，,。\s!]/,
  /^其实[，,\s]/,
  /^停[，,。\s!]/,
]

const ZH_DIRECTIVE_WORDS: string[] = [
  "用", "别", "不要", "改", "删",
  "写成", "换成", "改成", "装", "运行",
  "做", "试试", "应该", "该", "使用",
  "执行", "安装", "添加", "移除", "删除",
  "修改", "设置", "放",
]

// ── Helpers ─────────────────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasDirectiveWord(remainder: string, words: string[]): boolean {
  if (words.length === 0) return false
  for (const word of words) {
    if (/[a-zA-Z']/.test(word)) {
      if (new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i').test(remainder)) return true
    } else if (remainder.includes(word)) {
      return true
    }
  }
  return false
}

function extractSnippet(text: string, maxLen = 200): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen - 1) + '…'
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * Check if user text is a correction (boolean gate).
 * Uses the full two-pass filter: suppress → negative → strong → weak+directive.
 */
export function isCorrection(text: string): boolean {
  return detectCorrection(text) !== null
}

/**
 * Detect whether `userText` contains a correction worth saving.
 *
 * Two-pass filter (hermes algorithm):
 *   1. Suppress structural false positives (code, URLs, errors, questions)
 *   2. Negative patterns suppress (EN then ZH)
 *   3. Strong patterns always trigger (EN then ZH)
 *   4. Weak patterns trigger only if match at index 0 AND directive word in remainder (EN then ZH)
 *
 * Returns null if no correction detected.
 *
 * The caller (memoryHooks / memoryLearn) decides whether to call
 * maybeBackgroundReview or flush the detected snippet into a memory entry.
 */
export function detectCorrection(userText: string): CorrectionMatch | null {
  if (!userText || !userText.trim()) return null

  // ── Pass 0: Structural suppress ──
  for (const re of SUPPRESS_PATTERNS) {
    if (re.test(userText)) return null
  }

  // ── Pass 1: Negative patterns (EN then ZH) ──
  for (const re of EN_NEGATIVE_PATTERNS) {
    if (re.test(userText)) return null
  }
  for (const re of ZH_NEGATIVE_PATTERNS) {
    if (re.test(userText)) return null
  }

  // ── Pass 2: Strong patterns (EN then ZH) ──
  for (const re of EN_STRONG_PATTERNS) {
    if (re.test(userText)) {
      return { kind: 'correction', snippet: extractSnippet(userText) }
    }
  }
  for (const re of ZH_STRONG_PATTERNS) {
    if (re.test(userText)) {
      return { kind: 'correction', snippet: extractSnippet(userText) }
    }
  }

  // ── Pass 3: Weak patterns (EN then ZH) — only if match at index 0 + directive ──
  for (const re of EN_WEAK_PATTERNS) {
    const m = re.exec(userText)
    if (m && m.index === 0) {
      const remainder = userText.slice(m[0].length).trim()
      if (hasDirectiveWord(remainder, EN_DIRECTIVE_WORDS)) {
        return { kind: 'correction', snippet: extractSnippet(userText) }
      }
    }
  }
  for (const re of ZH_WEAK_PATTERNS) {
    const m = re.exec(userText)
    if (m && m.index === 0) {
      const remainder = userText.slice(m[0].length).trim()
      if (hasDirectiveWord(remainder, ZH_DIRECTIVE_WORDS)) {
        return { kind: 'correction', snippet: extractSnippet(userText) }
      }
    }
  }

  return null
}
