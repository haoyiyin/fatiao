#!/usr/bin/env node
// approvalBridge.selfcheck — external-channel approval interaction.
//
// Run: node --import tsx apps/desktop/src/main/bots/channels/approvalBridge.selfcheck.mjs
//
// Covers:
//   1. approvalInteractive unlocks the Layer-2 approval card for channel runs,
//      while isRunAttended stays false (ask_user / vault prompts remain closed)
//      and a background run without either flag still fails closed as unattended;
//   2. prompt formatting (redacted, single-line, option visibility) and the
//      plain-text reply grammar (numbers / Chinese / English / slash / deny reason);
//   3. tryHandleChannelApprovalReply: same-peer resolution, cross-peer isolation,
//      command pass-through, stale cleanup, non-approval reminder;
//   4. agentBridge dispatch under progressLevelFor => 'off': approvalPrompt and
//      approvalResolved reach the adapter, while no tool progress is emitted;
//      desktop receipts / timeouts fire once and a channel answer suppresses the
//      matching desktop receipt.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'fatiao-approval-bridge-'))
process.env['FATIAO_DATA_ROOT'] = root
process.env['FATIAO_APPROVAL_RULES'] = '1'
process.env['FATIAO_APPROVAL_MEMORY'] = '1'
delete process.env['FATIAO_APPROVAL_GUARDIAN']

const approvalBridge = await import('./approvalBridge.ts')
const approvalUi = await import('../../agent/approvalUi.ts')
const toolApproval = await import('../../agent/toolApproval.ts')
const guardian = await import('../../agent/approvalGuardian.ts')
const policy = await import('../../agent/approvalPolicy.ts')
const mem = await import('../../agent/approvalMemory.ts')
const askUi = await import('../../agent/askUserUi.ts')
const vaultUi = await import('../credentials/vaultPromptUi.ts')
const manager = await import('./manager.ts')
const bridge = await import('./agentBridge.ts')
const qqHooksModule = await import(pathToFileURL(join(HERE, 'qq', 'hooks.js')).href)

