#!/usr/bin/env node
/**
 * hostAskTool selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/hostAskTool.selfcheck.mjs
 *
 * Migrates the ask pack's backend assertions and adds native multi_select,
 * askOptions/allowCustom payloads, unattended refusal, and multi-session
 * isolation.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env['FATIAO_DATA_ROOT'] = mkdtempSync(join(tmpdir(), 'fatiao-hostask-'))

import {
  ASK_QUESTION_TOOL_NAME,
  ASK_QUESTION_LEGACY_NAMES,
  ASK_QUESTION_DESCRIPTION,
  ASK_QUESTION_PARAMETERS,
  normalizeAskUserParams,
  executeAskQuestion,
  formatAskFailure,
  formatForModel,
  createHostAskToolDef,
  createHostAskExtension,
} from './hostAskTool.ts'

let failures = 0
let passed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log('PASS ', name)
  } else {
    console.log('FAIL ', name)
    failures += 1
  }
}

const q = (extra = {}) => ({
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

check('canonical tool name', ASK_QUESTION_TOOL_NAME === 'ask_question')
check(
  'legacy aliases cover plugin/api/dotted forms',
  ['plugin_ask_question', 'plugin.ask.question', 'ask_user_question', 'ask.user.question'].every((n) =>
    ASK_QUESTION_LEGACY_NAMES.includes(n),
  ),
)
check('description + parameters exported', typeof ASK_QUESTION_DESCRIPTION === 'string' && ASK_QUESTION_DESCRIPTION.length > 0 && ASK_QUESTION_PARAMETERS.type === 'object')

// ── normalisation (ported) ──
check('rejects non-object', normalizeAskUserParams(null).ok === false)
check('rejects empty questions', normalizeAskUserParams({ questions: [] }).ok === false)
check('rejects >4 questions', normalizeAskUserParams({ questions: Array.from({ length: 5 }, () => q().questions[0]) }).ok === false)
check(
  'coerces description/label into question/header',
  (() => {
    const r = normalizeAskUserParams({
      questions: [
        { description: 'Why?', label: 'Hdr', options: [{ title: 'X', detail: 'd' }, { label: 'Y', description: 'd2' }] },
      ],
    })
    return r.ok && r.value.questions[0].question === 'Why?' && r.value.questions[0].header === 'Hdr'
  })(),
)
check('rejects reserved labels', normalizeAskUserParams(q({ options: [{ label: 'Other', description: 'd' }, { label: 'B', description: 'd' }] })).ok === false)
check('rejects duplicate option labels', normalizeAskUserParams(q({ options: [{ label: 'A', description: 'd' }, { label: 'A', description: 'd' }] })).ok === false)
check('rejects duplicate questions', normalizeAskUserParams({ questions: [q().questions[0], q().questions[0]] }).ok === false)
check('rejects 1-option questions', normalizeAskUserParams(q({ options: [{ label: 'A', description: 'd' }] })).ok === false)
check(
  'header truncated to 16 chars',
  (() => {
    const r = normalizeAskUserParams({
      questions: [{ question: 'Q?', header: 'a'.repeat(40), options: [{ label: 'A', description: 'd' }, { label: 'B', description: 'd' }] }],
    })
    return r.ok && r.value.questions[0].header.length === 16
  })(),
)

// ── questionnaire walk over stubbed host raise ──
const apiReturning = (values) => {
  const calls = []
  return {
    calls,
    askQuestion: async (payload) => {
      calls.push(payload)
      return values.shift()
    },
  }
}
const run = (ctx, params) => executeAskQuestion(params, { sessionId: 's', askQuestion: ctx.askQuestion })

const optionCase = apiReturning(['1. A — first'])
const r1 = await run(optionCase, q())
check('option pick resolves to its label', /Q1 \[Pick one\]: option → A/.test(r1))
check(
  'single-select payload carries askOptions + allowCustom + title/message',
  optionCase.calls[0].kind === 'select' &&
    optionCase.calls[0].title === 'Pick' &&
    optionCase.calls[0].message === 'Pick one' &&
    optionCase.calls[0].options.length === 2 &&
    optionCase.calls[0].askOptions?.[0]?.description === 'first' &&
    optionCase.calls[0].allowCustom === true,
)
check('model text lists the answer', /User answers:\nQ1 \[Pick one\]/.test(r1))

const customCase = apiReturning(['something else'])
const r2 = await run(customCase, q())
check('free text is kept as custom', /Q1 \[Pick one\]: custom → something else/.test(r2))

// Native multi-select: array answer directly (no legacy 1,3 comma input);
const multiCase = apiReturning([['A', 'B']])
const r3 = await run(multiCase, q({ multiSelect: true }))
check('multi array maps to selected labels', /Q1 \[Pick one\]: multi → A, B/.test(r3))
check(
  'multi uses native multi_select kind + askOptions',
  multiCase.calls[0].kind === 'multi_select' &&
    multiCase.calls[0].askOptions?.length === 2 &&
    multiCase.calls[0].allowCustom === true,
)
const multiCustom = apiReturning([['something else']])
const r3b = await run(multiCustom, q({ multiSelect: true }))
check('multi custom other answer preserved', /multi → something else/.test(r3b))
const multiEmpty = apiReturning([[]])
const r3c = await run(multiEmpty, q({ multiSelect: true }))
check('multi empty array cancels', /DECLINE/.test(r3c))
const multiSingle = apiReturning(['A'])
const r3d = await run(multiSingle, q({ multiSelect: true }))
check('multi single string fallback resolves', /multi → A/.test(r3d))

const cancelCase = apiReturning([undefined])
const r4 = await run(cancelCase, q())
check('cancel text tells the model not to treat it as an answer', /DECLINE/.test(r4))

const emptyInputCase = apiReturning(['   '])
const r4b = await run(emptyInputCase, q())
check('empty custom input cancels', /DECLINE/.test(r4b))

const multiQuestion = {
  questions: [
    { question: 'First?', header: 'One', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
    { question: 'Second?', header: 'Two', options: [{ label: 'C', description: 'c' }, { label: 'D', description: 'd' }], multiSelect: true },
  ],
}
const traversal = apiReturning(['A', ['C', 'D']])
const rt = await run(traversal, multiQuestion)
check('multi-question traversal answers each', /Q1 \[First\?\]: option → A/.test(rt) && /Q2 \[Second\?\]: multi → C, D/.test(rt))
check('multi-question traversal raises twice', traversal.calls.length === 2)
const midCancel = apiReturning(['A', undefined])
const rc = await run(midCancel, multiQuestion)
check('cancellation mid-questionnaire marks whole result cancelled', /DECLINE/.test(rc) && !/Q1/.test(rc))

const badCase = apiReturning([])
const r5 = await executeAskQuestion({ questions: [] }, { sessionId: 's', askQuestion: badCase.askQuestion })
check('invalid params never call the host', badCase.calls.length === 0 && /invalid questionnaire \(no_questions\)/.test(r5))

check('formatForModel reports errors', formatForModel({ answers: [], cancelled: true, error: 'x' }) === 'Error: x')
check('tool def exposes canonical metadata', (() => {
  const def = createHostAskToolDef()
  return def.name === 'ask_question' && def.description === ASK_QUESTION_DESCRIPTION && typeof def.execute === 'function'
})())
{
  const registered = []
  createHostAskExtension({ askQuestion: async () => 'A' })({ registerTool: (t) => registered.push(t) })
  check('extension registers ask_question tool', registered.length === 1 && registered[0].name === 'ask_question')
}

// ── host failure wording (ported issue #7 N4 assertions) ──
const unattendedFailure = formatAskFailure(
  new Error(
    'ask failed: unattended run (approvals=skip): no human can answer this question. ' +
      'Decide yourself, state the assumption you made, or stop and report what you need from the user.',
  ),
)
check('ask failure: unattended reason reaches the model', unattendedFailure.includes('unattended run (approvals=skip)'))
check('ask failure: unattended instruction survives', unattendedFailure.includes('Decide yourself') && unattendedFailure.includes('assumption'))
check('ask failure: unattended not mislabelled as no-session', !unattendedFailure.includes('active session context'))
check('ask failure: prefixed as Error', unattendedFailure.startsWith('Error: '))
check(
  'ask failure: missing run context reads as NO_SESSION',
  formatAskFailure(new Error('ask failed: no active ask-user run context for this session')).includes(
    'requires an active session context',
  ),
)
check(
  'ask failure: missing session context reads as NO_SESSION',
  formatAskFailure(new Error('ask failed: no active ask-user session context')).includes(
    'requires an active session context',
  ),
)
check('ask failure: unrelated error passed through', formatAskFailure(new Error('boom')).includes('boom'))
check('ask failure: non-Error throw handled', formatAskFailure('plain string').includes('plain string'))

// ── real askUserUi native multi_select + unattended + multi-session isolation ──
{
  const ask = await import('./askUserUi.ts')
  const approval = await import('./toolApproval.ts')
  const { answerAskUser, beginAskUserRunContext, endAskUserRunContext, raisePromptIntent, pendingAskCount } = ask
  const events = []

  // native multi_select event includes askOptions + allowCustom and accepts array
  approval.rememberRunContext('sess-multi', 'run-multi', { approvals: 'auto', attended: true })
  beginAskUserRunContext('sess-multi', 'run-multi', (e) => events.push(e))
  const raised = raisePromptIntent('sess-multi', {
    kind: 'multi_select',
    title: 'Pick many',
    message: 'Which?',
    options: ['A', 'B'],
    askOptions: [
      { label: 'A', description: 'a', preview: 'pa' },
      { label: 'B', description: 'b' },
    ],
    allowCustom: true,
  })
  check('native multi_select raises', raised.ok === true)
  const ev = events.find((e) => e.kind === 'ask_user' && e.requestId === raised.event?.requestId)
  check(
    'ask_user event carries multi_select + askOptions + allowCustom',
    ev && ev.askKind === 'multi_select' && ev.askOptions.length === 2 && ev.askOptions[0].preview === 'pa' && ev.allowCustom === true,
  )
  check('multi_select requires >= 2 options', raisePromptIntent('sess-multi', { kind: 'multi_select', title: 'x', options: ['A'] }).ok === false)
  const okAns = answerAskUser(raised.event.requestId, ['A', 'B'])
  check('answerAskUser accepts array', okAns.ok === true)
  check('multi_select promise resolves with array', JSON.stringify(await raised.promise) === JSON.stringify(['A', 'B']))
  const answerEvent = events.filter((e) => e.kind === 'ask_user_answered').at(-1)
  check('multi_select trace text is comma-joined, not raw object', answerEvent?.text === 'A, B')
  endAskUserRunContext('sess-multi')

  // empty array is cancelled
  approval.rememberRunContext('sess-empty', 'run-empty', { approvals: 'auto', attended: true })
  beginAskUserRunContext('sess-empty', 'run-empty', (e) => events.push(e))
  const r2 = raisePromptIntent('sess-empty', { kind: 'multi_select', title: 'x', options: ['A', 'B'] })
  answerAskUser(r2.event.requestId, [])
  check('empty array answer resolves as cancelled/undefined', (await r2.promise) === undefined)
  const cancelEvent = events.filter((e) => e.kind === 'ask_user_answered').at(-1)
  check('empty array trace marked cancelled', cancelEvent?.ok === false && cancelEvent?.text === '已取消')
  endAskUserRunContext('sess-empty')

  // options may be derived from askOptions
  approval.rememberRunContext('sess-derived', 'run-derived', { approvals: 'auto', attended: true })
  beginAskUserRunContext('sess-derived', 'run-derived', () => {})
  const derived = raisePromptIntent('sess-derived', {
    kind: 'select',
    title: 'Derived',
    askOptions: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }],
  })
  check('options derived from askOptions when options omitted', derived.ok === true && derived.event.options.length === 2)
  answerAskUser(derived.event.requestId, 'A')
  check('derived option answer resolves', (await derived.promise) === 'A')
  endAskUserRunContext('sess-derived')

  // free-text input + confirm still work
  approval.rememberRunContext('sess-text', 'run-text', { approvals: 'auto', attended: true })
  beginAskUserRunContext('sess-text', 'run-text', () => {})
  const inp = raisePromptIntent('sess-text', { kind: 'input', title: 'Name?', placeholder: 'x' })
  answerAskUser(inp.event.requestId, 'Alice')
  check('input kind resolves string answer', (await inp.promise) === 'Alice')
  const cfm = raisePromptIntent('sess-text', { kind: 'confirm', title: 'OK?', message: 'Proceed?' })
  answerAskUser(cfm.event.requestId, true)
  check('confirm kind resolves boolean answer', (await cfm.promise) === true)
  endAskUserRunContext('sess-text')

  // unattended refusal reaches executeAskQuestion as model text
  beginAskUserRunContext('sess-unattended', 'run-unattended', () => {})
  approval.rememberRunContext('sess-unattended', 'run-unattended', { approvals: 'skip' })
  const unRes = await executeAskQuestion(q(), { sessionId: 'sess-unattended' })
  check('unattended run fails closed with instruction', /unattended run/.test(unRes) && /Decide yourself/.test(unRes))
  check('unattended run leaves no pending ask', pendingAskCount() === 0)
  endAskUserRunContext('sess-unattended')

  // two sessions each get their own pending ask/answer
  approval.rememberRunContext('sess-A', 'run-A', { approvals: 'auto', attended: true })
  approval.rememberRunContext('sess-B', 'run-B', { approvals: 'auto', attended: true })
  beginAskUserRunContext('sess-A', 'run-A', (e) => events.push({ ...e, tag: 'A' }))
  beginAskUserRunContext('sess-B', 'run-B', (e) => events.push({ ...e, tag: 'B' }))
  const a = raisePromptIntent('sess-A', { kind: 'select', title: 'A', options: ['1', '2'] })
  const b = raisePromptIntent('sess-B', { kind: 'multi_select', title: 'B', options: ['x', 'y'] })
  check('two sessions can both have pending asks', pendingAskCount() === 2 && a.ok && b.ok)
  answerAskUser(a.event.requestId, '1')
  answerAskUser(b.event.requestId, ['x', 'y'])
  check('session A answer isolated', (await a.promise) === '1')
  check('session B multi answer isolated', JSON.stringify(await b.promise) === JSON.stringify(['x', 'y']))
  endAskUserRunContext('sess-A')
  endAskUserRunContext('sess-B')
}

console.log(failures === 0 ? `\nOK: ${passed} passed, 0 failure(s)` : `\nFAILED: ${failures} failure(s) (${passed} passed)`)
process.exit(failures === 0 ? 0 : 1)
