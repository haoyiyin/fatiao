// hostAskTool.ts — native host ask-user tool (issue #117).
//
// Ports the `ask` pack backend/tools.json into a host-owned TypeScript module.
// The canonical model-facing tool name is `ask_question`; the legacy pack names
// stay accepted as aliases during migration.

import { raiseAskUser } from './askUserUi'
import { getCurrentAgentSessionId } from './runContext'
import type { AskUserOptionItem } from './types'

export const ASK_QUESTION_TOOL_NAME = 'ask_question'

export const ASK_QUESTION_LEGACY_NAMES = [
  'plugin_ask_question',
  'plugin.ask.question',
  'ask_user_question',
  'ask.user.question',
] as const

export const ASK_QUESTION_DESCRIPTION =
  "Use `ask_question` to ask the user 1–4 structured questions (2–4 options each) when intent is unclear (missing path/params, ambiguous goal). Prefer this over guessing. Each question: question + header (≤16 chars) + options with label+description; put the recommended option first and mark it '(Recommended)'; never invent reserved labels like 'Other'/'Type something.'; set multiSelect only when multiple answers are valid; one call may hold several questions. User can pick an option, type a custom answer, or cancel (Esc)."

export const ASK_QUESTION_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      items: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1 },
          header: { type: 'string', minLength: 1, maxLength: 16 },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', minLength: 1, maxLength: 60 },
                description: { type: 'string', minLength: 1 },
                preview: { type: 'string' },
              },
              required: ['label', 'description'],
            },
          },
          multiSelect: { type: 'boolean' },
        },
        required: ['question', 'header', 'options'],
      },
    },
  },
  required: ['questions'],
}

export type AskQuestionOption = {
  label: string
  description: string
  preview?: string
}

export type AskQuestionItem = {
  question: string
  header: string
  options: AskQuestionOption[]
  multiSelect?: true
}

export type NormalizedAskParams = { questions: AskQuestionItem[] }

export type NormalizeAskResult =
  | { ok: true; value: NormalizedAskParams }
  | { ok: false; error: string }

const ASK_MAX_QUESTIONS = 4
const ASK_OPTIONS_MIN = 2
const ASK_OPTIONS_MAX = 4
const ASK_HEADER_MAX = 16
const RESERVED = new Set(['Other', 'Type something.', 'Next'])

function firstNonEmpty(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function coerceOption(raw: unknown): AskQuestionOption | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const label = firstNonEmpty(r.label, r.title, r.text, r.value)
  if (!label) return null
  const description = firstNonEmpty(r.description, r.detail, r.desc) ?? label
  const preview = typeof r.preview === 'string' && r.preview.trim() ? r.preview : undefined
  const base = { label: label.slice(0, 60), description }
  return preview ? { ...base, preview } : base
}

function coerceQuestion(raw: unknown): AskQuestionItem | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const question = firstNonEmpty(r.question, r.description, r.prompt, r.text)
  if (!question) return null
  const header = (firstNonEmpty(r.header, r.label, r.title) ?? question).slice(0, ASK_HEADER_MAX)
  if (!Array.isArray(r.options)) return null
  const options: AskQuestionOption[] = []
  for (const o of r.options) {
    const c = coerceOption(o)
    if (c) options.push(c)
  }
  if (options.length < ASK_OPTIONS_MIN || options.length > ASK_OPTIONS_MAX) return null
  return r.multiSelect === true
    ? { question, header, options, multiSelect: true }
    : { question, header, options }
}

