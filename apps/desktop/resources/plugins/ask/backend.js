// ask/backend.js — native agent-seat question tool.
// Coercion, questionnaire traversal and model formatting live in this pack;
// the host only owns the shared HITL registry behind ctx.askRaise.

const ASK_MAX_QUESTIONS = 4
const ASK_OPTIONS_MIN = 2
const ASK_OPTIONS_MAX = 4
const ASK_HEADER_MAX = 16
const RESERVED = new Set(['Other', 'Type something.', 'Next'])

export const ASK_USER_QUESTION_TOOL_NAME = 'question'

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
async function raise(ctx, payload) {
  return asText(await ctx.askRaise(payload))
}

export async function runQuestionnaire(ctx, params) {
  const answers = []
  for (let qi = 0; qi < params.questions.length; qi++) {
    const q = params.questions[qi]
    const header = q.header ? `[${q.header}] ` : ''
    if (q.multiSelect) {
      const list = q.options.map(formatOptionLine).join('\n')
      const value = await raise(ctx, {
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
    const chosen = await raise(ctx, { kind: 'select', title, options })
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

const NO_SESSION = 'Error: plugin_ask_question requires an active session context. The tool cannot be used outside of an agent run.'

/**
 * Turn a host failure into the text the model reads.
 *
 * Every refusal from the host arrives as `askRaise failed: <reason>`, and this used
 * to collapse *all* of them into NO_SESSION — so a run that was refused for a
 * completely different reason was told "the tool cannot be used outside of an agent
 * run" and the real instruction was lost (found on the real machine while verifying
 * issue #7 N4: the unattended-mode refusal arrived as NO_SESSION). Only the genuine
 * missing-context reasons map to NO_SESSION now; everything else is passed through
 * verbatim so the model sees what actually happened.
 */
export function formatAskFailure(err) {
  const raw = err instanceof Error ? err.message : String(err)
  const reason = raw.replace(/^askRaise failed:\s*/, '')
  if (/no active ask-user (session|run) context/.test(reason)) return NO_SESSION
  return `Error: ${reason}`
}

export async function executeAskUserQuestion(ctx, params) {
  const norm = normalizeAskUserParams(params)
  if (!norm.ok) return `Error: invalid questionnaire (${norm.error})`
  try {
    return formatForModel(await runQuestionnaire(ctx, norm.value))
  } catch (err) {
    return formatAskFailure(err)
  }
}

export function register(ctx) {
  ctx.registerTool('question', (args) => executeAskUserQuestion(ctx, args))
}
