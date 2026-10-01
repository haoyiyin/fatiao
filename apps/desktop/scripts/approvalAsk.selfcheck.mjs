/**
 * approvalAsk selfcheck (M2c) — plain node (tsx), NO network, NO electron.
 *
 * Proves the Layer-2 wiring: a Layer-0 `ask` verdict now raises the ask plugin's
 * human confirmation card (what / why / impact + 批准 / 拒绝 / 这类以后别问), the
 * answer maps to a decision (+ memory), and every path fails closed. It drives the
 * REAL host path (decideToolCall → approvalAsk → askUserUi.raisePromptIntent) and
 * feeds the emitted event into the REAL card (resources/plugins/ask/ui/client.js),
 * so the button count is the shipped UI's, not a re-implementation.
 *
 *  ① switch OFF (rules unset) → no card, decision unchanged (reviewer);
 *  ② rules ON + irreversible ask → card: 3 info lines + 2 buttons; approve → allow;
 *     deny → deny; a topViolated local reason reaches the card + the audit row;
 *  ③ recoverable + in-workspace → 3 buttons; 这类以后别问 → allow + PROJECT memory,
 *     批准 → allow + SESSION memory;
 *  ④ card timeout → fail-closed denial.
 *
 * Run: node --import tsx apps/desktop/scripts/approvalAsk.selfcheck.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// diag() resolves FATIAO_DATA_ROOT lazily; the memory file is written under it.
// Keep both out of the real data root — set env BEFORE the dynamic imports.
const root = mkdtempSync(join(tmpdir(), 'fatiao-approval-ask-'))
process.env['FATIAO_DATA_ROOT'] = root
process.env['FATIAO_APPROVAL_MEMORY'] = '1'

const ta = await import('../src/main/agent/toolApproval.ts')
const ask = await import('../src/main/agent/askUserUi.ts')
const bridge = await import('../src/main/agent/approvalAsk.ts')
const mem = await import('../src/main/agent/approvalMemory.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const WS = mkdtempSync(join(tmpdir(), 'fatiao-ask-ws-'))
const SID = 's-ask'
const RUN = 'r-ask'
let events = []
const emit = (e) => events.push(e)

async function waitEvent(pred, ms = 2500) {
  const t0 = Date.now()
  for (;;) {
    const hit = events.find(pred)
    if (hit) return hit
    if (Date.now() - t0 > ms) return null
    await sleep(5)
  }
}
const approvalEvent = () => waitEvent((e) => e.kind === 'ask_user' && e.askKind === 'approval')

/** Start an auto run + ask context and hand back a helper to fetch the card event. */
function startAsk(toolName, args, runId = RUN) {
  events = []
  ta.rememberRunContext(SID, runId, { cwd: WS, approvals: 'auto', goal: 'build the project' })
  ask.beginAskUserRunContext(SID, runId, emit)
  const p = ta.decideToolCall({ sessionId: SID, runId, toolName, args })
  return p
}
function endAsk() {
  ask.endAskUserRunContext(SID)
  ta.forgetRun(RUN)
}

// ── the shipped card, mounted with stubs (mirrors ask.selfcheck.mjs) ─────────
const React = {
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
const CLIENT_SRC = readFileSync(join(HERE, '../resources/plugins/ask/ui/client.js'), 'utf8')

function newClient() {
  const logSubs = []
  const win = { api: { onAgentLog: (fn) => { logSubs.push(fn); return () => {} }, agentAnswer: () => {} } }
  const mount = new Function('React', 'antd', 'window', CLIENT_SRC)(React, antd, win)
  let card = null
  let meta = null
  mount({ slots: { register: (m, comp) => { meta = m; card = comp; return () => {} } }, t: (k) => k })
  const feed = (payload) => { for (const fn of [...logSubs]) fn(payload) }
  return { card, feed, meta }
}
const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const c of node.children || []) walk(c, out)
  return out
}
const textOf = (node) => {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join(' ')
}
const btnTexts = (node) => walk(node).filter((n) => n.type === 'button').map((n) => String(n.children.join('')))

