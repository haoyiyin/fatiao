// ask pack selfcheck — normalisation + questionnaire walk over the host api,
// plus the dock card's per-session FIFO semantics (ui/client.js).
//
// The host api is stubbed: this exercises exactly the pack-owned surface (coercion,
// limits, reserved labels, option/custom/multi answers, cancel) without Electron.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  normalizeAskUserParams,
  executeAskUserQuestion,
  formatAskFailure,
  formatForModel,
  ASK_USER_QUESTION_TOOL_NAME,
  register,
} from './backend.js'

const HERE = dirname(fileURLToPath(import.meta.url))

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else { console.log('FAIL ', name); failures += 1 }
}

const text = (res) => res
const q = (extra) => ({
  questions: [
    {
      question: 'Pick one',
      header: 'Pick',
      options: [
        { label: 'A', description: 'first' },
        { label: 'B', description: 'second' },
      ],
      ...extra,
    },
  ],
})

// ── normalisation ──
check('rejects non-object', normalizeAskUserParams(null).ok === false)
check('rejects empty questions', normalizeAskUserParams({ questions: [] }).ok === false)
check('rejects >4 questions', normalizeAskUserParams({ questions: Array.from({ length: 5 }, () => q().questions[0]) }).ok === false)
check('coerces description/label into question/header', (() => {
  const r = normalizeAskUserParams({ questions: [{ description: 'Why?', label: 'Hdr', options: [{ title: 'X', detail: 'd' }, { label: 'Y', description: 'd2' }] }] })
  return r.ok && r.value.questions[0].question === 'Why?' && r.value.questions[0].header === 'Hdr'
})())
check('rejects reserved labels', normalizeAskUserParams(q({ options: [{ label: 'Other', description: 'd' }, { label: 'B', description: 'd' }] })).ok === false)
check('rejects duplicate option labels', normalizeAskUserParams(q({ options: [{ label: 'A', description: 'd' }, { label: 'A', description: 'd' }] })).ok === false)
check('rejects duplicate questions', normalizeAskUserParams({ questions: [q().questions[0], q().questions[0]] }).ok === false)
check('rejects 1-option questions', normalizeAskUserParams(q({ options: [{ label: 'A', description: 'd' }] })).ok === false)
check('header truncated to 16 chars', (() => {
  const r = normalizeAskUserParams({ questions: [{ question: 'Q?', header: 'a'.repeat(40), options: [{ label: 'A', description: 'd' }, { label: 'B', description: 'd' }] }] })
  return r.ok && r.value.questions[0].header.length === 16
})())

// ── questionnaire walk ──
const apiReturning = (values) => {
  const calls = []
  return {
    calls,
    askRaise: async (payload) => { calls.push(payload); return values.shift() },
  }
}

const optionCase = apiReturning(['1. A — first'])
const r1 = await executeAskUserQuestion(optionCase, q())
check('option pick resolves to its label', /Q1 \[Pick one\]: option → A/.test(r1))
check('select payload carries the options', optionCase.calls[0].kind === 'select' && optionCase.calls[0].options.length === 2)
check('model text lists the answer', /User answers:\nQ1 \[Pick One\]/.test(text(r1).replace('Pick one', 'Pick One')))

const customCase = apiReturning(['something else'])
const r2 = await executeAskUserQuestion(customCase, q())
check('free text is kept as custom', /Q1 \[Pick one\]: custom → something else/.test(r2))

const multiCase = apiReturning(['1,2'])
const r3 = await executeAskUserQuestion(multiCase, q({ multiSelect: true }))
check('multi input maps to labels', /Q1 \[Pick one\]: multi → A, B/.test(r3))
check('multi uses the input prompt kind', multiCase.calls[0].kind === 'input')

const cancelCase = apiReturning([undefined])
const r4 = await executeAskUserQuestion(cancelCase, q())
check('cancel text tells the model not to treat it as an answer', /DECLINE/.test(text(r4)))

const badCase = apiReturning([])
const r5 = await executeAskUserQuestion(badCase, { questions: [] })
check('invalid params never call the host', badCase.calls.length === 0 && /invalid questionnaire \(no_questions\)/.test(r5))

check('formatForModel reports errors', formatForModel({ answers: [], cancelled: true, error: 'x' }) === 'Error: x')
check('tool name is stable', ASK_USER_QUESTION_TOOL_NAME === 'question')