export function normalizeAskUserParams(raw: unknown): NormalizeAskResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'no_questions' }
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.questions) || rec.questions.length === 0) {
    return { ok: false, error: 'no_questions' }
  }
  if (rec.questions.length > ASK_MAX_QUESTIONS) {
    return { ok: false, error: 'too_many_questions' }
  }

  const questions: AskQuestionItem[] = []
  const seen = new Set<string>()
  for (const item of rec.questions) {
    const q = coerceQuestion(item)
    if (!q) return { ok: false, error: 'missing_question' }
    if (seen.has(q.question)) return { ok: false, error: 'duplicate_question' }
    seen.add(q.question)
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

function formatOptionLine(option: AskQuestionOption, index: number): string {
  return `${index + 1}. ${option.label} — ${option.description}`
}

function parseIndex(token: string, count: number): number | null {
  const i = Number.parseInt(token, 10) - 1
  return i >= 0 && i < count ? i : null
}

function optionLabels(q: AskQuestionItem): string[] {
  return q.options.map((o) => o.label)
}

function resolveOption(q: AskQuestionItem, raw: string): AskQuestionOption | undefined {
  const value = raw.trim()
  if (!value) return undefined
  const byLabel = q.options.find((o) => o.label === value)
  if (byLabel) return byLabel
  const lines = q.options.map(formatOptionLine)
  const lineIdx = lines.indexOf(value)
  if (lineIdx >= 0) return q.options[lineIdx]
  const idx = parseIndex(value, q.options.length)
  if (idx != null) return q.options[idx]
  return undefined
}

export type AskAnswerEntry =
  | {
      questionIndex: number
      question: string
      kind: 'option'
      answer: string
      preview?: string
    }
  | {
      questionIndex: number
      question: string
      kind: 'custom'
      answer: string
    }
  | {
      questionIndex: number
      question: string
      kind: 'multi'
      answer: string | null
      selected: string[]
    }

export type AskQuestionnaireResult = {
  answers: AskAnswerEntry[]
  cancelled: boolean
  error?: string
}

export function formatForModel(result: AskQuestionnaireResult): string {
  if (result.error) return `Error: ${result.error}`
  if (result.cancelled) {
    return 'User cancelled the questionnaire (DECLINE). Do not treat as an answer. Ask in plain chat if needed, or stop.'
  }
  const lines = result.answers.map((a) => {
    if (a.kind === 'multi') {
      return `Q${a.questionIndex + 1} [${a.question}]: multi → ${a.selected?.join(', ') || '(none)'}`
    }
    return `Q${a.questionIndex + 1} [${a.question}]: ${a.kind} → ${a.answer}`
  })
  return `User answers:\n${lines.join('\n')}`
}

const NO_SESSION = `Error: ${ASK_QUESTION_TOOL_NAME} requires an active session context. The tool cannot be used outside of an agent run.`

export function formatAskFailure(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const reason = raw.replace(/^askRaise failed:\s*/, '')
  if (/no active ask-user (session|run) context/.test(reason)) return NO_SESSION
  return `Error: ${reason}`
}

type AskRaiseFn = (payload: unknown, sessionId?: string) => unknown | Promise<unknown>

function unwrapAnswer(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    if ('answer' in rec) return rec.answer
    if ('value' in rec) return rec.value
  }
  return value
}

function resolveRaise(
  second?: unknown,
  third?: unknown,
  fourth?: unknown,
): { sessionId?: string; askRaise?: AskRaiseFn } {
  let sessionId: string | undefined
  let askRaise: AskRaiseFn | undefined
  const take = (v: unknown, allowFunction: boolean) => {
    if (typeof v === 'string') {
      if (!sessionId) sessionId = v
      return
    }
    if (allowFunction && typeof v === 'function') {
      askRaise = v as AskRaiseFn
      return
    }
    if (v && typeof v === 'object') {
      const r = v as Record<string, unknown>
      if (!sessionId && typeof r.sessionId === 'string') sessionId = r.sessionId
      if (!askRaise) {
        if (typeof r.askRaise === 'function') askRaise = r.askRaise as AskRaiseFn
        else if (typeof r.askUser === 'function') askRaise = r.askUser as AskRaiseFn
        else if (typeof r.raiseAskUser === 'function') {
          const fn = r.raiseAskUser as (...a: unknown[]) => unknown
          askRaise = async (payload, sid) => unwrapAnswer(await fn(payload, sid))
        }
      }
      if (!askRaise && r.host && typeof (r.host as Record<string, unknown>).call === 'function') {
        // legacy bridge shape is not enough for ask; leave default below
      }
    }
  }
  take(second, true)
  take(third, true)
  take(fourth, true)
  return { sessionId, askRaise }
}

async function defaultRaise(payload: unknown, sessionId?: string): Promise<unknown> {
  const { answer } = await raiseAskUser(payload, sessionId)
  return answer
}

