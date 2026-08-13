/**
 * Coerce ask_user_question args before validate/UI.
 * Small models often send description/label instead of question/header.
 */
export const ASK_MAX_QUESTIONS = 4
export const ASK_OPTIONS_MIN = 2
export const ASK_OPTIONS_MAX = 4
export const ASK_HEADER_MAX = 16

const RESERVED = new Set(['Other', 'Type something.', 'Next'])

export type AskOption = { label: string; description: string; preview?: string }
export type AskQuestion = {
  question: string
  header: string
  options: AskOption[]
  multiSelect?: boolean
}
export type AskParams = { questions: AskQuestion[] }

function firstNonEmpty(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function coerceOption(raw: unknown): AskOption | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const label = firstNonEmpty(r.label, r.title, r.text, r.value)
  if (!label) return null
  const description = firstNonEmpty(r.description, r.detail, r.desc) ?? label
  const preview = typeof r.preview === 'string' && r.preview.trim() ? r.preview : undefined
  return preview ? { label: label.slice(0, 60), description, preview } : { label: label.slice(0, 60), description }
}

function coerceQuestion(raw: unknown): AskQuestion | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const question = firstNonEmpty(r.question, r.description, r.prompt, r.text)
  if (!question) return null
  const header = (firstNonEmpty(r.header, r.label, r.title) ?? question).slice(0, ASK_HEADER_MAX)
  if (!Array.isArray(r.options)) return null
  const options: AskOption[] = []
  for (const o of r.options) {
    const c = coerceOption(o)
    if (c) options.push(c)
  }
  if (options.length < ASK_OPTIONS_MIN || options.length > ASK_OPTIONS_MAX) return null
  const q: AskQuestion = { question, header, options }
  if (r.multiSelect === true) q.multiSelect = true
  return q
}

export function normalizeAskUserParams(
  raw: unknown,
): { ok: true; value: AskParams } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'no_questions' }
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.questions) || rec.questions.length === 0) return { ok: false, error: 'no_questions' }
  if (rec.questions.length > ASK_MAX_QUESTIONS) return { ok: false, error: 'too_many_questions' }

  const questions: AskQuestion[] = []
  const qSeen = new Set<string>()
  for (const item of rec.questions) {
    const q = coerceQuestion(item)
    if (!q) return { ok: false, error: 'missing_question' }
    if (qSeen.has(q.question)) return { ok: false, error: 'duplicate_question' }
    qSeen.add(q.question)
    const labels = new Set<string>()
    for (const o of q.options) {
      if (RESERVED.has(o.label)) return { ok: false, error: 'reserved_label' }
      if (labels.has(o.label)) return { ok: false, error: 'duplicate_option_label' }
      labels.add(o.label)
    }
    questions.push(q)
  }
  return { ok: true, value: { questions } }
}