const registered = new Map()
register({
  askRaise: async () => '1. A — first',
  registerTool: (name, fn) => registered.set(name, fn),
})
check('backend registers question handler', registered.has('question'))
check('registered handler executes questionnaire', /option → A/.test(await registered.get('question')(q())))

// ── dock card: ONE global FIFO, but each session renders its OWN first ask ──
//
// The reported bug: session B never saw its question while session A had one
// pending, because the card rendered only the global head. The old contract
// ("only the global head renders") is replaced by "the first pending ask whose
// sessionId matches this card renders" — the queue itself stays one FIFO.
{
  const React = {
    // Resolve the passthrough stub's __tag so the tree is walkable by tag name.
    createElement: (type, props, ...children) => ({ type: type && type.__tag ? type.__tag : type, props: props || {}, children: children.flat(Infinity) }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    Fragment: 'fragment',
  }
  const passthrough = (tag) => {
    const comp = (props) => ({ type: tag, props: props || {}, children: [].concat(props?.children || []) })
    comp.__tag = tag
    return comp
  }
  const antd = { Button: passthrough('button'), Input: Object.assign(passthrough('input'), { TextArea: passthrough('textarea') }) }
  const logSubs = []
  const answers = []
  const win = {
    api: {
      onAgentLog: (fn) => { logSubs.push(fn); return () => {} },
      agentAnswer: (a) => { answers.push(a) },
    },
  }
  const source = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')
  const mount = new Function('React', 'antd', 'window', source)(React, antd, win)
  check('ask ui: client.js evaluates to a mount function', typeof mount === 'function')

  let card = null
  let meta = null
  const dispose = mount({
    slots: { register: (m, comp) => { meta = m; card = comp; return () => {} } },
    t: (k) => k,
  })
  check('ask ui: registers the conversation.input.dock occupant', meta && meta.name === 'conversation.input.dock')

  const emit = (payload) => { for (const fn of [...logSubs]) fn(payload) }
  const walk = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    out.push(node)
    for (const child of node.children || []) walk(child, out)
    return out
  }
  const textOf = (node) => {
    if (node == null) return ''
    if (typeof node === 'string') return node
    if (typeof node !== 'object') return ''
    return (node.children || []).map(textOf).join(' ')
  }
  const findButtons = (node) => walk(node).filter((n) => n.type === 'button')

  emit({ kind: 'ask_user', requestId: 'A1', askKind: 'select', title: 'TitleA', message: 'Question A?', options: ['x', 'y'], sessionId: 'sess-A' })
  emit({ kind: 'ask_user', requestId: 'B1', askKind: 'confirm', title: 'TitleB', message: 'Question B?', sessionId: 'sess-B' })

  check('ask ui: unknown/absent sessionId renders nothing', card({}) === null && card({ sessionId: null }) === null)
  const a = card({ sessionId: 'sess-A' })
  const b = card({ sessionId: 'sess-B' })
  check('ask ui: session A sees its own first ask', !!a && textOf(a).includes('Question A?'))
  check('ask ui: session B sees its own ask while A is still pending (not head-of-line blocked)', !!b && textOf(b).includes('Question B?'))
  check('ask ui: session C (no pending ask) renders nothing', card({ sessionId: 'sess-C' }) === null)

  // A answers through its own card (select → option button); B stays interactive.
  const aOpt = findButtons(a).find((n) => String(n.children.join('')) === 'x')
  aOpt.props.onClick()
  check('ask ui: answering A calls agentAnswer with A requestId + option value', answers.length === 1 && answers[0].requestId === 'A1' && answers[0].value === 'x')
  const bAfter = card({ sessionId: 'sess-B' })
  check('ask ui: A card disappears after answer, B still renders', card({ sessionId: 'sess-A' }) === null && !!bAfter && textOf(bAfter).includes('Question B?'))

  // The qB confirm card's "yes" answers B1.
  const bYes = findButtons(bAfter).find((n) => String(n.children.join('')) === 'plugin.ask.btnYes')
  bYes.props.onClick()
  check('ask ui: answering B uses B requestId with a boolean value', answers.length === 2 && answers[1].requestId === 'B1' && answers[1].value === true)
  check('ask ui: both cards gone once both are answered', card({ sessionId: 'sess-A' }) === null && card({ sessionId: 'sess-B' }) === null)

  // Free-text drafts are per-request: text typed into one session's card must
  // never be submitted as another session's answer.
  emit({ kind: 'ask_user', requestId: 'AI', askKind: 'input', message: 'Input A?', sessionId: 'sess-A' })
  emit({ kind: 'ask_user', requestId: 'BI', askKind: 'input', message: 'Input B?', sessionId: 'sess-B' })
  const textareaOf = (n) => walk(n).find((x) => x.type === 'textarea')
  const btnText = (n) => String(n.children.join(''))
  const aIn = card({ sessionId: 'sess-A' })
  check('ask ui: free-text asks render a textarea', !!textareaOf(aIn))
  textareaOf(aIn).props.onChange({ target: { value: 'A-secret' } })
  check('ask ui: typing in session A does not leak into session B', textareaOf(card({ sessionId: 'sess-B' })).props.value === '')
  const bOk = findButtons(card({ sessionId: 'sess-B' })).find((n) => btnText(n) === 'plugin.ask.btnOk')
  bOk.props.onClick()
  check('ask ui: OK on B submits null, never the other session draft', answers[answers.length - 1].requestId === 'BI' && answers[answers.length - 1].value === null)
  const aIn2 = card({ sessionId: 'sess-A' })
  check('ask ui: A draft survives a re-render of its own card', textareaOf(aIn2).props.value === 'A-secret')
  findButtons(aIn2).find((n) => btnText(n) === 'plugin.ask.btnOk').props.onClick()
  check('ask ui: A submits its own typed draft', answers[answers.length - 1].requestId === 'AI' && answers[answers.length - 1].value === 'A-secret')
  check('ask ui: free-text cards disappear with their ask', card({ sessionId: 'sess-A' }) === null && card({ sessionId: 'sess-B' }) === null)

  // Answered-elsewhere drop must target the matching requestId only.
  emit({ kind: 'ask_user', requestId: 'A2', askKind: 'confirm', message: 'A2?', sessionId: 'sess-A' })
  emit({ kind: 'ask_user', requestId: 'B2', askKind: 'confirm', message: 'B2?', sessionId: 'sess-B' })
  emit({ kind: 'ask_user_answered', requestId: 'A2' })
  check('ask ui: ask_user_answered drops only the matching ask', card({ sessionId: 'sess-A' }) === null && !!card({ sessionId: 'sess-B' }))
  emit({ kind: 'ask_user_answered', requestId: 'B2' })
  check('ask ui: other session survives its own drop', card({ sessionId: 'sess-B' }) === null)
  check('ask ui: ask_user without requestId is ignored', (() => { emit({ kind: 'ask_user', sessionId: 'sess-A' }); return card({ sessionId: 'sess-A' }) === null })())
  check('ask ui: disposer is a function', typeof dispose === 'function')
}

