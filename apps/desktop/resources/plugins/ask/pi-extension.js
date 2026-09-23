// ask/pi-extension.js — the pack owns the native ask_user_question tool.
//
// The HITL plumbing (pending registry, renderer modal, run-context emitter) stays
// host-side by design: it is process infrastructure every ask surface shares. The
// pack owns everything above it — parameter coercion, questionnaire walk, answer
// formatting — and drives the host through api.askRaise({ kind, title, options,
// placeholder }), which resolves the user's raw answer or undefined on cancel.
//
// Runs in BOTH seats (in-process main and the sandbox worker): the api shape is
// identical there, so this file never imports host modules or node builtins.
//
// Params are a plain JSON Schema (pi only needs type/properties/required), so the
// pack stays dependency-free.

const ASK_MAX_QUESTIONS = 4
const ASK_OPTIONS_MIN = 2
const ASK_OPTIONS_MAX = 4
const ASK_HEADER_MAX = 16

const RESERVED = new Set(['Other', 'Type something.', 'Next'])

const PARAMS_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: ASK_MAX_QUESTIONS,
      items: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1 },
          header: { type: 'string', minLength: 1, maxLength: ASK_HEADER_MAX },
          options: {
            type: 'array',
            minItems: ASK_OPTIONS_MIN,
            maxItems: ASK_OPTIONS_MAX,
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

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

// ── Normalisation (ported from src/main/agent/askUserNormalize.ts) ──
// Small models routinely send description/label where question/header belongs;
// coercing here keeps a malformed call recoverable instead of failing the tool.

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

function coerceOption(raw) {
  if (!raw || typeof raw !== 'object') return null
  const label = firstNonEmpty(raw.label, raw.title, raw.text, raw.value)
  if (!label) return null
  const description = firstNonEmpty(raw.description, raw.detail, raw.desc) ?? label
  const preview = typeof raw.preview === 'string' && raw.preview.trim() ? raw.preview : undefined
  const base = { label: label.slice(0, 60), description }
  return preview ? { ...base, preview } : base
}

function coerceQuestion(raw) {
  if (!raw || typeof raw !== 'object') return null
  const question = firstNonEmpty(raw.question, raw.description, raw.prompt, raw.text)
  if (!question) return null
  const header = (firstNonEmpty(raw.header, raw.label, raw.title) ?? question).slice(0, ASK_HEADER_MAX)
  if (!Array.isArray(raw.options)) return null
  const options = []
  for (const o of raw.options) {
    const c = coerceOption(o)
    if (c) options.push(c)
  }
  if (options.length < ASK_OPTIONS_MIN || options.length > ASK_OPTIONS_MAX) return null
  return raw.multiSelect === true ? { question, header, options, multiSelect: true } : { question, header, options }
}

export function normalizeAskUserParams(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'no_questions' }
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) return { ok: false, error: 'no_questions' }
  if (raw.questions.length > ASK_MAX_QUESTIONS) return { ok: false, error: 'too_many_questions' }

  const questions = []
  const seen = new Set()
  for (const item of raw.questions) {
    const q = coerceQuestion(item)
    if (!q) return { ok: false, error: 'missing_question' }
    if (seen.has(q.question)) return { ok: false, error: 'duplicate_question' }
    seen.add(q.question)
    const labels = new Set()
    for (const o of q.options) {
      if (RESERVED.has(o.label)) return { ok: false, error: 'reserved_label' }
      if (labels.has(o.label)) return { ok: false, error: 'duplicate_option_label' }
      labels.add(o.label)
    }
    questions.push(q)
  }
  return { ok: true, value: { questions } }
}

// ── Questionnaire walk ──

function formatOptionLine(option, index) {
  return `${index + 1}. ${option.label} — ${option.description}`
}

function parseIndex(token, count) {
  const i = Number.parseInt(token, 10) - 1
  return i >= 0 && i < count ? i : null
}

function asText(v) {
  return typeof v === 'string' ? v : v == null ? undefined : String(v)
}

/** One HITL round-trip. undefined = user cancelled OR no live run context. */
async function raise(api, payload) {
  return asText(await api.askRaise(payload))
}