let pass = 0
let fail = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (error) {
    fail++
    failures.push(name)
    console.error(`FAIL - ${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const ws = mkdtempSync(join(tmpdir(), 'fatiao-approval-bridge-ws-'))
mkdirSync(join(ws, 'apps', 'desktop'), { recursive: true })
const tick = () => new Promise((r) => setTimeout(r, 0))
async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 5))
  }
  return predicate()
}

function resetApproval() {
  toolApproval.__resetApprovalState()
  approvalUi.__resetApprovalUiForTest()
  approvalBridge.__resetChannelApprovalBridgeForTest()
  mem.__resetApprovalMemoryForTest()
  policy.setApprovalPolicyForTest({})
  guardian.setGuardianEvaluatorForTest(null)
  askUi.__resetAskUserUiForTest?.()
  vaultUi.__resetVaultPromptUiForTest()
  delete process.env['FATIAO_APPROVAL_GUARDIAN']
}

function setGuardianEscalate() {
  guardian.setGuardianEvaluatorForTest(() => ({
    verdict: 'escalate',
    reason: 'selfcheck escalate',
    ms: 1,
    modelId: 'selfcheck-model',
    raw: 'ESCALATE',
  }))
}

function sampleRequest(overrides = {}) {
  return {
    requestId: 'req-1',
    toolName: 'bash',
    title: 'Run shell command',
    command: 'curl -H "Authorization: Bearer topsecretvalue12345" https://example.test/run',
    description: 'Matched rule shell',
    allowSession: true,
    allowPermanent: true,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  }
}

async function openPendingApproval({
  sessionId,
  allowSession = true,
  allowPermanent = true,
  timeoutMs,
  title = 'Run command',
  command = 'touch a.txt',
}) {
  const events = []
  approvalUi.beginApprovalRunContext(sessionId, `run-${sessionId}`, (e) => events.push(e))
  const promise = approvalUi.requestUserApproval({
    sessionId,
    toolName: 'bash',
    title,
    command,
    description: 'selfcheck',
    allowSession,
    allowPermanent,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  await tick()
  const reqEvent = events.find((e) => e.kind === 'approval_request')
  assert.ok(reqEvent?.approvalRequest?.requestId, 'approval_request event missing')
  return { promise, requestId: reqEvent.requestId, request: reqEvent.approvalRequest, events }
}

try {
  // ══════════════════════════════════════════════════════════════════════
  // A. toolApproval: approvalInteractive is not attended
  // ══════════════════════════════════════════════════════════════════════
  await check('A1 approvalInteractive opens the Layer-2 card without being attended', async () => {
    resetApproval()
    setGuardianEscalate()
    const sid = 'channel-s1'
    const runId = 'channel-r1'
    toolApproval.rememberRunContext(sid, runId, {
      approvals: 'auto',
      approvalInteractive: true,
      cwd: ws,
    })
    const events = []
    approvalUi.beginApprovalRunContext(sid, runId, (e) => events.push(e))
    const decisionPromise = toolApproval.decideToolCall({
      sessionId: sid,
      runId,
      toolName: 'bash',
      args: { command: 'quiet-tool --flag' },
    })
    await waitFor(() => approvalUi.pendingApprovalCount(sid) === 1)
    const req = events.find((e) => e.kind === 'approval_request')
    assert.ok(req?.approvalRequest?.requestId, 'approval_request was not emitted')
    assert.equal(toolApproval.isRunAttended(runId), false, 'channel run must not be attended')
    approvalUi.respondToApproval({ requestId: req.requestId, choice: 'once' })
    const decision = await decisionPromise
    assert.equal(decision.allow, true)
    assert.equal(decision.source, 'user-allow')
    assert.equal(events.filter((e) => e.kind === 'approval_resolved').length, 1)

    // Desktop-only ask/vault prompts stay fail-closed for the same channel run.
    askUi.beginAskUserRunContext(sid, runId, () => {})
    const asked = askUi.raisePromptIntent(sid, { kind: 'select', title: 'Pick', options: ['A', 'B'] })
    assert.equal(asked.ok, false)
    assert.equal(asked.error, askUi.UNATTENDED_ASK)
    askUi.endAskUserRunContext(sid)

    vaultUi.beginVaultPromptRunContext(sid, runId, () => {})
    const vaultRes = await vaultUi.requestVaultCredentialPrompt({
      sessionId: sid,
      runId,
      botId: 'bot-1',
      dataRoot: root,
      kind: 'api_key',
      label: 'Key',
      allowedDomains: ['api.example.test'],
      authScheme: 'bearer',
      envVarName: 'EXAMPLE_KEY',
    })
    assert.equal(vaultRes.ok, false)
    assert.equal(vaultRes.error, vaultUi.UNATTENDED_VAULT_PROMPT)
    vaultUi.endVaultPromptRunContext(sid)
    approvalUi.endApprovalRunContext(sid)
  })

  await check('A2 external MCP approvalInteractive also reaches the card', async () => {
    resetApproval()
    const sid = 'channel-s2'
    const runId = 'channel-r2'
    toolApproval.rememberRunContext(sid, runId, {
      approvals: 'auto',
      approvalInteractive: true,
      cwd: ws,
    })
    const events = []
    approvalUi.beginApprovalRunContext(sid, runId, (e) => events.push(e))
    const decisionPromise = toolApproval.decideToolCall({
      sessionId: sid,
      runId,
      toolName: 'mcp__demo__ping',
      args: {},
    })
    await waitFor(() => approvalUi.pendingApprovalCount(sid) === 1)
    const req = events.find((e) => e.kind === 'approval_request')
    assert.ok(req?.approvalRequest?.requestId, 'external MCP approval_request missing')
    approvalUi.respondToApproval({ requestId: req.requestId, choice: 'once' })
    const decision = await decisionPromise
    assert.equal(decision.allow, true)
    assert.equal(decision.source, 'user-allow')
    approvalUi.endApprovalRunContext(sid)
  })

  await check('A3 background run without attended/approvalInteractive still fails closed', async () => {
    resetApproval()
    setGuardianEscalate()
    const sid = 'bg-s1'
    const runId = 'bg-r1'
    toolApproval.rememberRunContext(sid, runId, { approvals: 'auto', cwd: ws })
    const events = []
    approvalUi.beginApprovalRunContext(sid, runId, (e) => events.push(e))
    const decision = await toolApproval.decideToolCall({
      sessionId: sid,
      runId,
      toolName: 'bash',
      args: { command: 'quiet-tool --flag' },
    })
    assert.equal(decision.allow, false)
    assert.equal(decision.source, 'unattended')
    assert.equal(events.filter((e) => e.kind === 'approval_request').length, 0)
    approvalUi.endApprovalRunContext(sid)

    resetApproval()
    const mcpRun = 'bg-r2'
    toolApproval.rememberRunContext('bg-s2', mcpRun, { approvals: 'auto', cwd: ws })
    const mcp = await toolApproval.decideToolCall({
      sessionId: 'bg-s2',
      runId: mcpRun,
      toolName: 'mcp__demo__ping',
      args: {},
    })
    assert.equal(mcp.allow, false)
    assert.equal(mcp.source, 'unattended')
  })

  // ══════════════════════════════════════════════════════════════════════
  // B. prompts + reply parsing
  // ══════════════════════════════════════════════════════════════════════
  await check('B1 formatChannelApprovalPrompt redacts, truncates and hides unavailable options', () => {
    const full = approvalBridge.formatChannelApprovalPrompt(
      sampleRequest({
        oneShotReason: 'Manual confirmation required.',
        command: `curl -H "Authorization: Bearer supersecrettoken98765" https://example.test/${'x'.repeat(400)}`,
      }),
    )
    assert.ok(full.includes('Run shell command'))
    assert.ok(full.includes('bash'))
    assert.ok(full.includes('Manual confirmation required.'))
    assert.ok(full.includes('2 或 本会话允许'))
    assert.ok(full.includes('3 或 始终允许'))
    assert.ok(full.includes('0 或 拒绝'))
    assert.ok(full.includes('也可在发条桌面端弹窗中点击处理（超时将自动拒绝）。'))
    assert.ok(!full.includes('supersecrettoken98765'), 'secret leaked in prompt')
    assert.ok(!full.includes('| ---'), 'prompt must not use markdown tables')
    const opLine = full.split('\n').find((line) => line.startsWith('操作：'))
    assert.ok(opLine, 'operation summary line missing')
    assert.ok(opLine.length <= '操作：'.length + 220, 'operation summary not truncated to 220')

    const oneShot = approvalBridge.formatChannelApprovalPrompt(
      sampleRequest({
        title: 'Risky tool',
        toolName: 'write',
        command: undefined,
        target: 'report.md',
        allowSession: false,
        allowPermanent: false,
        oneShotReason: 'Only one-time approval is permitted.',
        guardianReason: 'Risky review',
      }),
    )
    assert.ok(oneShot.includes('Risky tool'))
    assert.ok(oneShot.includes('write'))
    assert.ok(oneShot.includes('report.md'))
    assert.ok(oneShot.includes('Only one-time approval is permitted.'))
    assert.ok(!oneShot.includes('本会话允许'))
    assert.ok(!oneShot.includes('始终允许'))
    assert.ok(oneShot.includes('1 或 允许'))
    assert.ok(oneShot.includes('0 或 拒绝'))
  })

  await check('B2 parseChannelApprovalReply recognizes all reply forms', () => {
    const opts = { allowSession: true, allowPermanent: true }
    const once = [
      '1', '允许', '允許', '本次允许', '本次允許', '允许一次', '同意', '批准', '通过', '放行', '确认',
      '好', '好的', '可以', '行', 'y', 'yes', 'ok', 'allow', 'approve',
      '/approve', '/allow', '/yes', '1.',
    ]
    for (const text of once) {
      assert.deepEqual(approvalBridge.parseChannelApprovalReply(text, opts), { matched: true, choice: 'once' }, text)
    }
    const session = ['2', '本会话允许', '会话允许', '本会话', '本次会话允许', '本工作階段允許', '本工作階段', 'session', '/approve session']
    for (const text of session) {
      assert.deepEqual(approvalBridge.parseChannelApprovalReply(text, opts), { matched: true, choice: 'session' }, text)
    }
    const always = ['3', '始终允许', '永久允许', '总是允许', '始終允許', 'always', '/approve always']
    for (const text of always) {
      assert.deepEqual(approvalBridge.parseChannelApprovalReply(text, opts), { matched: true, choice: 'always' }, text)
    }
    const deny = [
      '0', '拒绝', '拒絕', '不同意', '不允许', '不允許', '不通过', '否', '不', '取消',
      'n', 'no', 'deny', 'reject', '/deny', '/reject', '/no',
    ]
    for (const text of deny) {
      assert.deepEqual(approvalBridge.parseChannelApprovalReply(text, opts), { matched: true, choice: 'deny' }, text)
    }
    assert.deepEqual(approvalBridge.parseChannelApprovalReply('拒绝 不要删文件', opts), {
      matched: true,
      choice: 'deny',
      reason: '不要删文件',
    })
    assert.deepEqual(approvalBridge.parseChannelApprovalReply('0 换个方案', opts), {
      matched: true,
      choice: 'deny',
      reason: '换个方案',
    })
    assert.deepEqual(approvalBridge.parseChannelApprovalReply('/deny not now', opts), {
      matched: true,
      choice: 'deny',
      reason: 'not now',
    })
    assert.deepEqual(approvalBridge.parseChannelApprovalReply('拒绝：不要修改', opts), {
      matched: true,
      choice: 'deny',
      reason: '不要修改',
    })
    for (const text of ['', '   ', 'hello world', '/stop', '/status', '我要做别的', 'not now', '2 maybe later']) {
      assert.deepEqual(approvalBridge.parseChannelApprovalReply(text, opts), { matched: false }, text)
    }
  })

  // ══════════════════════════════════════════════════════════════════════
  // C. tryHandleChannelApprovalReply
  // ══════════════════════════════════════════════════════════════════════
  await check('C1 same peer resolves once; reply text reflects the effective choice', async () => {
    resetApproval()
    const sid = 's-approve-once'
    const { promise, requestId, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      request,
    })
    const result = approvalBridge.tryHandleChannelApprovalReply({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      text: '1',
    })
    assert.equal(result.handled, true)
    assert.equal(result.resolved, true)
    assert.equal(result.replyText, '已允许（本次），继续执行。')
    const outcome = await promise
    assert.equal(outcome.approved, true)
    assert.equal(outcome.outcome, 'approved_once')
    assert.deepEqual(approvalBridge.clearChannelApproval(requestId), { answeredFromChannel: true })
  })

  await check('C2 session/always/deny replies resolve with the right outcomes and reason', async () => {
    resetApproval()
    {
      const sid = 's-approve-session'
      const { promise, request } = await openPendingApproval({ sessionId: sid })
      approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'telegram', botId: 'b1', peerKey: 'p1', request })
      const r = approvalBridge.tryHandleChannelApprovalReply({
        sessionId: sid,
        channel: 'telegram',
        botId: 'b1',
        peerKey: 'p1',
        text: '2',
      })
      assert.equal(r.replyText, '已允许（本会话），继续执行。')
      assert.equal((await promise).outcome, 'approved_session')
    }
    {
      const sid = 's-approve-always'
      const { promise, request } = await openPendingApproval({ sessionId: sid })
      approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'wechat', botId: 'w1', peerKey: 'p2', request })
      const r = approvalBridge.tryHandleChannelApprovalReply({
        sessionId: sid,
        channel: 'wechat',
        botId: 'w1',
        peerKey: 'p2',
        text: '始终允许',
      })
      assert.equal(r.replyText, '已加入始终允许，继续执行。')
      assert.equal((await promise).outcome, 'approved_always')
    }
    {
      const sid = 's-deny-reason'
      const { promise, request } = await openPendingApproval({ sessionId: sid })
      approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'qq', botId: 'q1', peerKey: 'p3', request })
      const r = approvalBridge.tryHandleChannelApprovalReply({
        sessionId: sid,
        channel: 'qq',
        botId: 'q1',
        peerKey: 'p3',
        text: '拒绝 不要修改',
      })
      assert.equal(r.replyText, '已拒绝该操作，已通知继续处理。')
      const outcome = await promise
      assert.equal(outcome.approved, false)
      assert.equal(outcome.outcome, 'denied')
      assert.equal(outcome.reason, '不要修改')
    }
  })

  await check('C3 cross-peer / cross-channel / cross-bot replies are isolated', async () => {
    resetApproval()
    const sid = 's-isolation'
    const { promise, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'qq', botId: 'acc1', peerKey: 'peer-1', request })
    for (const args of [
      { sessionId: sid, channel: 'qq', botId: 'acc1', peerKey: 'peer-2', text: '1' },
      { sessionId: sid, channel: 'telegram', botId: 'acc1', peerKey: 'peer-1', text: '1' },
      { sessionId: sid, channel: 'qq', botId: 'acc2', peerKey: 'peer-1', text: '1' },
    ]) {
      assert.equal(approvalBridge.tryHandleChannelApprovalReply(args).handled, false)
    }
    assert.equal(approvalUi.pendingApprovalCount(sid), 1, 'unauthorized replies must not resolve')
    const ok = approvalBridge.tryHandleChannelApprovalReply({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      text: '0',
    })
    assert.equal(ok.handled, true)
    assert.equal((await promise).outcome, 'denied')
  })

  await check('C4 commands pass through; non-approval text gets a reminder', async () => {
    resetApproval()
    const sid = 's-reminder'
    const { promise, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'qq', botId: 'acc1', peerKey: 'peer-1', request })
    for (const cmd of ['/stop', '/help', '/status', '/new', '/reset']) {
      const r = approvalBridge.tryHandleChannelApprovalReply({
        sessionId: sid,
        channel: 'qq',
        botId: 'acc1',
        peerKey: 'peer-1',
        text: cmd,
      })
      assert.equal(r.handled, false, `${cmd} must pass through`)
    }
    const reminder = approvalBridge.tryHandleChannelApprovalReply({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      text: '这是什么情况',
    })
    assert.equal(reminder.handled, true)
    assert.equal(reminder.resolved, false)
    assert.ok(reminder.replyText.includes('当前有待审批操作'))
    assert.ok(reminder.replyText.includes('/stop'))
    assert.equal(approvalUi.pendingApprovalCount(sid), 1)
    approvalUi.respondToApproval({ requestId: request.requestId, choice: 'deny' })
    await promise
  })

  await check('C5 stale bridge entries are cleaned when approvalUi no longer has the request', async () => {
    resetApproval()
    const sid = 's-stale'
    const { promise, requestId, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({ sessionId: sid, channel: 'qq', botId: 'acc1', peerKey: 'peer-1', request })
    approvalUi.respondToApproval({ requestId, choice: 'once' })
    await promise
    const r = approvalBridge.tryHandleChannelApprovalReply({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      text: '1',
    })
    assert.equal(r.handled, false)
    assert.equal(approvalBridge.clearChannelApproval(requestId), null)
  })

  await check('C6 approval locale resolution covers BCP-47 aliases and fallbacks', () => {
    const r = approvalBridge.resolveApprovalLocale
    assert.equal(r('zh_TW'), 'zh-hant')
    assert.equal(r('zh-HK'), 'zh-hant')
    assert.equal(r('zh-Hant-TW'), 'zh-hant')
    assert.equal(r('zh_CN'), 'zh')
    assert.equal(r('zh-SG'), 'zh')
    assert.equal(r('zh-Hans'), 'zh')
    assert.equal(r('en-US'), 'en')
    assert.equal(r('ja_JP'), 'ja')
    assert.equal(r('ko'), 'ko')
    assert.equal(r('ru-RU'), 'ru')
    assert.equal(r('vi'), 'vi')
    assert.equal(r('ar-SA'), 'ar')
    assert.equal(r('es-MX'), 'es')
    assert.equal(r('fr-FR'), 'en')
    assert.equal(r(''), 'zh')
    assert.equal(r(null), 'zh')
    const prev = process.env['FATIAO_UI_LOCALE']
    process.env['FATIAO_UI_LOCALE'] = 'es-ES'
    try {
      assert.equal(r(), 'es')
    } finally {
      if (prev === undefined) delete process.env['FATIAO_UI_LOCALE']
      else process.env['FATIAO_UI_LOCALE'] = prev
    }
  })

  await check('C7 all 9 locales render copy, <=10-unit button labels and bounded callback data', () => {
    const locales = ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
    const req = sampleRequest({ requestId: 'req-123' })
    for (const locale of locales) {
      const prompt = approvalBridge.formatChannelApprovalPrompt(req, locale)
      const interactive = approvalBridge.formatChannelApprovalPrompt(req, locale, { interactiveButtons: true })
      const markdown = approvalBridge.formatChannelApprovalMarkdown(req, locale)
      const resolved = approvalBridge.formatChannelApprovalResolved('timeout', locale)
      assert.ok(prompt.trim().length > 0, `${locale}: empty prompt`)
      assert.ok(interactive.trim().length > 0, `${locale}: empty interactive prompt`)
      assert.ok(markdown.includes('**'), `${locale}: markdown header missing`)
      assert.ok(resolved.trim().length > 0, `${locale}: empty timeout copy`)
      assert.ok(prompt.includes('Run shell command'), `${locale}: title missing`)
      assert.ok(prompt.includes('bash'), `${locale}: tool missing`)
      assert.ok(!prompt.includes('| ---'), `${locale}: markdown table leaked`)
      if (locale !== 'zh' && locale !== 'zh-hant') {
        assert.equal(prompt.includes('需要审批'), false, `${locale}: simplified Chinese header leaked`)
        assert.equal(prompt.includes('工具：'), false, `${locale}: simplified Chinese label leaked`)
      }
      if (!['zh', 'zh-hant', 'ja'].includes(locale)) {
        assert.equal(/[\u4e00-\u9fff]/.test(prompt), false, `${locale}: unexpected Chinese copy`)
        assert.equal(/[\u4e00-\u9fff]/.test(resolved), false, `${locale}: unexpected Chinese resolution`)
      }
      const buttons = approvalBridge.buildChannelApprovalButtons(req, locale)
      assert.deepEqual(buttons.map((b) => b.choice), ['once', 'session', 'always', 'deny'])
      for (const b of buttons) {
        assert.ok(b.label.length > 0 && b.label.length <= 10, `${locale}: label ${b.label} > 10`)
        assert.ok(b.visitedLabel.length > 0 && b.visitedLabel.length <= 10, `${locale}: visited ${b.visitedLabel} > 10`)
        assert.ok(Buffer.byteLength(b.callbackData, 'utf8') <= 64, `${locale}: callback data too long`)
        assert.ok(b.unsupportTips.trim().length > 0, `${locale}: unsupportTips missing`)
        const parsed = approvalBridge.parseApprovalCallbackData(b.callbackData)
        assert.equal(parsed?.choice, b.choice, `${locale}: callback choice mismatch`)
      }
    }
    const limited = approvalBridge.buildChannelApprovalButtons(
      sampleRequest({ requestId: 'req-limited', allowSession: false, allowPermanent: false }),
      'en',
    )
    assert.deepEqual(limited.map((b) => b.choice), ['once', 'deny'])
    assert.equal(limited[0].style, 'primary')
    assert.equal(limited[1].style, 'danger')
    assert.equal(limited[0].replyCommand, '1')
    assert.equal(limited[1].replyCommand, '0')
  })

  await check('C7b markdown prompt uses replyButtons in zh and en while plain prompt keeps replyPlain', () => {
    const req = sampleRequest({ requestId: 'req-markdown-copy' })
    const zhMd = approvalBridge.formatChannelApprovalMarkdown(req, 'zh')
    const enMd = approvalBridge.formatChannelApprovalMarkdown(req, 'en')
    assert.ok(zhMd.includes('请点击下方按钮，或回复：'), 'zh markdown missing replyButtons copy')
    assert.ok(!zhMd.split('\n').includes('请回复：'), 'zh markdown still uses replyPlain')
    assert.ok(enMd.includes('Tap a button below, or reply:'), 'en markdown missing replyButtons copy')
    assert.ok(!enMd.split('\n').includes('Reply with:'), 'en markdown still uses replyPlain')
    assert.ok(
      approvalBridge.formatChannelApprovalPrompt(req, 'zh').split('\n').includes('请回复：'),
      'zh plain prompt must keep replyPlain',
    )
    assert.ok(
      approvalBridge.formatChannelApprovalPrompt(req, 'en').split('\n').includes('Reply with:'),
      'en plain prompt must keep replyPlain',
    )
  })

  await check('C7c ja approval copy uses the Fatiao brand in footer and reminder', async () => {
    resetApproval()
    const req = sampleRequest({ requestId: 'req-ja-brand' })
    const prompt = approvalBridge.formatChannelApprovalPrompt(req, 'ja')
    const markdown = approvalBridge.formatChannelApprovalMarkdown(req, 'ja')
    for (const [label, text] of [['prompt', prompt], ['markdown', markdown]]) {
      assert.ok(text.includes('Fatiao デスクトップ'), `${label}: missing Fatiao brand`)
      assert.equal(text.includes('発条'), false, `${label}: stale 発条 brand leaked`)
    }

    const sid = 's-ja-reminder'
    const { promise, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      request,
    })
    const reminder = approvalBridge.tryHandleChannelApprovalReply({
      sessionId: sid,
      channel: 'qq',
      botId: 'acc1',
      peerKey: 'peer-1',
      text: 'これは何ですか',
      locale: 'ja',
    })
    assert.equal(reminder.handled, true)
    assert.equal(reminder.resolved, false)
    assert.ok(reminder.replyText.includes('Fatiao デスクトップ'), 'ja reminder: missing Fatiao brand')
    assert.equal(reminder.replyText.includes('発条'), false, 'ja reminder: stale 発条 brand leaked')
    approvalUi.respondToApproval({ requestId: request.requestId, choice: 'deny' })
    await promise
  })

  await check('C8 non-ASCII/long request ids map through short callback tokens', () => {
    const id = `请求-${'x'.repeat(80)}`
    const req = sampleRequest({ requestId: id })
    assert.ok(Buffer.byteLength(id, 'utf8') > 56)
    const first = approvalBridge.buildChannelApprovalButtons(req, 'en')
    const second = approvalBridge.buildChannelApprovalButtons(req, 'en')
    assert.equal(first[0].callbackData, second[0].callbackData, 'token must be stable for one request')
    assert.ok(Buffer.byteLength(first[0].callbackData, 'utf8') <= 64)
    const parsed = approvalBridge.parseApprovalCallbackData(first[0].callbackData)
    assert.equal(parsed?.choice, 'once')
    const res = approvalBridge.tryHandleChannelApprovalAction({
      sessionId: 'missing-session',
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'p1',
      callbackData: first[0].callbackData,
      locale: 'en',
    })
    assert.equal(res.handled, true)
    assert.equal(res.resolved, false)
    assert.equal(res.requestId, id)
    assert.ok(res.replyText.includes('expired'))
  })

  await check('C9 callback action resolves with metadata, enforces identity and reports stale clicks', async () => {
    resetApproval()
    const sid = 's-action-1'
    const { promise, requestId, request } = await openPendingApproval({ sessionId: sid })
    approvalBridge.registerChannelApproval({
      sessionId: sid,
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'chat:42',
      request,
    })
    const meta = { chatId: '42', messageThreadId: 0, messageId: 777, promptText: 'prompt' }
    approvalBridge.setChannelApprovalMessageMeta(requestId, meta)
    const buttons = approvalBridge.buildChannelApprovalButtons(request, 'en')
    const onceBtn = buttons.find((b) => b.choice === 'once')
    assert.ok(onceBtn)
    const wrong = approvalBridge.tryHandleChannelApprovalAction({
      sessionId: sid,
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'chat:43',
      callbackData: onceBtn.callbackData,
      locale: 'en',
    })
    assert.equal(wrong.handled, false)
    assert.equal(approvalUi.pendingApprovalCount(sid), 1)
    const res = approvalBridge.tryHandleChannelApprovalAction({
      sessionId: sid,
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'chat:42',
      callbackData: onceBtn.callbackData,
      locale: 'en',
    })
    assert.equal(res.handled, true)
    assert.equal(res.resolved, true)
    assert.equal(res.requestId, requestId)
    assert.equal(res.answeredViaAction, true)
    assert.ok(res.replyText.includes('Allowed'))
    assert.deepEqual(res.meta, meta)
    assert.equal((await promise).outcome, 'approved_once')
    assert.equal(
      approvalBridge.takeChannelApprovalMessageMeta(requestId),
      undefined,
      'callback action must consume the side-map metadata',
    )
    const cleared = approvalBridge.clearChannelApproval(requestId)
    assert.deepEqual(cleared, { answeredFromChannel: true, answeredViaAction: true, meta })
    const late = approvalBridge.tryHandleChannelApprovalAction({
      sessionId: sid,
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'chat:42',
      callbackData: onceBtn.callbackData,
      locale: 'en',
    })
    assert.equal(late.handled, true)
    assert.equal(late.resolved, false)
    assert.ok(late.replyText.includes('expired'))
  })

  await check('C10 side-map metadata survives entry clearing, is taken once, capped and reset', () => {
    resetApproval()
    const rid = 'req-meta-race'
    const req = sampleRequest({ requestId: rid })
    approvalBridge.registerChannelApproval({
      sessionId: 's-meta-race',
      channel: 'telegram',
      botId: 'b1',
      peerKey: 'p1',
      request: req,
    })
    assert.deepEqual(approvalBridge.clearChannelApproval(rid), { answeredFromChannel: false })
    const meta = { chatId: '42', messageId: 777 }
    approvalBridge.setChannelApprovalMessageMeta(rid, meta)
    meta.messageId = 0
    assert.deepEqual(
      approvalBridge.takeChannelApprovalMessageMeta(rid),
      { chatId: '42', messageId: 777 },
      'meta must survive clearChannelApproval and be copied on write',
    )
    assert.equal(approvalBridge.takeChannelApprovalMessageMeta(rid), undefined, 'take must consume')

    approvalBridge.setChannelApprovalMessageMeta('', { messageId: 1 })
    approvalBridge.setChannelApprovalMessageMeta('req-array-meta', [])
    assert.equal(approvalBridge.takeChannelApprovalMessageMeta('req-array-meta'), undefined)

    approvalBridge.__resetChannelApprovalBridgeForTest()
    for (let i = 0; i < 256; i++) {
      approvalBridge.setChannelApprovalMessageMeta(`cap-${i}`, { messageId: i })
    }
    approvalBridge.setChannelApprovalMessageMeta('cap-256', { messageId: 256 })
    assert.equal(approvalBridge.takeChannelApprovalMessageMeta('cap-0'), undefined, 'oldest meta must evict')
    assert.deepEqual(approvalBridge.takeChannelApprovalMessageMeta('cap-1'), { messageId: 1 })
    assert.deepEqual(approvalBridge.takeChannelApprovalMessageMeta('cap-256'), { messageId: 256 })

    approvalBridge.setChannelApprovalMessageMeta('req-reset', { messageId: 9 })
    approvalBridge.__resetChannelApprovalBridgeForTest()
    assert.equal(approvalBridge.takeChannelApprovalMessageMeta('req-reset'), undefined, 'reset must clear side map')
  })

  // ══════════════════════════════════════════════════════════════════════
  // D. agentBridge dispatch with real QQ hooks at progress 'off'
  // ══════════════════════════════════════════════════════════════════════
  await check('D1 approvalPrompt/approvalResolved dispatch at level off without tool progress', async () => {
    resetApproval()
    const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-bridge-chan-'))
    const dataDir = join(dataRoot, 'bots', 'channels', 'qq')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      join(dataRoot, 'bots', 'channels', 'config.json'),
      JSON.stringify({ enabled: false }),
      'utf8',
    )
    const sent = []
    const qqBot = { id: 'acc1', enabled: true, appId: 'qq-app', appSecret: 'qq-secret', maxFileMB: 10 }
    const sessionRecord = {
      sessionId: 'plugin_sess_bot_approval_off',
      botId: 'acc1',
      peerId: 'peer-1',
      scope: 'c2c',
      lastMsgId: 'msg-1',
      lastInboundAt: Date.now(),
    }
    const hooks = qqHooksModule.createHooks({
      channel: 'qq',
      dataDir,
      dataRoot,
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({ enabled: true, baseUrl: 'https://example.invalid' }),
      drain: async () => {},
      log: () => {},
      bots: {
        botsFileMtime: () => 1,
        readBots: () => [qqBot],
        findBot: (bots, id) => bots.find((b) => b.id === id) || null,
      },
      sessionmap: { readSession: () => sessionRecord },
      outbox: { enqueue: (_dir, entry) => (sent.push(entry), 1) },
      outbound: {
        sendText: async (arg) => (sent.push(arg), {}),
        sendMediaFile: async (arg) => (sent.push(arg), {}),
        isDeniedSendPath: () => false,
        passiveUsable: () => true,
      },
    })
    const staticChannels = {
      qq: {
        id: 'qq',
        label: { zh: 'QQ', en: 'QQ' },
        caps: { multiAccount: true },
        promptAppendix: qqHooksModule.CHANNEL_APPENDIX,
        createRuntime: () => ({
          start: async () => {},
          stop: async () => {},
          status: () => ({ enabled: false, bots: [] }),
          service: () => ({}),
          hooks,
          tools: {},
        }),
      },
    }
    try {
      await manager.initChannelManager({
        dataRoot,
        channelsDir: '',
        staticChannels,
        ports: {
          runAgent: async () => ({ ok: true }),
          cancelAgent: () => ({ ok: true }),
          ensureSession: (args) => ({ sessionId: args.sessionId }),
          setSessionTitle: () => ({ ok: true }),
        },
        log: () => {},
        warn: () => {},
      })
      await manager.setGatewayEnabled(false)
      const deps = manager.channelDeps()
      assert.equal(deps.progressLevelFor(), 'off', 'channel progress level must be off')
      const SID = sessionRecord.sessionId
      deps.rememberSession({
        sessionId: SID,
        roomKey: 'bot-a|qq|acc1|peer-1',
        agentId: 'bot-a',
        channel: 'qq',
        botId: 'acc1',
        peerKey: 'peer-1',
        chatId: 'chat-1',
        chatType: 'private',
        lastInboundAt: Date.now(),
      })
      const observer = bridge.createChannelRunObserver({ sessionId: SID, botId: 'bot-a', cwd: dataRoot })
      assert.equal(observer.active, true)
      await observer.onBeforeStart()

      const events = []
      const runId = 'channel-approval-run'
      const emitter = (e) => {
        events.push(e)
        observer.onEvent(e)
      }
      approvalUi.beginApprovalRunContext(SID, runId, emitter)
      const firstPromise = approvalUi.requestUserApproval({
        sessionId: SID,
        runId,
        toolName: 'bash',
        title: 'Run command',
        command: 'touch one.txt',
        description: 'selfcheck',
        allowSession: true,
        allowPermanent: true,
      })
      await tick()
      const firstReq = events.find((e) => e.kind === 'approval_request')
      assert.ok(firstReq?.approvalRequest?.requestId)
      assert.ok(
        await waitFor(() => sent.some((e) => typeof e.text === 'string' && e.text.includes('需要审批：Run command'))),
        'approval prompt was not sent to the channel',
      )

      // Tool progress stays silent at level off.
      observer.onEvent({
        sessionId: SID,
        runId,
        kind: 'tool_start',
        ts: 1,
        call: { toolCallId: 'tc1', name: 'bash', args: { command: 'ls' } },
      })
      observer.onEvent({
        sessionId: SID,
        runId,
        kind: 'tool_end',
        ts: 2,
        call: { toolCallId: 'tc1', name: 'bash' },
        ok: true,
        result: 'ok',
      })
      observer.onEvent({
        sessionId: SID,
        runId,
        kind: 'tool_end',
        ts: 3,
        call: { toolCallId: 'tc2', name: 'bash' },
        ok: false,
        message: '已被阻止：denied blocked',
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        sent.some((e) => typeof e.text === 'string' && /▸|✓|✗|已阻止/.test(e.text)),
        false,
        `progress leaked at level off: ${JSON.stringify(sent)}`,
      )

      // Desktop answer: receipt is sent once.
      approvalUi.respondToApproval({ requestId: firstReq.approvalRequest.requestId, choice: 'once' })
      const first = await firstPromise
      assert.equal(first.outcome, 'approved_once')
      assert.ok(
        await waitFor(() => sent.some((e) => e.text === '已在桌面端通过审批，继续执行。')),
        'desktop approval receipt missing',
      )
      const desktopReceipts = sent.filter((e) => e.text === '已在桌面端通过审批，继续执行。').length
      assert.equal(desktopReceipts, 1)

      // Channel answer: resolves the tool and suppresses the desktop receipt.
      const secondPromise = approvalUi.requestUserApproval({
        sessionId: SID,
        runId,
        toolName: 'bash',
        title: 'Second command',
        command: 'touch two.txt',
        description: 'selfcheck',
        allowSession: true,
        allowPermanent: true,
      })
      await tick()
      const secondReq = events.filter((e) => e.kind === 'approval_request').at(-1)
      assert.ok(secondReq?.approvalRequest?.requestId)
      assert.ok(
        await waitFor(() => sent.some((e) => typeof e.text === 'string' && e.text.includes('需要审批：Second command'))),
        'second approval prompt missing',
      )
      const channelAnswer = approvalBridge.tryHandleChannelApprovalReply({
        sessionId: SID,
        channel: 'qq',
        botId: 'acc1',
        peerKey: 'peer-1',
        text: '1',
      })
      assert.equal(channelAnswer.handled, true)
      assert.equal(channelAnswer.resolved, true)
      assert.equal((await secondPromise).outcome, 'approved_once')
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        sent.filter((e) => e.text === '已在桌面端通过审批，继续执行。').length,
        desktopReceipts,
        'channel answer must not emit the desktop receipt',
      )

      // Timeout: one timeout receipt.
      const timeoutPromise = approvalUi.requestUserApproval({
        sessionId: SID,
        runId,
        toolName: 'bash',
        title: 'Timeout command',
        command: 'touch three.txt',
        description: 'selfcheck',
        allowSession: false,
        allowPermanent: false,
        timeoutMs: 35,
      })
      const timeoutResult = await new Promise((resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error('approval timeout did not resolve')), 500)
        timeoutPromise.then(
          (result) => {
            clearTimeout(keepAlive)
            resolve(result)
          },
          (error) => {
            clearTimeout(keepAlive)
            reject(error)
          },
        )
      })
      assert.equal(timeoutResult.outcome, 'timeout')
      assert.ok(
        await waitFor(() => sent.some((e) => e.text === '审批已超时，已自动拒绝。')),
        'timeout receipt missing',
      )
      assert.equal(sent.filter((e) => e.text === '审批已超时，已自动拒绝。').length, 1)
      approvalUi.endApprovalRunContext(SID)
      await observer.onSettled()
    } finally {
      await manager.shutdownChannelManager()
      manager.__resetChannelManager()
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(ws, { recursive: true, force: true })
}

console.log(`\napprovalBridge: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
  process.exit(1)
}
