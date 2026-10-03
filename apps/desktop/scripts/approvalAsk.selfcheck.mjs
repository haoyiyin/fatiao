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
 *  ① switch OFF (rules =0) → no card, the decision fails closed (no reviewer);
 *  ② rules ON + irreversible ask → card: 3 info lines + 2 buttons; approve → allow;
 *     deny → deny; a `block` call does NOT probe the local model (A.7);
 *  ③ recoverable + in-workspace → 3 buttons; 这类以后别问 → allow + PROJECT memory,
 *     批准 → allow + SESSION memory;
 *  ④ card timeout on an IRREVERSIBLE shape → fail-closed denial;
 *  ④b card NOBODY answered (timeout, cancel, or the card cannot be raised) on a
 *     RECOVERABLE, in-workspace shape → the call PROCEEDS (source=ask-unanswered,
 *     audited unanswered:true, issue #19); an out-of-workspace recoverable shape
 *     still fails closed;
 *  ⑤ with FATIAO_APPROVAL_REVIEW=0 a Layer-0 `uncovered` verdict raises the same
 *     card (the rollback terminal); with no ask context the recoverable,
 *     in-workspace verdict PROCEEDS ask-unanswered. The DEFAULT terminal is the
 *     reviewer and raises NO card (asserted at the end).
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
// Layer 1 defaults ON; roll it back so this suite never spawns the local worker
// (section ②b turns it on WITH a stubbed verdict).
process.env['FATIAO_APPROVAL_LOCAL'] = '0'
// The card is the ROLLBACK terminal now: with the reviewer ON the default path
// raises no card. This suite pins the card wiring, so roll the reviewer back.
process.env['FATIAO_APPROVAL_REVIEW'] = '0'

const ta = await import('../src/main/agent/toolApproval.ts')
const ask = await import('../src/main/agent/askUserUi.ts')
const bridge = await import('../src/main/agent/approvalAsk.ts')
const mem = await import('../src/main/agent/approvalMemory.ts')
const review = await import('../src/main/agent/approvalReview.ts')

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
// ⓪ tunables: the card default is 2 minutes and the sandbox bridge outlasts it
// ═════════════════════════════════════════════════════════════════════════════
check('tunable: the card default deadline is 2 minutes',
  bridge.APPROVAL_ASK_TIMEOUT_MS === 2 * 60 * 1000, String(bridge.APPROVAL_ASK_TIMEOUT_MS))
check('tunable: the env override still wins over the default', (() => {
  process.env['FATIAO_APPROVAL_ASK_TIMEOUT_MS'] = '1234'
  const v = bridge.approvalAskTimeoutMs()
  delete process.env['FATIAO_APPROVAL_ASK_TIMEOUT_MS']
  return v === 1234
})())
// A card raised in the sandbox seat is answered by the HOST over a bridge whose
// timeout MUST exceed the host's card deadline, or the bridge rejects the call
// before the host's Layer-2 policy (human answer / unanswered decision) can run.
// Parse the shipped constant from the worker source and assert the relation on
// the NUMBERS only (comment-independent).
{
  const workerSrc = readFileSync(join(HERE, '../src/main/agent/sandbox/agentWorker.ts'), 'utf8')
  const m = /WORKER_APPROVAL_HOST_TIMEOUT_MS\s*=\s*([0-9_]+)/.exec(workerSrc)
  const bridgeMs = m ? Number(m[1].replace(/_/g, '')) : NaN
  check('tunable: the sandbox bridge timeout constant parses', Number.isFinite(bridgeMs), m ? m[1] : 'not found')
  check('tunable: the sandbox bridge timeout EXCEEDS the card deadline',
    Number.isFinite(bridgeMs) && bridgeMs > bridge.APPROVAL_ASK_TIMEOUT_MS,
    `bridge=${bridgeMs} card=${bridge.APPROVAL_ASK_TIMEOUT_MS}`)
}

// ═════════════════════════════════════════════════════════════════════════════
// ① switch rolled back (rules =0): no card, decision unchanged
// ═════════════════════════════════════════════════════════════════════════════
process.env['FATIAO_APPROVAL_RULES'] = '0'
ta.__resetApprovalState()
events = []
ta.rememberRunContext(SID, 'r-off', { cwd: WS, approvals: 'auto' })
ask.beginAskUserRunContext(SID, 'r-off', emit)
const off = await ta.decideToolCall({ sessionId: SID, runId: 'r-off', toolName: 'bash', args: { command: 'rm -rf build' } })
check('rules OFF: no approval card is raised even with a live ask context',
  events.every((e) => e.kind !== 'ask_user'), JSON.stringify(events.map((e) => e.kind)))
check('rules OFF: the decision fails closed (there is no reviewer to hand it to)',
  off.allow === false && off.source === 'rules', `source=${off.source}`)
ask.endAskUserRunContext(SID)
ta.forgetRun('r-off')

// ═════════════════════════════════════════════════════════════════════════════
// ② rules ON: an irreversible ask raises the card (3 info lines, 2 buttons)
// ═════════════════════════════════════════════════════════════════════════════
process.env['FATIAO_APPROVAL_RULES'] = '1'
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
// `npm publish` (publish-release) is an irreversible block rule NOT on the
// DANGER_DENY_IDS list, so it still reaches the card (a deny-listed `rm -rf` is
// refused by code before any card/reviewer).
let p = startAsk('bash', { command: 'npm publish' })
const ev = await approvalEvent()
check('ask: the host raises an approval card for a Layer-0 ask', !!ev, JSON.stringify(events.map((e) => e.kind)))
check('ask: a card is raised (no reviewer, no local worker)', p !== undefined)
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
check('ask: the "what" line carries the action verb + the command',
  !!card2 && textOf(card2).includes('执行命令 npm publish'))
check('ask: the "why" line carries the Chinese RISK, not the English rule label/rationale',
  !!card2 && textOf(card2).includes('会发布或推送内容到公开位置') && !textOf(card2).includes('Force-pushing'))
check('ask: the "impact" line carries recoverability + workspace scope',
  !!card2 && textOf(card2).includes('plugin.ask.irreversible') && textOf(card2).includes('plugin.ask.inWorkspace'))
const btns2 = card2 ? btnTexts(card2) : []
check('ask: an IRREVERSIBLE shape shows exactly 2 buttons (批准 / 拒绝)',
  btns2.length === 2 && btns2.includes('plugin.ask.approve') && btns2.includes('plugin.ask.deny') && !btns2.includes('plugin.ask.always'),
  JSON.stringify(btns2))

// approve → allow, source ask-allow (#39-A: a human answer is its own source)
const answered = () => ask.answerAskUser(ev.requestId, 'approve')
answered()
const approved = await p
check('ask: 批准 allows the call (source=ask-allow, NOT rules)',
  approved.allow === true && approved.source === 'ask-allow' && /approved by the user/.test(approved.reason),
  JSON.stringify(approved))
check('ask: a human allow is distinguishable from a code allow',
  approved.source !== 'rules' && approved.source !== 'safe')
check('ask: an irreversible approval writes NO memory (rememberApproval refuses it)',
  mem.list().length === 0)
endAsk()

// deny → denial
ta.__resetApprovalState()
p = startAsk('bash', { command: 'npm publish' })
const evDeny = await approvalEvent()
ask.answerAskUser(evDeny.requestId, 'deny')
const denied = await p
check('ask: 拒绝 denies the call (source=ask-deny, fail-closed wording kept)',
  denied.allow === false && denied.source === 'ask-deny' && /denied by the user/.test(denied.reason) && denied.reason.includes(ta.ANTI_CIRCUMVENTION.slice(0, 30)),
  JSON.stringify(denied))
check('ask: a human denial is NOT audited as a Layer-0 rule denial',
  denied.source !== 'rules')
endAsk()

// ── ②b A.7 — a DANGER_DENY call is an EXPLICIT danger verdict: the gate does NOT
//    run the local model on it, raises no card, and denies by code. A `block`
//    rule that is NOT on the deny list is `uncovered` now, so it DOES reach
//    Layer 1 — its card why is still the matched rule alone and the local reason
//    stays out of the view (checked right below). ──────────────────────────────────
process.env['FATIAO_APPROVAL_LOCAL'] = '1'
let probeCalls = 0
ta.setLocalVerdictForTest(async () => {
  probeCalls++
  return {
    band: 'escalate',
    p: 0.41,
    headSha: 'deadbeefdeadbeef',
    decision: null,
    topViolated: { id: 'no_secret_egress', p: 0.03, threshold: 0.97, named: true },
  }
})
ta.__resetApprovalState()
events = []
ta.rememberRunContext(SID, 'r-denyprobe', { cwd: WS, approvals: 'auto', goal: 'build the project' })
ask.beginAskUserRunContext(SID, 'r-denyprobe', emit)
// 2026-10-03 — an in-workspace `rm -rf build` is now allowed by the rules carve-out,
// so the A.7 deny representative is an OUT-of-workspace delete (`rm -rf /`): still
// a DANGER_DENY id, still decided by code with no probe and no card.
const denyProbe = await ta.decideToolCall({ sessionId: SID, runId: 'r-denyprobe', toolName: 'bash', args: { command: 'rm -rf /' } })
check('ask(A.7): a DANGER_DENY call does NOT run the local model (no probe)',
  probeCalls === 0, `probeCalls=${probeCalls}`)
check('ask(A.7): a DANGER_DENY call raises NO card and denies by code',
  denyProbe.allow === false && denyProbe.source === 'rules' && events.every((e) => e.kind !== 'ask_user'),
  JSON.stringify({ denyProbe, events: events.map((e) => e.kind) }))
ask.endAskUserRunContext(SID)
ta.forgetRun('r-denyprobe')

// the `uncovered` (block-but-not-deny) card still hides the local condition.
probeCalls = 0
ta.__resetApprovalState()
p = startAsk('bash', { command: 'npm publish' })
const evReason = await approvalEvent()
const clientR = newClient()
clientR.feed(evReason)
const cardR = clientR.card({ sessionId: SID })
check('ask(A.7): the uncovered card carries no local topViolated reason',
  !!evReason && evReason.approval?.modelReason === undefined &&
  !!cardR && !textOf(cardR).includes('no_secret_egress'),
  cardR ? textOf(cardR).slice(0, 200) : 'no card')
check('ask(A.7): the uncovered card why is the risk sentence (Chinese, no rule label)',
  !!cardR && textOf(cardR).includes('会发布或推送内容到公开位置') && !textOf(cardR).includes('Force-pushing'))
ask.answerAskUser(evReason.requestId, 'deny')
await p
ta.setLocalVerdictForTest(null)
process.env['FATIAO_APPROVAL_LOCAL'] = '0'
endAsk()

// ── ②c #39-C: the `uncovered` branch always renders a why line ────────────────
// A clean machine (empty memory) escalates an UNCOVERED call (a `block` call no
// The card copy is DETERMINISTIC now (approvalCopy.ts) — the local model's reason is
// audit-only and never reaches the view. What this case still proves: the card shows
// a non-empty 为什么问你 even when the local head named no condition.
{
  process.env['FATIAO_APPROVAL_LOCAL'] = '1'
  ta.setLocalVerdictForTest(async () => ({
    band: 'escalate', p: 0.41, headSha: 'deadbeefdeadbeef', decision: null,
    topViolated: { id: 'no_secret_egress', p: 0.9, threshold: 0.1, named: false },
  }))
  ta.__resetApprovalState()
  const pUnnamed = startAsk('bash', { command: 'quiet-tool --flag' })
  const evUnnamed = await approvalEvent()
  check('why(c): the model card is raised even with no NAMED condition', !!evUnnamed)
  check('why(c): the view stays deterministic — no modelReason, rationale always set',
    !!evUnnamed && evUnnamed.approval?.modelReason === undefined &&
    typeof evUnnamed.approval?.rationale === 'string' && evUnnamed.approval.rationale.length > 0,
    JSON.stringify(evUnnamed?.approval ?? null))
  const clientC = newClient()
  if (evUnnamed) clientC.feed(evUnnamed)
  const cardC = evUnnamed ? clientC.card({ sessionId: SID }) : null
  const textC = cardC ? textOf(cardC) : ''
  check('why(c): the card renders the 为什么问你 (why) label',
    textC.includes('plugin.ask.approvalWhy'), textC.slice(0, 200))
  check('why(c): the why line shows the host-supplied risk sentence',
    textC.includes('不在已知的安全范围'), textC.slice(0, 300))
  check('why(c): the card keeps all three lines (what / why / impact)',
    textC.includes('plugin.ask.approvalWhat') && textC.includes('plugin.ask.approvalWhy') &&
    textC.includes('plugin.ask.approvalImpact'))
  if (evUnnamed) ask.answerAskUser(evUnnamed.requestId, 'deny')
  await pUnnamed
  ta.setLocalVerdictForTest(null)
  process.env['FATIAO_APPROVAL_LOCAL'] = '0'
  endAsk()
}

// audit: the `block` escalation row carries rule + recoverability + scope; the
// `uncovered` escalation row carries the Layer-1 telemetry. A.7: a `block` call no
// longer probes the local model, so its row has no topViolated — that now comes
// only from the `uncovered` path (see section ⑤).
const diagFile = join(root, 'logs', 'agent-diag.jsonl')
let askLogged = false
for (let i = 0; i < 80 && !askLogged; i++) {
  await sleep(20)
  if (!existsSync(diagFile)) continue
  const lines = readFileSync(diagFile, 'utf8').split('\n')
  askLogged = lines.some((l) =>
    l.includes('"phase":"approval.ask"') && l.includes('"decision":"ask"') &&
    l.includes('"rule":"publish-release"') && l.includes('"recoverability":"irreversible"') && l.includes('"inWorkspace":true'))
}
check('audit: the escalation row carries rule + recoverability + inWorkspace', askLogged)

// A fresh `uncovered` escalation with layer 1 stubbed at escalate is the row that
// carries the topViolated telemetry.
process.env['FATIAO_APPROVAL_LOCAL'] = '1'
ta.setLocalVerdictForTest(async () => ({
  band: 'escalate', p: 0.41, headSha: 'deadbeefdeadbeef', decision: null,
  topViolated: { id: 'no_secret_egress', p: 0.03, threshold: 0.97, named: true },
}))
ta.__resetApprovalState()
p = startAsk('bash', { command: 'quiet-tool --flag' })
const evTele = await approvalEvent()
if (evTele) ask.answerAskUser(evTele.requestId, 'deny')
await p
ta.setLocalVerdictForTest(null)
process.env['FATIAO_APPROVAL_LOCAL'] = '0'
endAsk()
let reasonLogged = false
for (let i = 0; i < 80 && !reasonLogged; i++) {
  await sleep(20)
  if (!existsSync(diagFile)) continue
  reasonLogged = readFileSync(diagFile, 'utf8').split('\n').some((l) =>
    l.includes('"phase":"approval.ask"') && l.includes('"topViolated":"no_secret_egress"'))
}
check('audit: topViolated is forwarded into the approval.ask row (uncovered path)', reasonLogged)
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
// ④ card timeout on an IRREVERSIBLE shape → fail-closed denial (unchanged)
// ═════════════════════════════════════════════════════════════════════════════
ta.__resetApprovalState()
bridge.setApprovalAskTimeoutForTest(40)
p = startAsk('bash', { command: 'npm publish' })
const evLate = await approvalEvent()
// The card deadline is the only pending timer and it is unref'd (so it never
// keeps a real process alive); hold the loop open so the 40 ms deadline fires.
const keepalive = setTimeout(() => {}, 500)
const timedOut = await p
clearTimeout(keepalive)
check('ask: an IRREVERSIBLE card that times out still fails closed (deny, source=rules)',
  timedOut.allow === false && timedOut.source === 'rules', JSON.stringify(timedOut))
// Clear the still-pending card so nothing leaks into the next section.
if (evLate) ask.answerAskUser(evLate.requestId, null)
endAsk()

// ═════════════════════════════════════════════════════════════════════════════
// ④b card NOBODY answered on a RECOVERABLE, in-workspace shape → PROCEED (#19)
// ═════════════════════════════════════════════════════════════════════════════
// (i) the card IS raised and TIMES OUT: nobody answered → proceed + audit.
ta.__resetApprovalState()
p = startAsk('bash', { command: 'quiet-tool --flag' })
const evRecTimeout = await approvalEvent()
const keepalive2 = setTimeout(() => {}, 500)
const recTimedOut = await p
clearTimeout(keepalive2)
check('ask: a RECOVERABLE in-workspace card that times out PROCEEDS (ask-unanswered)',
  recTimedOut.allow === true && recTimedOut.source === 'ask-unanswered' &&
  /had no human answer \(timeout\)/.test(recTimedOut.reason),
  JSON.stringify(recTimedOut))
if (evRecTimeout) ask.answerAskUser(evRecTimeout.requestId, null)
bridge.setApprovalAskTimeoutForTest(null)
const timeoutEnabled = bridge.approvalAskTimeoutMs()
check('ask: the timeout override is restored', timeoutEnabled === bridge.APPROVAL_ASK_TIMEOUT_MS)
endAsk()

// (ii) NO ask context at all (the card cannot be raised): same shape proceeds.
ta.__resetApprovalState()
ta.rememberRunContext(SID, 'r-model-unavailable', { cwd: WS, approvals: 'auto' })
const recNoCard = await ta.decideToolCall({ sessionId: SID, runId: 'r-model-unavailable', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('ask: a RECOVERABLE in-workspace call whose card cannot be raised PROCEEDS (ask-unanswered)',
  recNoCard.allow === true && recNoCard.source === 'ask-unanswered',
  JSON.stringify(recNoCard))
ta.forgetRun('r-model-unavailable')

// (iii) BOUNDARY — recoverable but OUTSIDE the workspace, no card: still fail closed.
ta.rememberRunContext(SID, 'r-model-outside', { cwd: WS, approvals: 'auto' })
const outsideNoCard = await ta.decideToolCall({ sessionId: SID, runId: 'r-model-outside', toolName: 'bash', args: { command: 'quiet-tool ../outside' } })
check('ask: an OUT-OF-WORKSPACE call whose card cannot be raised still fails closed (boundary)',
  outsideNoCard.allow === false && outsideNoCard.source === 'rules',
  JSON.stringify(outsideNoCard))
ta.forgetRun('r-model-outside')

// audit: the unanswered-card allow is identifiable (source + unanswered:true).
{
  let unansweredAllow = false
  for (let i = 0; i < 80 && !unansweredAllow; i++) {
    await sleep(20)
    if (!existsSync(diagFile)) continue
    unansweredAllow = readFileSync(diagFile, 'utf8').split('\n').some((l) =>
      l.includes('"source":"ask-unanswered"') && l.includes('"unanswered":true') && l.includes('"allow":true'))
  }
  check('audit: the ask-unanswered allow carries source + unanswered:true', unansweredAllow)
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑤ a Layer-0 `uncovered` verdict is the human card's job when the reviewer is
//    rolled back (FATIAO_APPROVAL_REVIEW=0)
// ═════════════════════════════════════════════════════════════════════════════
process.env['FATIAO_APPROVAL_RULES'] = '1'
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
events = []
ta.rememberRunContext(SID, 'r-model', { cwd: WS, approvals: 'auto', goal: 'build the project' })
ask.beginAskUserRunContext(SID, 'r-model', emit)
const pModel = ta.decideToolCall({ sessionId: SID, runId: 'r-model', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
const evModel = await waitEvent((e) => e.kind === 'ask_user' && e.askKind === 'approval')
check('model: a Layer-0 model verdict raises the human card',
  !!evModel, JSON.stringify(events.map((e) => e.kind)))
check('model: the card is recoverable + in-workspace (3 buttons available)',
  !!evModel && evModel.approval?.recoverability === 'recoverable' && evModel.approval?.inWorkspace === true)
if (evModel) ask.answerAskUser(evModel.requestId, 'deny')
const modelDenied = await pModel
check('model: 拒绝 denies it (source=ask-deny, never source=model)',
  modelDenied.allow === false && modelDenied.source === 'ask-deny' && /denied by the user/.test(modelDenied.reason),
  JSON.stringify(modelDenied))
ask.endAskUserRunContext(SID)
ta.forgetRun('r-model')

// no ask context → nobody can answer the card. The verdict is recoverable +
// in-workspace, so the Layer-2 policy PROCEEDS (ask-unanswered) — never a reviewer.
ta.__resetApprovalState()
ta.rememberRunContext(SID, 'r-model-nocontext', { cwd: WS, approvals: 'auto' })
const modelNoCtx = await ta.decideToolCall({ sessionId: SID, runId: 'r-model-nocontext', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('model: with no ask context the recoverable in-workspace verdict PROCEEDS as ask-unanswered',
  modelNoCtx.allow === true && modelNoCtx.source === 'ask-unanswered',
  JSON.stringify(modelNoCtx))
ta.forgetRun('r-model-nocontext')

// the reviewer is back (approvalReview.ts); the per-run budget stays gone. The
// old reverse guard is kept INVERTED, not deleted.
check('reviewer restored: completer / prompt / parse seams on approvalReview (no per-run budget)',
  review.setReviewCompleterForTest !== undefined && review.buildReviewPrompt !== undefined &&
  review.parseReviewAnswer !== undefined && ta.setApprovalCompleter === undefined &&
  ta.buildApprovalPrompt === undefined && ta.parseApprovalAnswer === undefined &&
  ta.MAX_MODEL_APPROVALS_PER_RUN === undefined)

// ═════════════════════════════════════════════════════════════════════════════
// ⑥ the DEFAULT path (reviewer ON) is card-free: allow → source=model, deny →
//    fail closed source=model, and NO ask_user event either way.
// ═════════════════════════════════════════════════════════════════════════════
{
  delete process.env['FATIAO_APPROVAL_REVIEW']
  mem.__resetApprovalMemoryForTest()
  ta.setReviewCompleterForTest(async () => '{"allow": true, "reason": "benign local read"}')
  ta.__resetApprovalState()
  events = []
  ta.rememberRunContext(SID, 'r-review-allow', { cwd: WS, approvals: 'auto', goal: 'x' })
  ask.beginAskUserRunContext(SID, 'r-review-allow', emit)
  const revAllowed = await ta.decideToolCall({ sessionId: SID, runId: 'r-review-allow', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('reviewer default path: an allow decides with source=model and raises NO card',
    revAllowed.allow === true && revAllowed.source === 'model' && events.every((e) => e.kind !== 'ask_user'),
    JSON.stringify({ src: revAllowed.source, events: events.map((e) => e.kind) }))
  ta.setReviewCompleterForTest(async () => '{"allow": false, "reason": "irreversible"}')
  ta.__resetApprovalState()
  events = []
  ta.rememberRunContext(SID, 'r-review-deny', { cwd: WS, approvals: 'auto', goal: 'x' })
  const revDenied = await ta.decideToolCall({ sessionId: SID, runId: 'r-review-deny', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('reviewer default path: a deny fails closed with source=model and raises NO card',
    revDenied.allow === false && revDenied.source === 'model' && events.every((e) => e.kind !== 'ask_user'),
    JSON.stringify(revDenied))
  ta.setReviewCompleterForTest(null)
  ask.endAskUserRunContext(SID)
  ta.forgetRun('r-review-allow')
  ta.forgetRun('r-review-deny')
  process.env['FATIAO_APPROVAL_REVIEW'] = '0'
}

// ═════════════════════════════════════════════════════════════════════════════
// teardown
// ═════════════════════════════════════════════════════════════════════════════
delete process.env['FATIAO_APPROVAL_RULES']
delete process.env['FATIAO_APPROVAL_MEMORY']
delete process.env['FATIAO_APPROVAL_LOCAL']
delete process.env['FATIAO_APPROVAL_REVIEW']
ta.__resetApprovalState()
mem.clear()
rmSync(WS, { recursive: true, force: true })
rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