async function runQuestionnaire(api, params) {
  const answers = []

  for (let qi = 0; qi < params.questions.length; qi++) {
    const q = params.questions[qi]
    const header = q.header ? `[${q.header}] ` : ''

    if (q.multiSelect) {
      const list = q.options.map(formatOptionLine).join('\n')
      const value = await raise(api, {
        kind: 'input',
        title: `${header}${q.question}\n\n${list}\n\n输入适用编号，逗号分隔（如 1,3），或直接输入自定义答案。`,
        placeholder: '1,3',
      })
      if (value == null) return { answers, cancelled: true }
      const trimmed = value.trim()
      if (!trimmed) {
        answers.push({ questionIndex: qi, question: q.question, kind: 'multi', answer: null, selected: [] })
        continue
      }
      const parts = trimmed.split(/[,，\s]+/).filter(Boolean)
      const idxs = parts.map((p) => parseIndex(p, q.options.length))
      if (idxs.every((i) => i != null)) {
        const selected = idxs.map((i) => q.options[i].label)
        answers.push({ questionIndex: qi, question: q.question, kind: 'multi', answer: selected.join(', '), selected })
      } else {
        answers.push({ questionIndex: qi, question: q.question, kind: 'custom', answer: trimmed })
      }
      continue
    }

    const options = q.options.map(formatOptionLine)
    const previewBlock = q.options
      .flatMap((o, i) => (o.preview ? [`--- ${i + 1}. ${o.label} ---\n${o.preview.slice(0, 600)}`] : []))
      .join('\n\n')
    const title = `${header}${q.question}${previewBlock ? `\n\n${previewBlock}` : ''}`
    // Modal: pick an option line OR type free text (Type something.)
    const chosen = await raise(api, { kind: 'select', title, options })
    if (chosen == null) return { answers, cancelled: true }

    let resolved = options.indexOf(chosen)
    if (resolved < 0) {
      const byIdx = parseIndex(chosen, q.options.length)
      if (byIdx != null) resolved = byIdx
    }

    if (resolved >= 0 && resolved < q.options.length) {
      const o = q.options[resolved]
      answers.push({ questionIndex: qi, question: q.question, kind: 'option', answer: o.label, preview: o.preview })
    } else {
      answers.push({ questionIndex: qi, question: q.question, kind: 'custom', answer: chosen })
    }
  }

  return { answers, cancelled: false }
}

export function formatForModel(result) {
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

const NO_SESSION = 'Error: ask_user_question requires an active session context. The tool cannot be used outside of an agent run.'

/** Tool body shared by the extension factory and the selfcheck. */
export async function executeAskUserQuestion(api, params) {
  const norm = normalizeAskUserParams(params)
  if (!norm.ok) {
    const text = `Error: invalid questionnaire (${norm.error})`
    return { content: [{ type: 'text', text }], details: { answers: [], cancelled: true, error: norm.error } }
  }
  const result = await runQuestionnaire(api, norm.value)
  return { content: [{ type: 'text', text: formatForModel(result) }], details: result }
}

function askTool(api) {
  return {
    name: ASK_USER_QUESTION_TOOL_NAME,
    label: 'Ask user',
    description:
      "Ask the user 1–4 structured questions (2–4 options each) when intent is unclear (missing path/params, ambiguous goal). Prefer this over guessing. Each question: question + header (≤16 chars) + options with label+description; put the recommended option first and mark it '(Recommended)'; never invent reserved labels like 'Other'/'Type something.'; set multiSelect only when multiple answers are valid; one call may hold several questions. User can pick an option, type a custom answer, or cancel (Esc).",
    parameters: PARAMS_SCHEMA,
    async execute(_toolCallId, params) {
      try {
        return await executeAskUserQuestion(api, params)
      } catch (err) {
        // No live run context (or the run tore down mid-question): report it as a
        // tool error instead of throwing into pi's loop.
        const text = /askRaise failed/.test(String(err)) ? NO_SESSION : `Error: ${err instanceof Error ? err.message : String(err)}`
        return { content: [{ type: 'text', text }], details: { answers: [], cancelled: true, error: 'no_session_context' } }
      }
    },
  }
}

export function createPiExtensions(api) {
  return {
    askUser: [(pi) => pi.registerTool(askTool(api))],
  }
}