export async function runQuestionnaire(
  params: NormalizedAskParams,
  askRaise: AskRaiseFn = defaultRaise,
  sessionId?: string,
): Promise<AskQuestionnaireResult> {
  const answers: AskAnswerEntry[] = []
  const raise = async (payload: unknown): Promise<unknown> => {
    const value = await askRaise(payload, sessionId)
    return unwrapAnswer(value)
  }

  for (let qi = 0; qi < params.questions.length; qi++) {
    const q = params.questions[qi]
    const options = optionLabels(q)

    if (q.multiSelect) {
      const payload = {
        kind: 'multi_select',
        title: q.header,
        message: q.question,
        options,
        askOptions: q.options.map((o) => ({
          label: o.label,
          description: o.description,
          ...(o.preview ? { preview: o.preview } : {}),
        })),
        allowCustom: true,
      }
      const value = await raise(payload)
      if (value === null || value === undefined) return { answers, cancelled: true }
      if (Array.isArray(value)) {
        const selected = value
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter(Boolean)
        if (selected.length === 0) return { answers, cancelled: true }
        answers.push({
          questionIndex: qi,
          question: q.question,
          kind: 'multi',
          answer: selected.join(', '),
          selected,
        })
        continue
      }
      const single = typeof value === 'string' ? value.trim() : String(value ?? '').trim()
      if (!single) return { answers, cancelled: true }
      const resolved = resolveOption(q, single)
      const selected = resolved ? [resolved.label] : [single]
      answers.push({
        questionIndex: qi,
        question: q.question,
        kind: 'multi',
        answer: selected.join(', '),
        selected,
      })
      continue
    }

    const payload = {
      kind: 'select',
      title: q.header,
      message: q.question,
      options,
      askOptions: q.options.map((o) => ({
        label: o.label,
        description: o.description,
        ...(o.preview ? { preview: o.preview } : {}),
      })),
      allowCustom: true,
    }
    const value = await raise(payload)
    if (value === null || value === undefined) return { answers, cancelled: true }
    const chosen = typeof value === 'string' ? value : String(value)
    if (!chosen.trim()) return { answers, cancelled: true }
    const resolved = resolveOption(q, chosen)
    if (resolved) {
      answers.push({
        questionIndex: qi,
        question: q.question,
        kind: 'option',
        answer: resolved.label,
        ...(resolved.preview ? { preview: resolved.preview } : {}),
      })
    } else {
      answers.push({ questionIndex: qi, question: q.question, kind: 'custom', answer: chosen })
    }
  }
  return { answers, cancelled: false }
}

/**
 * Executes one ask_question call. Flexible argument shapes:
 *   executeAskQuestion(params, sessionId?, askRaise?)
 *   executeAskQuestion(params, ctx)
 *   executeAskQuestion(params, ctx, toolCtx)
 */
export async function executeAskQuestion(
  params: unknown,
  second?: unknown,
  third?: unknown,
  fourth?: unknown,
): Promise<string> {
  const norm = normalizeAskUserParams(params)
  if (!norm.ok) return `Error: invalid questionnaire (${norm.error})`
  const { sessionId, askRaise } = resolveRaise(second, third, fourth)
  try {
    const result = await runQuestionnaire(norm.value, askRaise ?? defaultRaise, sessionId)
    return formatForModel(result)
  } catch (err) {
    return formatAskFailure(err)
  }
}

export type HostAskToolOptions = {
  sessionId?: string
  askRaise?: AskRaiseFn
}

function piResult(text: string): {
  content: Array<{ type: 'text'; text: string }>
  details?: unknown
  toString(): string
} {
  return {
    content: [{ type: 'text' as const, text }],
    toString: () => text,
  }
}

export function createHostAskToolDef(opts: HostAskToolOptions = {}) {
  const execute = async (
    arg1: unknown,
    arg2?: unknown,
    arg3?: unknown,
    arg4?: unknown,
  ): Promise<unknown> => {
    const piStyle = typeof arg1 === 'string'
    const params = piStyle ? arg2 : arg1
    const candidates = piStyle ? [arg3, arg4] : [arg2]
    const toolCtx = candidates.find(
      (v) =>
        v &&
        typeof v === 'object' &&
        !(v instanceof AbortSignal) &&
        ('sessionId' in (v as Record<string, unknown>) ||
          'runId' in (v as Record<string, unknown>) ||
          'cwd' in (v as Record<string, unknown>) ||
          'seat' in (v as Record<string, unknown>)),
    ) as { sessionId?: string } | undefined
    const sessionId =
      opts.sessionId ??
      (toolCtx && typeof toolCtx === 'object'
        ? (toolCtx.sessionId ?? undefined)
        : undefined) ??
      getCurrentAgentSessionId()
    const text = await executeAskQuestion(params, {
      sessionId,
      ...(opts.askRaise ? { askRaise: opts.askRaise } : {}),
    })
    return piStyle ? piResult(text) : text
  }

  return {
    name: ASK_QUESTION_TOOL_NAME,
    label: ASK_QUESTION_TOOL_NAME,
    description: ASK_QUESTION_DESCRIPTION,
    parameters: ASK_QUESTION_PARAMETERS,
    fn: execute,
    execute,
  }
}

/** Registers the native ask_question tool through a pi extension factory. */
export function createHostAskExtension(opts: HostAskToolOptions = {}) {
  return (pi: { registerTool?: (tool: unknown) => void }): void => {
    const def = createHostAskToolDef(opts)
    if (typeof pi?.registerTool === 'function') pi.registerTool(def)
  }
}