// ═════════════════════════════════════════════════════════════════════════════
// ① switch rolled back (rules =0): no card, decision unchanged
// ═════════════════════════════════════════════════════════════════════════════
process.env['FATIAO_APPROVAL_RULES'] = '0'
ta.__resetApprovalState()
events = []
let reviewerCalls = 0
ta.setApprovalCompleter(async () => {
  reviewerCalls++
  return '{"allow":true,"reason":"reviewer"}'
})
ta.rememberRunContext(SID, 'r-off', { cwd: WS, approvals: 'auto' })
ask.beginAskUserRunContext(SID, 'r-off', emit)
const off = await ta.decideToolCall({ sessionId: SID, runId: 'r-off', toolName: 'bash', args: { command: 'rm -rf build' } })
check('rules OFF: no approval card is raised even with a live ask context',
  events.every((e) => e.kind !== 'ask_user'), JSON.stringify(events.map((e) => e.kind)))
check('rules OFF: the decision is unchanged (the reviewer decides)',
  off.source === 'model' && off.allow === true && reviewerCalls === 1, `source=${off.source}`)
ask.endAskUserRunContext(SID)
ta.forgetRun('r-off')

// ═════════════════════════════════════════════════════════════════════════════
// ② rules ON: an irreversible ask raises the card (3 info lines, 2 buttons)
// ═════════════════════════════════════════════════════════════════════════════
process.env['FATIAO_APPROVAL_RULES'] = '1'
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
reviewerCalls = 0
let p = startAsk('bash', { command: 'rm -rf build' })
const ev = await approvalEvent()
check('ask: the host raises an approval card for a Layer-0 ask', !!ev, JSON.stringify(events.map((e) => e.kind)))
check('ask: the card is not sent to the reviewer', reviewerCalls === 0 && p !== undefined)
check('ask: the memory descriptor is kept server-side (never emitted)',
  !!ev && ev.approval !== undefined && ev.memory === undefined && ev.requestId !== undefined)

const client2 = newClient()
client2.feed(ev)
const card2 = client2.card({ sessionId: SID })
check('ask: the card registers at conversation.input.dock', client2.meta?.name === 'conversation.input.dock')
check('ask: the card shows the three labelled sections (what / why / impact)',
  !!card2 &&
    textOf(card2).includes('plugin.ask.approvalWhat') &&
    textOf(card2).includes('plugin.ask.approvalWhy') &&
    textOf(card2).includes('plugin.ask.approvalImpact'))
check('ask: the "what" line carries the tool + key argument',
  !!card2 && textOf(card2).includes('bash rm -rf build'))
check('ask: the "why" line carries the matched rule label + rationale',
  !!card2 && textOf(card2).includes('destructive deletion or log truncation') && textOf(card2).includes('destroyed bytes'))
check('ask: the "impact" line carries recoverability + workspace scope',
  !!card2 && textOf(card2).includes('plugin.ask.irreversible') && textOf(card2).includes('plugin.ask.inWorkspace'))
const btns2 = card2 ? btnTexts(card2) : []
check('ask: an IRREVERSIBLE shape shows exactly 2 buttons (批准 / 拒绝)',
  btns2.length === 2 && btns2.includes('plugin.ask.approve') && btns2.includes('plugin.ask.deny') && !btns2.includes('plugin.ask.always'),
  JSON.stringify(btns2))

// approve → allow, source rules
const answered = () => ask.answerAskUser(ev.requestId, 'approve')
answered()
const approved = await p
check('ask: 批准 allows the call (source=rules)',
  approved.allow === true && approved.source === 'rules' && /approved by the user/.test(approved.reason),
  JSON.stringify(approved))
check('ask: an irreversible approval writes NO memory (rememberApproval refuses it)',
  mem.list().length === 0)
endAsk()

