#!/usr/bin/env node
/**
 * approvalSmartGate selfcheck — plain node (tsx), no Electron runtime.
 *
 * Pins the 3-Layer Smart Gate in toolApproval.ts:
 *   skip bypass → abort → hardline/user-denylist floors → external MCP branch →
 *   Layer-0 deterministic rules → user permanent allowlist → memory/routine →
 *   Layer-1 Guardian auxiliary LLM → Layer-2 blocking approval card / fail closed.
 *
 * Every section has a positive path and a negative control so a regression in
 * one floor (hardline, denylist, allowlist operator guard, Guardian skip,
 * one-shot enforcement, breaker reset, worker bridge source/terminate, or IPC
 * sender gating) turns a named assertion red.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalSmartGate.selfcheck.mjs
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-smartgate-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot
process.env['FATIAO_APPROVAL_RULES'] = '1'
process.env['FATIAO_APPROVAL_MEMORY'] = '1'
delete process.env['FATIAO_APPROVAL_GUARDIAN']

const ta = await import('./toolApproval.ts')
const ui = await import('./approvalUi.ts')
const guardian = await import('./approvalGuardian.ts')
const policy = await import('./approvalPolicy.ts')
const mem = await import('./approvalMemory.ts')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
function section(title) {
  console.log(`\n# ${title}`)
}

const ws = mkdtempSync(join(tmpdir(), 'fatiao-smartgate-ws-'))
mkdirSync(join(ws, 'apps', 'desktop'), { recursive: true })

function resetAll() {
  ta.__resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  policy.setApprovalPolicyForTest({})
  ui.__resetApprovalUiForTest()
  guardian.setGuardianEvaluatorForTest(null)
  delete process.env['FATIAO_APPROVAL_GUARDIAN']
}
function makeRun(tag, overrides = {}) {
  const sessionId = `s-${tag}`
  const runId = `r-${tag}`
  ta.rememberRunContext(sessionId, runId, {
    cwd: ws,
    approvals: 'auto',
    attended: false,
    ...overrides,
  })
  return { sessionId, runId }
}
function setGuardian(verdict, reason = `selfcheck ${verdict}`) {
  let calls = 0
  guardian.setGuardianEvaluatorForTest((input) => {
    calls++
    return { verdict, reason, ms: 1, modelId: 'selfcheck-model', raw: verdict.toUpperCase() }
  })
  return () => calls
}
function callOf(run, toolName, args) {
  return ta.decideToolCall({ sessionId: run.sessionId, runId: run.runId, toolName, args })
}
const bash = (command) => ({ command })

// ══════════════════════════════════════════════════════════════════════════
section('1. skip mode is completely unchanged')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ denyPatterns: ['*'] })
  const guardianCalls = setGuardian('deny')
  const run = makeRun('skip', { approvals: 'skip', attended: false })
  const d = await callOf(run, 'bash', bash('rm -rf /'))
  check('skip allows rm -rf / with source=yolo', d.allow === true && d.source === 'yolo', JSON.stringify(d))
  check('skip reason is the unchanged skip literal', d.reason === 'run permission 跳过 (skip)', d.reason)
  check('skip never reaches Guardian or the floors', guardianCalls() === 0)
}

// ══════════════════════════════════════════════════════════════════════════
section('2. hardline floor denies catastrophic commands in auto mode')
// ══════════════════════════════════════════════════════════════════════════
{
  const commands = [
    'rm -rf /',
    'r\\m -rf /',
    "$'\\x72m' -rf /",
    'bash -c "mkfs.ext4 /dev/sda"',
  ]
  for (const [i, cmd] of commands.entries()) {
    resetAll()
    policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
    const guardianCalls = setGuardian('approve')
    let promptCalls = 0
    ui.setApprovalPromptHandlerForTest(() => {
      promptCalls++
      return { approved: true, outcome: 'approved_once', requestId: 'hardline', choice: 'once' }
    })
    const run = makeRun(`hard-${i}`, { attended: true })
    const d = await callOf(run, 'bash', bash(cmd))
    check(`hardline denies ${JSON.stringify(cmd)} (source=rules)`,
      d.allow === false && d.source === 'rules' && /Hardline safety floor/i.test(d.reason),
      JSON.stringify({ allow: d.allow, source: d.source, reason: d.reason }))
    check(`hardline ${JSON.stringify(cmd)} never reaches allowlist/Guardian/card`,
      guardianCalls() === 0 && promptCalls === 0)
  }
}

// ══════════════════════════════════════════════════════════════════════════
section('3. user custom denyPatterns beat allowlist, memory and Guardian')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'], denyPatterns: ['quiet-tool *'] })
  const guardianCalls = setGuardian('approve')
  let promptCalls = 0
  ui.setApprovalPromptHandlerForTest(() => {
    promptCalls++
    return { approved: true, outcome: 'approved_once', requestId: 'deny', choice: 'once' }
  })
  const run = makeRun('deny', { attended: true })
  mem.rememberApproval({
    toolName: 'bash',
    args: bash('quiet-tool --danger'),
    recoverability: 'recoverable',
    inWorkspace: true,
    sessionId: run.sessionId,
    projectPath: ws,
  }, 'session')
  const d = await callOf(run, 'bash', bash('quiet-tool --danger'))
  check('denyPatterns denies the matching command (source=denylist)',
    d.allow === false && d.source === 'denylist', JSON.stringify(d))
  check('denylist reason names the matched pattern + anti-circumvention',
    d.reason.includes('Blocked by user deny rule "quiet-tool *"') && d.reason.includes(ta.ANTI_CIRCUMVENTION), d.reason)
  check('denylist wins over allowlist, memory, Guardian and the card',
    guardianCalls() === 0 && promptCalls === 0)

  // Non-shell tools match toolName + derived target.
  resetAll()
  policy.setApprovalPolicyForTest({ denyPatterns: ['write report.md'] })
  const runW = makeRun('deny-write', { attended: true })
  const dw = await callOf(runW, 'write', { path: join(ws, 'report.md'), content: 'x' })
  check('denyPatterns also applies to non-shell tools via toolName + target',
    dw.allow === false && dw.source === 'denylist', JSON.stringify(dw))

  // Negative control: a command that does not match the pattern is not denied.
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['quiet-tool --safe'] })
  setGuardian('approve')
  const runOk = makeRun('deny-ok', { attended: true })
  const ok = await callOf(runOk, 'bash', bash('quiet-tool --safe'))
  check('a non-matching command is not denied by the user denylist',
    ok.allow === true && ok.source === 'allowlist', JSON.stringify(ok))
}

// ══════════════════════════════════════════════════════════════════════════
section('4. user allowPatterns: simple allowed, compound/scanIncomplete refused')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['quiet-tool *'] })
  const guardianCalls = setGuardian('approve')
  const run = makeRun('allow-simple', { attended: true })
  const d = await callOf(run, 'bash', bash('quiet-tool --ok'))
  check('allowPatterns allows a matching simple command (source=allowlist)',
    d.allow === true && d.source === 'allowlist', JSON.stringify(d))
  check('allowlist reason names the matched rule',
    d.reason.includes('Allowed by permanent allowlist rule "quiet-tool *".'), d.reason)
  check('allowlist short-circuits before Guardian', guardianCalls() === 0)

  // Compound command with a shell operator must not ride the allowlist.
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
  setGuardian('escalate')
  const runCompound = makeRun('allow-compound', { attended: false })
  const compound = await callOf(runCompound, 'bash', bash('quiet-tool --a && quiet-tool --b'))
  check('allowlist refuses a compound command with shell operators',
    compound.allow === false && compound.source === 'unattended', JSON.stringify(compound))

  // The brief's dangerous compound example is refused outright by Layer-0 rules.
  const runDanger = makeRun('allow-compound-danger', { attended: true })
  const danger = await callOf(runDanger, 'bash', bash('pnpm test && rm -rf x'))
  check('compound dangerous command is never allowlisted',
    danger.allow === false && danger.source === 'rules', JSON.stringify(danger))

  // scanIncomplete (hidden Unicode) must not be allowlisted even with '*'.
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
  const guardianCalls2 = setGuardian('approve')
  const runScan = makeRun('allow-scan', { attended: false })
  const scan = await callOf(runScan, 'bash', bash('quiet-tool\u200b --flag'))
  check('allowlist refuses a scanIncomplete command with hidden Unicode',
    scan.allow === false && scan.source === 'unattended' && scan.reason.includes('no user attending'),
    JSON.stringify(scan))
  check('scanIncomplete never reaches Guardian (even an approve evaluator)',
    guardianCalls2() === 0)
}

// ══════════════════════════════════════════════════════════════════════════
section('5. Guardian approve allows a compound workspace command once')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ smartPolicy: 'prefer safety' })
  const guardianCalls = setGuardian('approve', 'looks like a normal test run')
  let promptCalls = 0
  ui.setApprovalPromptHandlerForTest(() => {
    promptCalls++
    return { approved: true, outcome: 'approved_once', requestId: 'never', choice: 'once' }
  })
  const run = makeRun('guard-approve', { attended: true })
  const d = await callOf(run, 'bash', bash('cd apps/desktop && pnpm test'))
  check('Guardian approve allows the compound workspace command (source=guardian)',
    d.allow === true && d.source === 'guardian', JSON.stringify(d))
  check('Guardian approve reason names the smart review verdict',
    /Smart review approved this call once/.test(d.reason) && d.reason.includes('looks like a normal test run'), d.reason)
  check('Guardian approve is invoked once and skips the human card',
    guardianCalls() === 1 && promptCalls === 0)
  check('Guardian approve writes no session/project memory',
    mem.list().length === 0, JSON.stringify(mem.list()))
  check('Guardian approve writes no permanent allowlist pattern',
    policy.readActiveApprovalPolicy().allowPatterns.length === 0)
  const d2 = await callOf(run, 'bash', bash('cd apps/desktop && pnpm test'))
  check('a second identical call is reviewed again (no standing grant)',
    d2.allow === true && d2.source === 'guardian' && guardianCalls() === 2)
}

// ══════════════════════════════════════════════════════════════════════════
section('6. Guardian deny: unattended hard deny, attended one-shot card')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  const guardianCalls = setGuardian('deny', 'destructive intent detected')
  const runUn = makeRun('guard-deny-un', { attended: false })
  const un = await callOf(runUn, 'bash', bash('quiet-tool --flag'))
  check('Guardian deny unattended is a hard deny (source=guardian)',
    un.allow === false && un.source === 'guardian', JSON.stringify(un))
  check('Guardian deny reason names the verdict + anti-circumvention',
    un.reason.includes('Smart review denied this action (destructive intent detected)') &&
    un.reason.includes(ta.ANTI_CIRCUMVENTION), un.reason)
  check('Guardian deny unattended never opens a human card', guardianCalls() === 1)

  resetAll()
  setGuardian('deny', 'destructive intent detected')
  let card = null
  ui.setApprovalPromptHandlerForTest((input) => {
    card = input
    return { approved: true, outcome: 'approved_once', requestId: 'deny-card', choice: 'once' }
  })
  const runAt = makeRun('guard-deny-at', { attended: true })
  const at = await callOf(runAt, 'bash', bash('quiet-tool --flag'))
  check('Guardian deny attended escalates to a blocking card, user can still approve once',
    at.allow === true && at.source === 'user-allow', JSON.stringify(at))
  check('Guardian deny card is one-shot (allowSession=false, allowPermanent=false)',
    card?.allowSession === false && card?.allowPermanent === false, JSON.stringify(card))
  check('Guardian deny card carries guardianVerdict=deny + reason + one-shot reason',
    card?.guardianVerdict === 'deny' && card?.guardianReason === 'destructive intent detected' &&
    /Smart review flagged this action as risky/.test(String(card?.oneShotReason)), JSON.stringify(card))

  // Same setup, but the user denies on the card.
  resetAll()
  setGuardian('deny', 'destructive intent detected')
  ui.setApprovalPromptHandlerForTest(() => ({
    approved: false, outcome: 'denied', requestId: 'deny-card-2', choice: 'deny', reason: 'no thanks',
  }))
  const runAtDeny = makeRun('guard-deny-at2', { attended: true })
  const denied = await callOf(runAtDeny, 'bash', bash('quiet-tool --flag'))
  check('Guardian deny attended card can still be denied (source=user-deny)',
    denied.allow === false && denied.source === 'user-deny' && denied.reason.includes('no thanks'),
    JSON.stringify(denied))
}

// ══════════════════════════════════════════════════════════════════════════
section('7. Guardian escalate: unattended fail-closed, attended blocking card')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  setGuardian('escalate', 'uncertain')
  const runUn = makeRun('esc-un', { attended: false })
  const un = await callOf(runUn, 'bash', bash('quiet-tool --flag'))
  check('Guardian escalate unattended fails closed (source=unattended)',
    un.allow === false && un.source === 'unattended', JSON.stringify(un))
  check('unattended fail-closed reason explains no user attending + anti-circumvention',
    /no user attending/i.test(un.reason) && un.reason.includes(ta.ANTI_CIRCUMVENTION), un.reason)

  // once
  resetAll()
  setGuardian('escalate', 'uncertain')
  let onceCard = null
  ui.setApprovalPromptHandlerForTest((input) => {
    onceCard = input
    return { approved: true, outcome: 'approved_once', requestId: 'esc-once', choice: 'once' }
  })
  const runOnce = makeRun('esc-once', { attended: true })
  const once = await callOf(runOnce, 'bash', bash('quiet-tool --flag'))
  check('Guardian escalate attended card "once" allows the call (source=user-allow)',
    once.allow === true && once.source === 'user-allow', JSON.stringify(once))
  check('escalate card carries guardianVerdict=escalate and allows session/permanent choices',
    onceCard?.guardianVerdict === 'escalate' && onceCard?.guardianReason === 'uncertain' &&
    onceCard?.allowSession === true && onceCard?.allowPermanent === true, JSON.stringify(onceCard))

  // deny with custom reason
  resetAll()
  setGuardian('escalate', 'uncertain')
  ui.setApprovalPromptHandlerForTest(() => ({
    approved: false, outcome: 'denied', requestId: 'esc-deny', choice: 'deny', reason: 'I do not want this',
  }))
  const runDeny = makeRun('esc-deny', { attended: true })
  const denied = await callOf(runDeny, 'bash', bash('quiet-tool --flag'))
  check('escalate card deny returns custom reason verbatim to the model',
    denied.allow === false && denied.source === 'user-deny' &&
    denied.reason.includes('I do not want this') && denied.reason.includes(ta.ANTI_CIRCUMVENTION),
    denied.reason)

  // timeout with configured policy timeout
  resetAll()
  policy.setApprovalPolicyForTest({ timeoutSec: 45 })
  setGuardian('escalate', 'uncertain')
  let timeoutCard = null
  ui.setApprovalPromptHandlerForTest((input) => {
    timeoutCard = input
    return { approved: false, outcome: 'timeout', requestId: 'esc-timeout' }
  })
  const runTo = makeRun('esc-timeout', { attended: true })
  const timedOut = await callOf(runTo, 'bash', bash('quiet-tool --flag'))
  check('escalate card timeout denies with source=user-timeout and policy deadline',
    timedOut.allow === false && timedOut.source === 'user-timeout' &&
    /Approval timed out after 45s without user confirmation/.test(timedOut.reason),
    JSON.stringify(timedOut))
  check('escalate card passes timeoutSec*1000 to requestUserApproval', timeoutCard?.timeoutMs === 45_000)

  // cancelled
  resetAll()
  setGuardian('escalate', 'uncertain')
  ui.setApprovalPromptHandlerForTest(() => ({
    approved: false, outcome: 'cancelled', requestId: 'esc-cancel',
  }))
  const runCancel = makeRun('esc-cancel', { attended: true })
  const cancelled = await callOf(runCancel, 'bash', bash('quiet-tool --flag'))
  check('escalate card cancelled returns source=aborted with the cancellation copy',
    cancelled.allow === false && cancelled.source === 'aborted' &&
    cancelled.reason === 'Approval cancelled because the run ended.', JSON.stringify(cancelled))
}

// ══════════════════════════════════════════════════════════════════════════
section('8. manualOnly and scanIncomplete skip Guardian and enforce oneShot')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
  const guardianCalls = setGuardian('approve')
  let manualCard = null
  ui.setApprovalPromptHandlerForTest((input) => {
    manualCard = input
    return { approved: true, outcome: 'approved_once', requestId: 'manual', choice: 'once' }
  })
  const runManual = makeRun('manual', { attended: true })
  const manual = await callOf(runManual, 'bash', bash("osascript -e 'display dialog hi'"))
  check('manualOnly call reaches the card and is approved once (source=user-allow)',
    manual.allow === true && manual.source === 'user-allow', JSON.stringify(manual))
  check('manualOnly skips Guardian and allowlist', guardianCalls() === 0)
  check('manualOnly card is one-shot (allowSession=false, allowPermanent=false)',
    manualCard?.allowSession === false && manualCard?.allowPermanent === false, JSON.stringify(manualCard))
  check('manualOnly oneShotReason carries the manual-only reason',
    /osascript can automate or quit desktop applications/i.test(String(manualCard?.oneShotReason)),
    manualCard?.oneShotReason)

  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
  const guardianCalls2 = setGuardian('approve')
  let scanCard = null
  ui.setApprovalPromptHandlerForTest((input) => {
    scanCard = input
    return { approved: true, outcome: 'approved_once', requestId: 'scan', choice: 'once' }
  })
  const runScan = makeRun('scan', { attended: true })
  const scan = await callOf(runScan, 'bash', bash('quiet-tool\u200b --flag'))
  check('scanIncomplete call reaches the card and is approved once (source=user-allow)',
    scan.allow === true && scan.source === 'user-allow', JSON.stringify(scan))
  check('scanIncomplete skips Guardian and allowlist', guardianCalls2() === 0)
  check('scanIncomplete card is one-shot (allowSession=false, allowPermanent=false)',
    scanCard?.allowSession === false && scanCard?.allowPermanent === false, JSON.stringify(scanCard))
  check('scanIncomplete oneShotReason explains incomplete/hidden characters',
    /incomplete or contained hidden characters/i.test(String(scanCard?.oneShotReason)),
    scanCard?.oneShotReason)
}

// ══════════════════════════════════════════════════════════════════════════
section('9. user approval resets the consecutive circuit breaker')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  setGuardian('escalate', 'uncertain')
  let allowOnce = false
  ui.setApprovalPromptHandlerForTest(() => allowOnce
    ? { approved: true, outcome: 'approved_once', requestId: 'reset-allow', choice: 'once' }
    : { approved: false, outcome: 'denied', requestId: 'reset-deny', choice: 'deny' })
  const run = makeRun('breaker-reset', { attended: true })
  const d1 = await callOf(run, 'bash', bash('rm -rf /'))
  const d2 = await callOf(run, 'bash', bash('rm -rf /'))
  check('breaker: two consecutive hardline denials do not terminate',
    d1.allow === false && d1.terminate === undefined && d2.allow === false && d2.terminate === undefined,
    JSON.stringify({ d1: d1.terminate, d2: d2.terminate }))
  allowOnce = true
  const ok = await callOf(run, 'bash', bash('quiet-tool --flag'))
  check('breaker: one user approval succeeds (source=user-allow)', ok.allow === true && ok.source === 'user-allow')
  allowOnce = false
  const d3 = await callOf(run, 'bash', bash('rm -rf /'))
  const d4 = await callOf(run, 'bash', bash('rm -rf /'))
  check('breaker: after the user approval, two more denials do NOT terminate',
    d3.allow === false && d3.terminate === undefined && d4.allow === false && d4.terminate === undefined,
    JSON.stringify({ d3: d3.terminate, d4: d4.terminate }))
  const d5 = await callOf(run, 'bash', bash('rm -rf /'))
  check('breaker: the 3rd consecutive denial after reset terminates',
    d5.allow === false && d5.terminate === true, JSON.stringify(d5))
}

// ══════════════════════════════════════════════════════════════════════════
section('10. session choice remembers; always choice persists to allowPatterns')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  setGuardian('escalate', 'uncertain')
  let prompts = 0
  ui.setApprovalPromptHandlerForTest(() => {
    prompts++
    return { approved: true, outcome: 'approved_session', requestId: 'sess', choice: 'session' }
  })
  const runS = makeRun('choice-session', { attended: true })
  const s1 = await callOf(runS, 'bash', bash('quiet-tool --session'))
  const s2 = await callOf(runS, 'bash', bash('quiet-tool --session'))
  check('session choice allows the first call (source=user-allow)', s1.allow === true && s1.source === 'user-allow')
  check('session choice stores memory; second identical call hits source=memory without a prompt',
    s2.allow === true && s2.source === 'memory' && prompts === 1, JSON.stringify({ s2, prompts }))

  resetAll()
  setGuardian('escalate', 'uncertain')
  let alwaysPrompts = 0
  ui.setApprovalPromptHandlerForTest(() => {
    alwaysPrompts++
    return { approved: true, outcome: 'approved_always', requestId: 'always', choice: 'always' }
  })
  const runA = makeRun('choice-always', { attended: true })
  const a1 = await callOf(runA, 'bash', bash('quiet-tool --always'))
  const a2 = await callOf(runA, 'bash', bash('quiet-tool --always'))
  check('always choice allows the first call (source=user-allow)', a1.allow === true && a1.source === 'user-allow')
  check('always choice persists to allowPatterns; second call hits source=allowlist',
    a2.allow === true && a2.source === 'allowlist' && alwaysPrompts === 1, JSON.stringify({ a2, alwaysPrompts }))
  check('always choice recorded the command in the active policy allowPatterns',
    policy.readActiveApprovalPolicy().allowPatterns.includes('quiet-tool --always'),
    JSON.stringify(policy.readActiveApprovalPolicy().allowPatterns))
}

// ══════════════════════════════════════════════════════════════════════════
section('11. external MCP: attended one-shot card, unattended fail closed')
// ══════════════════════════════════════════════════════════════════════════
{
  resetAll()
  policy.setApprovalPolicyForTest({ allowPatterns: ['*'] })
  const guardianCalls = setGuardian('approve')
  let mcpCard = null
  let mcpPrompts = 0
  ui.setApprovalPromptHandlerForTest((input) => {
    mcpPrompts++
    mcpCard = input
    return { approved: true, outcome: 'approved_once', requestId: 'mcp', choice: 'once' }
  })
  const run = makeRun('mcp-at', { attended: true })
  const d = await callOf(run, 'mcp__fixture__echo', { message: 'hi' })
  check('attended external MCP call opens the blocking card (user-allow)',
    d.allow === true && d.source === 'user-allow' && mcpPrompts === 1, JSON.stringify(d))
  check('external MCP card is one-shot (allowSession=false, allowPermanent=false)',
    mcpCard?.allowSession === false && mcpCard?.allowPermanent === false &&
    mcpCard?.ruleId === 'external-mcp', JSON.stringify(mcpCard))
  check('external MCP never consults Guardian, allowlist or memory',
    guardianCalls() === 0 && mem.list().length === 0)
  const d2 = await callOf(run, 'mcp__fixture__echo', { message: 'hi' })
  check('the next external MCP call prompts again (no memory/permit)',
    d2.allow === true && d2.source === 'user-allow' && mcpPrompts === 2)

  resetAll()
  setGuardian('approve')
  const runUn = makeRun('mcp-un', { attended: false })
  const un = await callOf(runUn, 'mcp__fixture__echo', { message: 'hi' })
  check('unattended external MCP call fails closed (source=unattended)',
    un.allow === false && un.source === 'unattended', JSON.stringify(un))
  check('unattended external MCP reason carries anti-circumvention',
    un.reason.includes(ta.ANTI_CIRCUMVENTION), un.reason)
}

// ══════════════════════════════════════════════════════════════════════════
section('12. sandbox worker approval bridge preserves source + terminate')
// ══════════════════════════════════════════════════════════════════════════
{
  const workerSrc = readFileSync(join(here, 'sandbox', 'agentWorker.ts'), 'utf8')
  const m = /const WORKER_APPROVAL_HOST_TIMEOUT_MS = ([\d_]+)/.exec(workerSrc)
  const timeout = m ? Number(m[1].replace(/_/g, '')) : NaN
  check('worker: WORKER_APPROVAL_HOST_TIMEOUT_MS is present and >= 3_600_000',
    Number.isFinite(timeout) && timeout >= 3_600_000, `timeout=${timeout}`)
  check('worker: bridge preserves res.source instead of hardcoding rules',
    workerSrc.includes('res.source') && workerSrc.includes('source: source as ApprovalSource') &&
    !workerSrc.includes("source: 'rules' as const"))
  check('worker: bridge preserves terminate only when true',
    workerSrc.includes('res.terminate === true ? { terminate: true } : {}'))
  const factoriesStart = workerSrc.indexOf('const factories: Array<(pi: any) => void> = [')
  const factoriesEnd = factoriesStart >= 0 ? workerSrc.indexOf('\n  ]', factoriesStart) : -1
  const factoriesBlock = factoriesStart >= 0 && factoriesEnd > factoriesStart
    ? workerSrc.slice(factoriesStart, factoriesEnd)
    : ''
  check('worker: workerToolApprovalFactory is pushed into childFactories',
    workerSrc.includes('childFactories.push(workerToolApprovalFactory)'))
  const factoriesCode = factoriesBlock.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  check('worker: workerToolApprovalFactory is not registered twice (inherited via ...childFactories)',
    factoriesCode.includes('...childFactories') &&
    !/\bworkerToolApprovalFactory\b/.test(factoriesCode),
    factoriesCode)
}

// ══════════════════════════════════════════════════════════════════════════
section('13. host IPC wiring: sender-gated approval + settings handlers')
// ══════════════════════════════════════════════════════════════════════════
{
  const agentIpc = readFileSync(join(here, '..', 'agentIpc.ts'), 'utf8')
  const sessionIpc = readFileSync(join(here, '..', 'sessionIpc.ts'), 'utf8')
  const settingsIpc = readFileSync(join(here, '..', 'settingsIpc.ts'), 'utf8')

  check('agentIpc: sets approval window getter beside ask window getter',
    agentIpc.includes('setAskUserWindowGetter(getMainWindow)') &&
    agentIpc.includes('setApprovalWindowGetter(getMainWindow)'))
  check('agentIpc: imports begin/end/respond/setApprovalWindowGetter from approvalUi',
    /from '\.\/agent\/approvalUi'/.test(agentIpc) &&
    agentIpc.includes('beginApprovalRunContext') &&
    agentIpc.includes('endApprovalRunContext') &&
    agentIpc.includes('respondToApproval'))
  const approveSlice = agentIpc.slice(
    agentIpc.indexOf("ipcMain.handle('agent:approve'"),
    agentIpc.indexOf("// ── Core execution", agentIpc.indexOf("ipcMain.handle('agent:approve'")),
  )
  check('agentIpc: agent:approve handler is sender-gated',
    approveSlice.length > 0 && approveSlice.includes('isTrustedSender(') &&
    approveSlice.includes('FatiaoErrorCode.IPC_SENDER'))
  check('agentIpc: agent:approve validates choice enum and reason max 500',
    approveSlice.includes("z.enum(['once', 'session', 'always', 'deny'])") &&
    approveSlice.includes('z.string().max(500).optional()') &&
    approveSlice.includes('respondToApproval(parsed.data)'))
  check('agentIpc: executeGoal begins approval run context beside ask context',
    agentIpc.includes('beginAskUserRunContext(sessionId, handle.runId, emit)') &&
    agentIpc.includes('beginApprovalRunContext(sessionId, handle.runId, emit)'))
  check('agentIpc: finally ends approval run context beside ask context',
    /endAskUserRunContext\(sessionId\)\s*\n\s*endApprovalRunContext\(sessionId\)/.test(agentIpc))
  const cancelSlice = agentIpc.slice(
    agentIpc.indexOf('export function cancelAgentRun'),
    agentIpc.indexOf('export { isTrustedSender }'),
  )
  check('agentIpc: cancelAgentRun ends the approval run context',
    cancelSlice.includes('endApprovalRunContext(sessionId)'))

  check('sessionIpc: imports endApprovalRunContext from approvalUi',
    /import \{ endApprovalRunContext \} from '\.\/agent\/approvalUi'/.test(sessionIpc))
  check('sessionIpc: deleteDir ends approval context beside ask context',
    /endAskUserRunContext\(sessionId\)[^\n]*\n\s*endApprovalRunContext\(sessionId\)/.test(sessionIpc))

  check('settingsIpc: imports approval settings helpers + approvalMemory',
    settingsIpc.includes('getApprovalSettings') &&
    settingsIpc.includes('setApprovalSettings') &&
    settingsIpc.includes("import * as approvalMemory from './agent/approvalMemory'"))
  for (const [handler, extra] of [
    ['settings:getApproval', 'getApprovalSettings()'],
    ['settings:setApproval', 'setApprovalSettings(parsed.data)'],
    ['settings:revokeApprovalMemory', 'approvalMemory.revoke(parsed.data.id)'],
    ['settings:clearApprovalMemory', 'approvalMemory.clear()'],
  ]) {
    const at = settingsIpc.indexOf(`ipcMain.handle('${handler}'`)
    const slice = at >= 0 ? settingsIpc.slice(at, at + 2200) : ''
    check(`settingsIpc: ${handler} is registered, sender-gated and calls ${extra}`,
      at >= 0 && slice.includes('isTrustedSenderForEvent(e, getMainWindow)') &&
      slice.includes(extra), slice.slice(0, 120))
  }
  const getApprovalSlice = settingsIpc.slice(
    settingsIpc.indexOf("ipcMain.handle('settings:getApproval'"),
    settingsIpc.indexOf("ipcMain.handle('settings:setApproval'"),
  )
  check('settingsIpc: getApproval returns settings + memory list',
    getApprovalSlice.includes('settings: getApprovalSettings()') &&
    getApprovalSlice.includes('memory: approvalMemory.list()'))
  const setApprovalSlice = settingsIpc.slice(
    settingsIpc.indexOf("ipcMain.handle('settings:setApproval'"),
    settingsIpc.indexOf("ipcMain.handle('settings:revokeApprovalMemory'"),
  )
  check('settingsIpc: setApproval validates allow/deny patterns, smartPolicy and timeoutSec bounds',
    setApprovalSlice.includes('APPROVAL_PATTERN_MAX_CHARS') &&
    setApprovalSlice.includes('APPROVAL_PATTERN_MAX_COUNT') &&
    setApprovalSlice.includes('APPROVAL_SMART_POLICY_MAX_CHARS') &&
    setApprovalSlice.includes('APPROVAL_TIMEOUT_MIN_SEC') &&
    setApprovalSlice.includes('APPROVAL_TIMEOUT_MAX_SEC'))
}

// ── teardown ────────────────────────────────────────────────────────────────
resetAll()
rmSync(ws, { recursive: true, force: true })
rmSync(dataRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