// ── host failure → model-facing text (issue #7 N4) ───────────────────────────
// The host prefixes every refusal with 'askRaise failed: ', and this used to collapse
// all of them into NO_SESSION. On the real machine that hid the unattended-mode refusal
// (the run was in 跳过 mode; the model was told "cannot be used outside of an agent run"
// and the instruction it carried was lost).
const unattendedFailure = formatAskFailure(
  new Error(
    'askRaise failed: unattended run (approvals=skip): no human can answer this question. ' +
      'Decide yourself, state the assumption you made, or stop and report what you need from the user.',
  ),
)
check('ask failure: the unattended reason reaches the model', unattendedFailure.includes('unattended run (approvals=skip)'))
check('ask failure: the unattended instruction survives',
  unattendedFailure.includes('Decide yourself') && unattendedFailure.includes('assumption'))
check('ask failure: the unattended reason is not mislabelled as no-session',
  !unattendedFailure.includes('active session context'))
check('ask failure: the reason is still prefixed as an Error for the model', unattendedFailure.startsWith('Error: '))
check('ask failure: a missing run context still reads as NO_SESSION',
  formatAskFailure(new Error('askRaise failed: no active ask-user run context for this session'))
    .includes('requires an active session context'))
check('ask failure: a missing session context still reads as NO_SESSION',
  formatAskFailure(new Error('askRaise failed: no active ask-user session context'))
    .includes('requires an active session context'))
check('ask failure: unrelated errors are passed through', formatAskFailure(new Error('boom')).includes('boom'))
check('ask failure: a non-Error throw is handled', formatAskFailure('plain string').includes('plain string'))

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
