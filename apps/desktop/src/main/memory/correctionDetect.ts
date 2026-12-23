// Lightweight correction detector: two-pass filter on user text.
// Host-owned port of resources/plugins/memory/correctionDetect.js (pure sync, no deps).

const SUPPRESS_PATTERNS = [
  /```[\s\S]*```/,
  /`[^`]{20,}`/,
  /https?:\/\/\S+/,
  /(?:error|warning|bug|issue|mistake|wrong)\s+(?:message|code|line|number|output)/i,
  /it\s+says?\s+(?:wrong|error|not\s+right)/i,
  /the\s+(?:error|bug|mistake|problem)\s+(?:is|was|occurs)/i,
  /i\s+(?:got|see|found|encountered)\s+(?:an?\s+)?(?:error|bug|wrong|mistake)/i,
  /this\s+(?:code|function|script|file|program|test|output)\s+(?:is|does|returns|shows)/i,
  /^(?:is|are|does|can|should|would|will|what|why|how|where|when|who)\b/i,
]

const EN_NEGATIVE_PATTERNS = [
  /^no worries/i,
  /^no problem/i,
  /^no thanks/i,
  /^no need/i,
  /^actually.{0,10}(looks? great|perfect|good|correct|right)/i,
  /^stop.{0,5}(there|here|for now)/i,
]

const EN_STRONG_PATTERNS = [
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

const EN_WEAK_PATTERNS = [
  /^no[,\.\s!]/i,
  /^wrong[,\.\s!]/i,
  /^actually[,\.\s]/i,
  /^stop[,\.\s!]/i,
]

const EN_DIRECTIVE_WORDS = [
  'use', "don't", 'dont', 'do', 'try', 'make',
  'run', 'install', 'add', 'remove', 'delete',
  'change', 'fix', 'put', 'set', 'write',
  'go', 'stop', 'start',
]

const ZH_NEGATIVE_PATTERNS = [
  /没关系/,
  /没事[儿啦吧嘛]?[，,。\s!]/,
  /不用了/,
  /其实(?:挺?好|可以|不错)/,
  /先停|停一下/,
]

const ZH_STRONG_PATTERNS = [
  /不对[，,。\s!]/,
  /别[这這]样[做说]?/,
  /不是[这這]样/,
  /你说错了/,
  /搞错了/,
  /弄错了/,
  /记错了/,
  /我说过/,
  /我告诉过你/,
  /请不要[用做试装运行]|请不要这样/,
  /^错了[，,。！!\s]/,
  /别[瞎乱胡][说講弄]|别胡扯/,
]

const ZH_WEAK_PATTERNS = [
  /^不[，,。\s!]/,
  /^错[，,。\s!]/,
  /^其实[，,\s]/,
  /^停[，,。\s!]/,
]

const ZH_DIRECTIVE_WORDS = [
  '用', '别', '不要', '改', '删',
  '写成', '换成', '改成', '装', '运行',
  '做', '试试', '应该', '该', '使用',
  '执行', '安装', '添加', '移除', '删除',
  '修改', '设置', '放',
]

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

export interface CorrectionMatch {
  kind: 'correction'
  snippet: string
}

export function isCorrection(text: string): boolean {
  return detectCorrection(text) !== null
}

export function detectCorrection(userText: string): CorrectionMatch | null {
  if (!userText || !userText.trim()) return null

  for (const re of SUPPRESS_PATTERNS) {
    if (re.test(userText)) return null
  }

  for (const re of EN_NEGATIVE_PATTERNS) {
    if (re.test(userText)) return null
  }
  for (const re of ZH_NEGATIVE_PATTERNS) {
    if (re.test(userText)) return null
  }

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
