/**
 * Lightweight correction detector: pattern filter on user text.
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

// ── Strong correction patterns (Chinese + English) ─────────────────

// Each pattern maps to a label for debugging; only the pattern is tested.
interface Pattern {
  regex: RegExp
  label: string
}

const STRONG_PATTERNS: Pattern[] = [
  // ── Chinese explicit corrections ──
  { regex: /不[对對]/, label: '不对' },
  { regex: /别[这這]样[做说]?/, label: '别这样' },
  { regex: /不是[这這]样/, label: '不是这样' },
  { regex: /应该是/, label: '应该是' },
  { regex: /错了/, label: '错了' },
  { regex: /你说错了/, label: '你说错了' },
  { regex: /搞错了/, label: '搞错了' },
  { regex: /弄错了/, label: '弄错了' },
  { regex: /记错了/, label: '记错了' },
  { regex: /别[乱亂胡说瞎][说講写弄]/, label: '别乱说/别瞎说' },
  { regex: /其实[不是是]/, label: '其实不是' },
  { regex: /实际上[不是是]/, label: '实际上不是' },
  { regex: /请记住/, label: '请记住' },
  { regex: /记住[这這]个/, label: '记住这个' },
  { regex: /以后[都别]/, label: '以后都/以后别' },
  { regex: /下次不要/, label: '下次不要' },

  // ── English explicit corrections ──
  { regex: /\bdon'?t\s+(do\s+)?(that|this)\b/i, label: "don't do that" },
  { regex: /\b(that'?s|that\s+is)\s+wrong\b/i, label: "that's wrong" },
  { regex: /\b(that'?s|that\s+is)\s+not\s+(right|correct|what\s+i\s+(meant|wanted|said|asked))/i, label: "that's not right" },
  { regex: /\byou'?re\s+wrong\b/i, label: "you're wrong" },
  { regex: /\bno[,!.][\s]*that'?s\s+not/i, label: 'no, not that' },
  { regex: /\bactually[,]?\s+(it'?s|i\s+(meant|wanted|said|prefer|need))/, label: 'actually I meant' },
  { regex: /\bi\s+(meant|said|wanted|asked|prefer|need|told\s+you)\b/i, label: 'I meant/said/wanted' },
  { regex: /\b(remember|note)\s+(this|that)\b/i, label: 'remember this' },
  { regex: /\bplease\s+(remember|don'?t\s+forget)\b/i, label: 'please remember' },
  { regex: /\bnext\s+time\s+(don'?t|please\s+don'?t|do)\b/i, label: 'next time do/dont' },
  { regex: /\bdon'?t\s+(ever|do\s+that\s+again)\b/i, label: "don't ever/again" },
  { regex: /\bnever\s+(do|say|use|call|write)\s+(that|this)\b/i, label: 'never do that' },
  { regex: /\bthat'?s\s+incorrect\b/i, label: "that's incorrect" },
  { regex: /\byou\s+(misunderstood|misinterpreted)\b/i, label: 'you misunderstood' },
  { regex: /\bi\s+prefer\b/i, label: 'I prefer' },
  { regex: /\bfrom\s+now\s+on\b/i, label: 'from now on' },
  { regex: /\bi\s+(always|never|usually)\s+(use|do|prefer|want)\b/i, label: 'I always/never use' },
  { regex: /\bmy\s+(name|preferred|timezone|os|setup|editor|shell)\s+is\b/i, label: 'my X is' },
  { regex: /\bthis\s+is\s+(wrong|incorrect|not\s+right)\b/i, label: 'this is wrong' },
]

// ── Negative suppress patterns ─────────────────────────────────────
// Patterns that look like corrections but are actually the user
// describing something else.  If any suppress pattern matches, skip.

const SUPPRESS_PATTERNS: RegExp[] = [
  // Code/content quotes — user is quoting or describing code, not correcting
  /```[\s\S]*```/,                         // fenced code blocks
  /`[^`]{20,}`/,                           // long inline code (≥20 chars)
  /https?:\/\/\S+/,                         // URLs
  /(?:error|warning|bug|issue|mistake|wrong)\s+(?:message|code|line|number|output)/i, // describing errors
  /it\s+says?\s+(?:wrong|error|not\s+right)/i, // quoting system output
  /the\s+(?:error|bug|mistake|problem)\s+(?:is|was|occurs)/i, // describing a bug
  /i\s+(?:got|see|found|encountered)\s+(?:an?\s+)?(?:error|bug|wrong|mistake)/i, // reporting errors
  /this\s+(?:code|function|script|file|program|test|output)\s+(?:is|does|returns|shows)/i, // describing code
  // Question formats — not a correction
  /^(?:is|are|does|can|should|would|will|what|why|how|where|when|who)\b/i,
]

// ── Snippet extraction ─────────────────────────────────────────────

function extractSnippet(text: string, maxLen = 200): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen - 1) + '…'
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * Detect whether `userText` contains a correction that is worth saving.
 *
 * Returns null if no strong correction signal detected, or if suppress patterns fire.
 *
 * The caller (memoryHooks / memoryLearn) decides whether to call
 * maybeBackgroundReview or flush the detected snippet into a memory entry.
 */
export function detectCorrection(userText: string): CorrectionMatch | null {
  if (!userText || !userText.trim()) return null

  // ── Suppress check first ──
  for (const re of SUPPRESS_PATTERNS) {
    if (re.test(userText)) return null
  }

  // ── Match strong patterns ──
  for (const { regex } of STRONG_PATTERNS) {
    if (regex.test(userText)) {
      return {
        kind: 'correction',
        snippet: extractSnippet(userText),
      }
    }
  }

  return null
}