// deny → denial
ta.__resetApprovalState()
p = startAsk('bash', { command: 'rm -rf build' })
const evDeny = await approvalEvent()
ask.answerAskUser(evDeny.requestId, 'deny')
const denied = await p
check('ask: 拒绝 denies the call (fail-closed wording kept)',
  denied.allow === false && denied.source === 'rules' && /denied by the user/.test(denied.reason) && denied.reason.includes(ta.ANTI_CIRCUMVENTION.slice(0, 30)),
  JSON.stringify(denied))
endAsk()

// ── ②b a topViolated local reason reaches the card + the audit row ────────────
process.env['FATIAO_APPROVAL_LOCAL'] = '1'
ta.setLocalVerdictForTest(async () => ({
  band: 'escalate',
  p: 0.41,
  headSha: 'deadbeefdeadbeef',
  decision: null,
  topViolated: { id: 'no_secret_egress', p: 0.03, threshold: 0.97, named: true },
}))
ta.__resetApprovalState()
p = startAsk('bash', { command: 'rm -rf build' })
const evReason = await approvalEvent()
const clientR = newClient()
clientR.feed(evReason)
const cardR = clientR.card({ sessionId: SID })
check('ask: a named topViolated local reason is shown on the card',
  !!cardR && textOf(cardR).includes('no_secret_egress'), cardR ? textOf(cardR).slice(0, 200) : 'no card')
ask.answerAskUser(evReason.requestId, 'deny')
await p
ta.setLocalVerdictForTest(null)
delete process.env['FATIAO_APPROVAL_LOCAL']
endAsk()

// audit: the approval.ask row carries rule + recoverability + scope + topViolated
const diagFile = join(root, 'logs', 'agent-diag.jsonl')
let askLogged = false
let reasonLogged = false
for (let i = 0; i < 80 && !(askLogged && reasonLogged); i++) {
  await sleep(20)
  if (!existsSync(diagFile)) continue
  const lines = readFileSync(diagFile, 'utf8').split('\n')
  askLogged = askLogged || lines.some((l) =>
    l.includes('"phase":"approval.ask"') && l.includes('"decision":"ask"') &&
    l.includes('"rule":"destructive-delete"') && l.includes('"recoverability":"irreversible"') && l.includes('"inWorkspace":true'))
  reasonLogged = reasonLogged || lines.some((l) =>
    l.includes('"phase":"approval.ask"') && l.includes('"topViolated":"no_secret_egress"'))
}
check('audit: the escalation row carries rule + recoverability + inWorkspace', askLogged)
check('audit: topViolated is forwarded into the approval.ask row', reasonLogged)
let allowLogged = false
for (let i = 0; i < 40 && !allowLogged; i++) {
  await sleep(20)
  const lines = existsSync(diagFile) ? readFileSync(diagFile, 'utf8').split('\n') : []
  allowLogged = lines.some((l) => l.includes('"phase":"approval.ask"') && l.includes('"action":"allow"') && l.includes('"outcome":"approve"') && l.includes('"memoryTier":"none"'))
}
check('audit: the user-approval row carries the outcome + memory tier', allowLogged)

// ═════════════════════════════════════════════════════════════════════════════
// ③ recoverable + in-workspace → 3 buttons; 这类以后别问 → project memory
// ═════════════════════════════════════════════════════════════════════════════
mem.__resetApprovalMemoryForTest()
events = []
const SID_REC = 's-rec'
ask.beginAskUserRunContext(SID_REC, 'r-rec', emit)
ta.rememberRunContext(SID_REC, 'r-rec', { cwd: WS, approvals: 'auto' })
const pRec = bridge.raiseApprovalCard({
  sessionId: SID_REC,
  runId: 'r-rec',
  toolName: 'bash',
  args: { command: 'npm run build' },
  rule: { id: 'build-test-lint', label: 'build / test / lint / format command', rationale: 'routine inner loop' },
  recoverability: 'recoverable',
  inWorkspace: true,
  projectPath: WS,
})
const evRec = await approvalEvent()
const client3 = newClient()
client3.feed(evRec)
const card3 = client3.card({ sessionId: SID_REC })
const btns3 = card3 ? btnTexts(card3) : []
check('ask: a RECOVERABLE, in-workspace shape shows 3 buttons (含 这类以后别问)',
  btns3.length === 3 && btns3.includes('plugin.ask.approve') && btns3.includes('plugin.ask.deny') && btns3.includes('plugin.ask.always'),
  JSON.stringify(btns3))
