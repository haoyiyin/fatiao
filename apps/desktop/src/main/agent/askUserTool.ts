/**
 * Native ask_user_question tool (Electron HITL).
 * Schema: up to 4 questions × 2–4 options; reserved labels Other / Type something. / Next.
 * Hosts select/input via IPC Modal (no pi-tui).
 */
import { defineTool, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { createFatiaoExtensionUIContext, getCurrentAskUserSessionId } from './askUserUi'

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

/** HITL 问卷上限（systemPrompt 同源引用，勿手写数字）。 */
export const ASK_MAX_QUESTIONS = 4
export const ASK_OPTIONS_MIN = 2
export const ASK_OPTIONS_MAX = 4

const RESERVED = new Set(['Other', 'Type something.', 'Next'])

const OptionSchema = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 60 }),
  description: Type.String({ minLength: 1 }),
  preview: Type.Optional(Type.String()),
})

const QuestionSchema = Type.Object({
  question: Type.String({ minLength: 1 }),
  header: Type.String({ minLength: 1, maxLength: 16 }),
  options: Type.Array(OptionSchema, { minItems: ASK_OPTIONS_MIN, maxItems: ASK_OPTIONS_MAX }),
  multiSelect: Type.Optional(Type.Boolean()),
})

const ParamsSchema = Type.Object({
  questions: Type.Array(QuestionSchema, { minItems: 1, maxItems: ASK_MAX_QUESTIONS }),
})

type Option = { label: string; description: string; preview?: string }
type Question = {
  question: string
  header: string
  options: Option[]
  multiSelect?: boolean
}
type Params = { questions: Question[] }

export type AskUserResult = {
  content: [{ type: 'text'; text: string }]
  details: {
    answers: Answer[]
    cancelled: boolean
    error?: string
  }
}

type Answer = {
  questionIndex: number
  question: string
  kind: 'option' | 'custom' | 'multi'
  answer: string | null
  selected?: string[]
  preview?: string
}

function formatOptionLine(option: Option, index: number): string {
  return `${index + 1}. ${option.label} — ${option.description}`
}

function parseIndex(token: string, count: number): number | null {
  const i = Number.parseInt(token, 10) - 1
  return i >= 0 && i < count ? i : null
}

function validate(params: Params): string | null {
  if (!params.questions?.length) return 'no_questions'
  if (params.questions.length > ASK_MAX_QUESTIONS) return 'too_many_questions'
  const qSeen = new Set<string>()
  for (const q of params.questions) {
    if (qSeen.has(q.question)) return 'duplicate_question'
    qSeen.add(q.question)
    if (!q.options || q.options.length < ASK_OPTIONS_MIN || q.options.length > ASK_OPTIONS_MAX) return 'empty_options'
    const labels = new Set<string>()
    for (const o of q.options) {
      if (RESERVED.has(o.label)) return 'reserved_label'
      if (labels.has(o.label)) return 'duplicate_option_label'
      labels.add(o.label)
    }
  }
  return null
}

async function runQuestionnaire(params: Params, sessionId: string): Promise<{
  answers: Answer[]
  cancelled: boolean
  error?: string
}> {
  const ui = createFatiaoExtensionUIContext(sessionId)
  const answers: Answer[] = []

  for (let qi = 0; qi < params.questions.length; qi++) {
    const q = params.questions[qi]
    const header = q.header ? `[${q.header}] ` : ''

    if (q.multiSelect) {
      const list = q.options.map(formatOptionLine).join('\n')
      const value = await ui.input(
        `${header}${q.question}\n\n${list}\n\n输入适用编号，逗号分隔（如 1,3），或直接输入自定义答案。`,
        '1,3',
      )
      if (value == null) return { answers, cancelled: true }
      const trimmed = value.trim()
      if (!trimmed) {
        answers.push({
          questionIndex: qi,
          question: q.question,
          kind: 'multi',
          answer: null,
          selected: [],
        })
        continue
      }
      const parts = trimmed.split(/[,，\s]+/).filter(Boolean)
      const idxs = parts.map((p) => parseIndex(p, q.options.length))
      if (idxs.every((i) => i != null)) {
        const selected = idxs.map((i) => q.options[i as number].label)
        answers.push({
          questionIndex: qi,
          question: q.question,
          kind: 'multi',
          answer: selected.join(', '),
          selected,
        })
      } else {
        answers.push({
          questionIndex: qi,
          question: q.question,
          kind: 'custom',
          answer: trimmed,
        })
      }
      continue
    }

    const options = q.options.map(formatOptionLine)
    const previewBlock = q.options
      .flatMap((o, i) =>
        o.preview ? [`--- ${i + 1}. ${o.label} ---\n${o.preview.slice(0, 600)}`] : [],
      )
      .join('\n\n')
    const title = `${header}${q.question}${previewBlock ? `\n\n${previewBlock}` : ''}`
    // Modal: pick option line OR type free text (Type something.)
    const chosen = await ui.select(title, options)
    if (chosen == null) return { answers, cancelled: true }

    let resolved = options.indexOf(chosen)
    if (resolved < 0) {
      const byIdx = parseIndex(chosen, q.options.length)
      if (byIdx != null) resolved = byIdx
    }

    if (resolved >= 0 && resolved < q.options.length) {
      const o = q.options[resolved]
      answers.push({
        questionIndex: qi,
        question: q.question,
        kind: 'option',
        answer: o.label,
        preview: o.preview,
      })
    } else {
      answers.push({
        questionIndex: qi,
        question: q.question,
        kind: 'custom',
        answer: chosen,
      })
    }
  }

  return { answers, cancelled: false }
}

function formatForModel(result: {
  answers: Answer[]
  cancelled: boolean
  error?: string
}): string {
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

/**
 * Execute the ask_user_question tool with an explicit sessionId.
 * Exported for host bridge (sandbox inline call path).
 */
export async function executeAskUserQuestion(
  params: unknown,
  sessionId: string,
): Promise<AskUserResult> {
  const typed = params as Params
  const err = validate(typed)
  if (err) {
    const text = `Error: invalid questionnaire (${err})`
    return {
      content: [{ type: 'text' as const, text }],
      details: { answers: [], cancelled: true, error: err },
    }
  }
  const result = await runQuestionnaire(typed, sessionId)
  const text = formatForModel(result)
  return {
    content: [{ type: 'text' as const, text }],
    details: result,
  }
}

export function registerAskUserQuestionTool(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: ASK_USER_QUESTION_TOOL_NAME,
      label: 'Ask user',
      description:
        'Ask the user 1–4 structured questions (2–4 options each) when intent is unclear (missing path/params, ambiguous goal). Prefer this over guessing. User can pick an option or type a custom answer; cancel = decline.',
      parameters: ParamsSchema,
      async execute(_toolCallId, params) {
        const sessionId = getCurrentAskUserSessionId()
        if (!sessionId) {
          const text = 'Error: ask_user_question requires an active session context. The tool cannot be used outside of an agent run.'
          return {
            content: [{ type: 'text' as const, text }],
            details: { answers: [], cancelled: true, error: 'no_session_context' },
          }
        }
        return executeAskUserQuestion(params, sessionId)
      },
    }),
  )
}

/** Extension factory for DefaultResourceLoader.extensionFactories */
export function askUserQuestionExtension(pi: ExtensionAPI): void {
  registerAskUserQuestionTool(pi)
}
