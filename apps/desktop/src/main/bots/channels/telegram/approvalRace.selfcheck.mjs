#!/usr/bin/env node
/**
 * telegram/approvalRace.selfcheck.mjs — run:
 *   node --import tsx apps/desktop/src/main/bots/channels/telegram/approvalRace.selfcheck.mjs
 *
 * Why this gate exists: Telegram can deliver two callback_query updates for the
 * same approval token concurrently (double tap / duplicate delivery). Both used
 * to resolve through the bridge and edit the card; the loser saw
 * { resolved: false, replyText: expired } and overwrote the winner's approved
 * copy with "This approval has expired." The winner's approval must survive:
 * only the callback that actually resolved may edit the message text, and a
 * late/duplicate click must never clobber it.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'fatiao-tg-approval-race-'))
process.env['FATIAO_DATA_ROOT'] = root

const approvalBridge = await import(pathToFileURL(join(HERE, '..', 'approvalBridge.ts')).href)
const approvalUi = await import(
  pathToFileURL(join(HERE, '..', '..', '..', 'agent', 'approvalUi.ts')).href
)
const { createInboundPipeline } = await import(pathToFileURL(join(HERE, 'inbound.js')).href)

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log(`ok - ${name}`)
  else {
    console.log(`FAIL - ${name}`)
    failed += 1
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const sessionId = 'tg-approval-race-session'
const request = { requestId: '' }
let approvalPromise = null

try {
  approvalUi.__resetApprovalUiForTest()
  approvalBridge.__resetChannelApprovalBridgeForTest()

  const events = []
  approvalUi.beginApprovalRunContext(sessionId, 'tg-approval-race-run', (event) => events.push(event))
  approvalPromise = approvalUi.requestUserApproval({
    sessionId,
    toolName: 'bash',
    title: 'Run command',
    command: 'touch a.txt',
    description: 'selfcheck',
    allowSession: true,
    allowPermanent: true,
    timeoutMs: 5_000,
  })
  await sleep(0)
  const requestEvent = events.find((event) => event.kind === 'approval_request')
  assert.ok(requestEvent?.approvalRequest?.requestId, 'approval_request event missing')
  request.requestId = requestEvent.approvalRequest.requestId

  approvalBridge.registerChannelApproval({
    sessionId,
    channel: 'telegram',
    botId: 'b1',
    peerKey: 'chat:42',
    request: requestEvent.approvalRequest,
  })
  const buttons = approvalBridge.buildChannelApprovalButtons(
    requestEvent.approvalRequest,
    'en',
  )
  const onceButton = buttons.find((button) => button.choice === 'once')
  assert.ok(onceButton, 'once button missing')

  const calls = { answer: [], editText: [], editMarkup: [], send: [], actions: [] }
  const pipeline = createInboundPipeline({
    channel: 'telegram',
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.telegram.org' }),
    dataDir: root,
    resolveAgentForBot: () => ({ id: 'agent-1' }),
    roomKeyFor: (agentId, channel, botId, peerKey) => `${agentId}|${channel}|${botId}|${peerKey}`,
    sessionIdFor: () => sessionId,
    rememberSessionId: () => {},
    rememberSession: () => {},
    sessionContext: () => null,
    ensureSession: async () => ({}),
    runAgent: async () => ({ ok: true }),
    listBots: () => [],
    allowedUser: () => true,
    patchBotRuntime: () => {},
    startTyping: () => () => {},
    runSerialized: async (_sessionId, fn) => fn(),
    chainPerPeer: async (_key, fn) => fn(),
    sendText: async (arg) => calls.send.push(arg),
    handleCommand: async () => false,
    handleApprovalAction: (args) => {
      const result = approvalBridge.tryHandleChannelApprovalAction({ ...args, locale: 'en' })
      calls.actions.push(result)
      return result
    },
    answerCallbackQuery: async (arg) => {
      calls.answer.push(arg)
      await sleep(0)
    },
    editMessageText: async (arg) => {
      calls.editText.push(arg)
      await sleep(5)
    },
    editMessageReplyMarkup: async (arg) => {
      calls.editMarkup.push(arg)
    },
    warn: () => {},
  })

  const runner = {}
  const bot = {
    id: 'b1',
    dmPolicy: 'open',
    secret: { token: 'tok' },
    groupPolicy: 'off',
    chunkChars: 500,
    chunkDelayMs: 0,
  }
  const makeUpdate = (updateId, callbackId) => ({
    update_id: updateId,
    callback_query: {
      id: callbackId,
      from: { id: 99, username: 'u' },
      data: onceButton.callbackData,
      message: {
        message_id: 55,
        text: 'approval prompt',
        chat: { id: 42, type: 'private' },
      },
    },
  })

  await Promise.all([
    pipeline.dispatchUpdate(runner, bot, makeUpdate(1, 'cb-1')),
    pipeline.dispatchUpdate(runner, bot, makeUpdate(2, 'cb-2')),
  ])

  const resolution = await approvalPromise
  check('the approval resolves exactly once as approved_once', resolution?.outcome === 'approved_once')
  check('both concurrent callbacks are answered', calls.answer.length === 2)
  check(
    'both answers carry a localized toast (approved + expired)',
    calls.answer.some((arg) => String(arg.text).includes('Allowed for this time')) &&
      calls.answer.some((arg) => String(arg.text).includes('expired')),
  )
  check(
    'exactly one bridge action newly resolved; the duplicate is expired',
    calls.actions.filter((action) => action.resolved === true && action.outcome === 'resolved').length === 1 &&
      calls.actions.filter((action) => action.resolved === false && action.expired === true).length === 1,
  )
  check('editMessageText is called exactly once for the winning resolution', calls.editText.length === 1)
  check(
    'the edited card shows the approved copy and never the expired copy',
    String(calls.editText[0]?.text || '').includes('Allowed for this time') &&
      !String(calls.editText[0]?.text || '').includes('expired'),
  )
  check(
    'the edited card clears the approval keyboard',
    JSON.stringify(calls.editText[0]?.replyMarkup) === JSON.stringify({ inline_keyboard: [] }),
  )

  // A delayed duplicate arriving after the winner settled must still be
  // answered, but must not rewrite the card text either.
  await pipeline.dispatchUpdate(runner, bot, makeUpdate(3, 'cb-3'))
  check('a late duplicate is still answered', calls.answer.length === 3)
  check(
    'a late duplicate never calls editMessageText with the expired notice',
    calls.editText.length === 1 && !String(calls.editText[0]?.text || '').includes('expired'),
  )
} finally {
  try {
    if (request.requestId) {
      approvalUi.respondToApproval({ requestId: request.requestId, choice: 'deny' })
    }
  } catch {
    /* already resolved */
  }
  try {
    approvalUi.endApprovalRunContext(sessionId)
  } catch {
    /* ignore */
  }
  approvalBridge.__resetChannelApprovalBridgeForTest()
  rmSync(root, { recursive: true, force: true })
}

console.log(
  failed === 0
    ? `\nPASS: ${checks} assertions — concurrent Telegram approvals keep the winning card copy.`
    : `\nFAIL: ${failed} of ${checks} invariant(s) broken.`,
)
process.exit(failed === 0 ? 0 : 1)