ask.answerAskUser(evRec.requestId, 'always')
const recOut = await pRec
check('ask: 这类以后别问 returns choice "always"', recOut.ok === true && recOut.choice === 'always', JSON.stringify(recOut))
check('ask: 这类以后别问 persists a PROJECT-scope approval',
  mem.shouldAutoAllow({ toolName: 'bash', args: { command: 'npm run build' }, shapeId: 'build-test-lint', recoverability: 'recoverable', inWorkspace: true, projectPath: WS, sessionId: 'other-session' })?.scope === 'project')
ask.endAskUserRunContext(SID_REC)

// 批准 → SESSION memory
mem.__resetApprovalMemoryForTest()
rmSync(mem.approvalMemoryFilePath(), { force: true })
events = []
ask.beginAskUserRunContext(SID_REC, 'r-rec2', emit)
const pRec2 = bridge.raiseApprovalCard({
  sessionId: SID_REC,
  runId: 'r-rec2',
  toolName: 'bash',
  args: { command: 'npm run build' },
  rule: { id: 'build-test-lint', label: 'build / test / lint / format command' },
  recoverability: 'recoverable',
  inWorkspace: true,
  projectPath: WS,
})
const evRec2 = await approvalEvent()
ask.answerAskUser(evRec2.requestId, 'approve')
const recOut2 = await pRec2
check('ask: 批准 returns choice "approve" and writes a SESSION-scope approval',
  recOut2.ok === true && recOut2.choice === 'approve' &&
    mem.shouldAutoAllow({ toolName: 'bash', args: { command: 'npm run build' }, shapeId: 'build-test-lint', recoverability: 'recoverable', inWorkspace: true, projectPath: WS, sessionId: SID_REC })?.scope === 'session')
check('ask: a session approval is not persisted to disk', !existsSync(mem.approvalMemoryFilePath()))
ask.endAskUserRunContext(SID_REC)

// ═════════════════════════════════════════════════════════════════════════════
// ④ card timeout → fail-closed denial
// ═════════════════════════════════════════════════════════════════════════════
ta.__resetApprovalState()
bridge.setApprovalAskTimeoutForTest(40)
p = startAsk('bash', { command: 'rm -rf build' })
const evLate = await approvalEvent()
// The card deadline is the only pending timer and it is unref'd (so it never
// keeps a real process alive); hold the loop open so the 40 ms deadline fires.
const keepalive = setTimeout(() => {}, 500)
const timedOut = await p
clearTimeout(keepalive)
check('ask: a card that times out fails closed (deny, source=rules)',
  timedOut.allow === false && timedOut.source === 'rules', JSON.stringify(timedOut))
// Clear the still-pending card so nothing leaks into the next section.
if (evLate) ask.answerAskUser(evLate.requestId, null)
bridge.setApprovalAskTimeoutForTest(null)
const timeoutEnabled = bridge.approvalAskTimeoutMs()
check('ask: the timeout override is restored', timeoutEnabled === bridge.APPROVAL_ASK_TIMEOUT_MS)
endAsk()

// ═════════════════════════════════════════════════════════════════════════════
// teardown
// ═════════════════════════════════════════════════════════════════════════════
delete process.env['FATIAO_APPROVAL_RULES']
delete process.env['FATIAO_APPROVAL_MEMORY']
ta.setApprovalCompleter(null)
ta.__resetApprovalState()
mem.clear()
rmSync(WS, { recursive: true, force: true })
rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
