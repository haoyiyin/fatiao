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
  // ── M1b: the tool-approval confirmation card (what / why / impact + 3 buttons) ──
  // The spec: show 做什么 (tool + key args), 为什么问你 (matched rule label, plus
  // any local-model reason) and 影响面 (paths/domains + reversible?), then offer
  // 批准 / 拒绝 / 这类以后别问 — the third button ONLY for a recoverable,
  // in-workspace shape (an irreversible call must never be whitelisted).
  emit({
    kind: 'ask_user', requestId: 'AP1', askKind: 'approval', title: '需要批准', sessionId: 'sess-A',
    message: 'bash rm -rf build',
    approval: {
      action: 'bash rm -rf build',
      ruleId: 'destructive-delete',
      ruleLabel: 'destructive deletion or log truncation',
      rationale: 'the destroyed bytes are gone the moment the command runs',
      paths: ['build'],
      recoverability: 'irreversible',
      inWorkspace: true,
    },
  })
  const apCard = card({ sessionId: 'sess-A' })
  const apText = textOf(apCard)
  check('approval card: renders — the "what" (tool + key args)', !!apCard && apText.includes('bash rm -rf build'))
  check('approval card: renders — the "why" (matched rule label)', apText.includes('destructive deletion or log truncation'))
  check('approval card: renders — the "impact" (path + reversibility + scope)',
    apText.includes('build') && apText.includes('plugin.ask.irreversible') && apText.includes('plugin.ask.inWorkspace'))
  check('approval card: labels the three sections',
    apText.includes('plugin.ask.approvalWhat') && apText.includes('plugin.ask.approvalWhy') && apText.includes('plugin.ask.approvalImpact'))
  const apBtns = findButtons(apCard).map(btnText)
  check('approval card: renders 批准 + 拒绝', apBtns.includes('plugin.ask.approve') && apBtns.includes('plugin.ask.deny'), JSON.stringify(apBtns))
  check('approval card: an IRREVERSIBLE shape hides 这类以后别问', !apBtns.includes('plugin.ask.always'), JSON.stringify(apBtns))
  findButtons(apCard).find((n) => btnText(n) === 'plugin.ask.approve').props.onClick()
  check('approval card: 批准 answers "approve"',
    answers[answers.length - 1].requestId === 'AP1' && answers[answers.length - 1].value === 'approve')
  check('approval card: disappears once answered', card({ sessionId: 'sess-A' }) === null)

  // recoverable + in-workspace ⇒ the third button appears and answers "always".
  emit({
    kind: 'ask_user', requestId: 'AP2', askKind: 'approval', sessionId: 'sess-A', message: 'bash npm run build',
    approval: {
      action: 'bash npm run build',
      ruleId: 'build-test-lint',
      ruleLabel: 'build / test / lint / format command',
      recoverability: 'recoverable',
      inWorkspace: true,
    },
  })
  const apBtns2 = findButtons(card({ sessionId: 'sess-A' })).map(btnText)
  check('approval card: recoverable + in-workspace shows 这类以后别问',
    apBtns2.includes('plugin.ask.approve') && apBtns2.includes('plugin.ask.deny') && apBtns2.includes('plugin.ask.always'), JSON.stringify(apBtns2))
  findButtons(card({ sessionId: 'sess-A' })).find((n) => btnText(n) === 'plugin.ask.always').props.onClick()
  check('approval card: 这类以后别问 answers "always"', answers[answers.length - 1].value === 'always')

  // recoverable but OUTSIDE the workspace ⇒ the third button STILL shows. The
  // in-workspace half of the whitelist gate moved SERVER-SIDE (rememberApproval
  // refuses to persist anything that is not recoverable + in-workspace), so the
  // card no longer previews it. This used to hide the button for a benign
  // read-only call whose skill/docs path simply sits outside the session cwd.
  emit({
    kind: 'ask_user', requestId: 'AP3', askKind: 'approval', sessionId: 'sess-A', message: 'write /etc/hosts',
    approval: {
      action: 'write /etc/hosts',
      ruleId: 'system-path-write',
      ruleLabel: 'file-tool write into a system location',
      recoverability: 'recoverable',
      inWorkspace: false,
    },
  })
  const apBtns3 = findButtons(card({ sessionId: 'sess-A' })).map(btnText)
  check('approval card: a recoverable out-of-workspace shape still offers 这类以后别问',
    apBtns3.includes('plugin.ask.approve') && apBtns3.includes('plugin.ask.deny') && apBtns3.includes('plugin.ask.always'), JSON.stringify(apBtns3))
  findButtons(card({ sessionId: 'sess-A' })).find((n) => btnText(n) === 'plugin.ask.deny').props.onClick()
  check('approval card: 拒绝 answers "deny"', answers[answers.length - 1].value === 'deny')
  check('approval card: gone after deny', card({ sessionId: 'sess-A' }) === null)

  // Wave 5 修复5 — a shape-LESS `uncovered` card (server sends canRemember:false)
  // hides 这类以后别问: there is no concrete shape id, so a project-scope write
  // would be refused and the click was a silent no-op. 批准 / 拒绝 stay.
  emit({
    kind: 'ask_user', requestId: 'AP5', askKind: 'approval', sessionId: 'sess-A', message: 'bash quiet-tool --flag',
    approval: {
      action: 'bash quiet-tool --flag',
      recoverability: 'recoverable',
      inWorkspace: true,
      canRemember: false,
    },
  })
  const apBtns5 = findButtons(card({ sessionId: 'sess-A' })).map(btnText)
  check('approval card: canRemember=false hides 这类以后别问 (no silent no-op)',
    apBtns5.includes('plugin.ask.approve') && apBtns5.includes('plugin.ask.deny') && !apBtns5.includes('plugin.ask.always'), JSON.stringify(apBtns5))
  findButtons(card({ sessionId: 'sess-A' })).find((n) => btnText(n) === 'plugin.ask.deny').props.onClick()
  check('approval card: canRemember=false card still answers 拒绝', answers[answers.length - 1].requestId === 'AP5' && answers[answers.length - 1].value === 'deny')

  // ── Phase B: async AI copy upgrades an ALREADY-RAISED approval card ──
  // The card opens with the static rule view + 「正在分析…」 on the what row, then
  // a later ask_user_explain event (matched by requestId) replaces both lines with
  // the model's Chinese sentences.
  emit({
    kind: 'ask_user', requestId: 'AP4', askKind: 'approval', sessionId: 'sess-A',
    approval: {
      action: 'read /docs/SKILL.md',
      ruleId: 'read-only-tool',
      ruleLabel: 'read-only tool',
      rationale: 'Read/search/list tools only observe; they never change state.',
      recoverability: 'recoverable',
      inWorkspace: false,
    },
  })
  check('explain: the what row keeps the raw action and adds the analyzing hint until the model answers',
    (() => { const s = textOf(card({ sessionId: 'sess-A' })); return s.includes('read /docs/SKILL.md') && s.includes('plugin.ask.explaining') })())
  emit({
    kind: 'ask_user_explain', requestId: 'AP4', sessionId: 'sess-A',
    what: '读取幻灯片技能文档，以便按它的规范生成你的 PPT',
    why: '该文件在当前工作区外，读取前需要你确认',
  })
  const apAfterText = textOf(card({ sessionId: 'sess-A' }))
  check('explain: the AI "what" replaces the raw preview and drops the analyzing hint',
    (() => { const s = textOf(card({ sessionId: 'sess-A' })); return s.includes('读取幻灯片技能文档') && !s.includes('plugin.ask.explaining') && !s.includes('read /docs/SKILL.md') })())
  check('explain: the AI "why" replaces the English rule rationale',
    apAfterText.includes('该文件在当前工作区外') && !apAfterText.includes('Read/search/list tools only observe'))
  findButtons(card({ sessionId: 'sess-A' })).find((n) => btnText(n) === 'plugin.ask.deny').props.onClick()
  check('explain: the card can still be answered after the copy upgrade',
    answers[answers.length - 1].requestId === 'AP4' && answers[answers.length - 1].value === 'deny')
  check('explain: an explain event for an unknown requestId is ignored', (() => {
    emit({ kind: 'ask_user_explain', requestId: 'NOPE', sessionId: 'sess-A', what: 'x', why: 'y' })
    return card({ sessionId: 'sess-A' }) === null
  })())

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
