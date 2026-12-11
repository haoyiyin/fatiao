#!/usr/bin/env node
// messageReactions selfcheck — run:
//   node --import tsx apps/desktop/src/main/agent/messageReactions.selfcheck.mjs
//
// WHY: Issue #8 adds the Agent -> User half of tapbacks. This gate drives the
// REAL applyAgentReaction against a real temp data root (session index,
// ui-events.jsonl, projection) with an injected transcript resolver + delivery,
// so persistence, replacement, retraction and the no-window path cannot rot.
// It also pins the registry/tool/approval wiring and the agentIpc silent-hold
// contract, including negative mutation controls for the source readers.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-reactions-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot

const store = await import('../session/store.ts')
const uiEvents = await import('../session/uiEvents.ts')
const reactions = await import('./messageReactions.ts')
const toolModule = await import('../tools/chatReactionTools.ts')
const registry = await import('../tools/registry.ts')
const { toApiToolName, fromApiToolName } = await import('./piToolNames.ts')
const { allBridgedRegistryNames } = await import('./bridgePolicy.ts')
const { SAFE_READ_TOOLS } = await import('./toolApproval.ts')
const { withAgentSessionId, setCurrentAgentSessionId } = await import('./runContext.ts')
const { projectSessionView } = await import('@fatiao/shared')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.error(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const SESSION_ID = 'sess-reaction-1'
const ENTRY_ID = 'entry-user-1'
const TRANSCRIPT = [
  { id: ENTRY_ID, entryId: ENTRY_ID, role: 'user', content: 'hello agent' },
  { id: 'entry-agent-1', entryId: 'entry-agent-1', role: 'assistant', content: 'hello user' },
]
const transcriptRows = () => TRANSCRIPT.map((row) => ({ ...row }))
const currentEvents = () => uiEvents.readUiEvents(SESSION_ID).events
const project = () => projectSessionView({ transcript: transcriptRows(), uiEvents: currentEvents() })

try {
  store.setSessionsDataRoot(dataRoot)
  const ensured = store.ensureSessionDir(SESSION_ID, 'reaction probe')
  check('real session index entry exists for the probe', ensured.sessionId === SESSION_ID)

  reactions.setMessageReactionAckTimeout(500)
  reactions.setTranscriptUserEntriesResolver(() => [
    { id: ENTRY_ID, entryId: ENTRY_ID, role: 'user', content: 'hello agent' },
  ])

  const broadcasts = []
  let delivered = 1
  reactions.setMessageReactionDelivery((payload) => {
    broadcasts.push(payload)
    assert.equal(payload.actor, 'agent')
    if (delivered > 0) {
      assert.equal(
        reactions.resolveMessageReactionAck(payload.ackId, { applied: true, messageId: payload.entryId }),
        true,
        'the ack id must resolve a pending waiter',
      )
    }
    return delivered
  })

  // ── 1. react: persist + broadcast + ack + reload projection ──────────────
  {
    const r = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '👍' })
    check('react returns ok', r.ok === true, JSON.stringify(r))
    check('react is not a retraction', r.ok && r.reacted === true && r.retracted === false)
    check('react persisted to ui-events.jsonl', r.ok && r.persisted === true)
    check('react waited for and received the renderer ack', r.ok && r.applied === true)
    check('react targets the resolved user entry', r.ok && r.targetMessageId === ENTRY_ID, JSON.stringify(r))
    check('the broadcast uses the message:reaction channel', reactions.MESSAGE_REACTION_CHANNEL === 'message:reaction')
    const event = currentEvents().at(-1)
    check('the disk patch is the agent actor slot', event?.d?.reactions?.agent?.emoji === '👍', JSON.stringify(event))
    check('the disk patch carries the durable entry id', event?.d?.__entryId === ENTRY_ID, JSON.stringify(event))
    const projected = project()
    check('projection restores reactions.agent.emoji', projected.messages[0]?.reactions?.agent?.emoji === '👍', JSON.stringify(projected.messages[0]))
    check('projection never resurrects a user slot', projected.messages[0]?.reactions?.user === undefined)
    check('the broadcast names the target entry', broadcasts.at(-1)?.entryId === ENTRY_ID, JSON.stringify(broadcasts.at(-1)))
    const payload = broadcasts.at(-1)
    check(
      'an implicit target omits messageId (renderer joins by entryId/messagesBack)',
      payload?.messageId === undefined,
      JSON.stringify(payload),
    )
    check('an implicit target carries the resolved transcript entryId', payload?.entryId === ENTRY_ID, JSON.stringify(payload))
    check('an implicit target carries messagesBack 0', payload?.messagesBack === 0, JSON.stringify(payload))
  }

  // ── 1b. explicit messageId is exact; implicit offsets are forwarded ─────
  {
    const offset = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '🌟', messagesBack: 1 })
    check('an offset call returns ok', offset.ok === true, JSON.stringify(offset))
    check(
      'an implicit target forwards the passed messagesBack offset',
      broadcasts.at(-1)?.messagesBack === 1,
      JSON.stringify(broadcasts.at(-1)),
    )
    check(
      'an offset with no matching user turn still omits entryId',
      broadcasts.at(-1)?.entryId === undefined,
      JSON.stringify(broadcasts.at(-1)),
    )

    const explicit = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '🌟', messageId: ENTRY_ID })
    check('explicit messageId returns ok', explicit.ok === true, JSON.stringify(explicit))
    const payload = broadcasts.at(-1)
    check('explicit messageId is preserved on the broadcast', payload?.messageId === ENTRY_ID, JSON.stringify(payload))
    check('explicit messageId omits messagesBack', payload?.messagesBack === undefined, JSON.stringify(payload))
    check('explicit messageId still carries the resolved entryId', payload?.entryId === ENTRY_ID, JSON.stringify(payload))
  }

  // ── 2. replace + retract ────────────────────────────────────────────────
  {
    const replaced = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '❤️' })
    check('replace returns ok', replaced.ok === true)
    const projected = project()
    check('replace updates the projected emoji cleanly', projected.messages[0]?.reactions?.agent?.emoji === '❤️', JSON.stringify(projected.messages[0]))
    check('replace leaves exactly one agent slot', Object.keys(projected.messages[0]?.reactions ?? {}).length === 1)

    const retracted = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '' })
    check('retraction returns reacted:false / retracted:true', retracted.ok && retracted.reacted === false && retracted.retracted === true)
    const retractPatch = currentEvents().at(-1)?.d?.reactions
    check('retraction persists an explicit agent:null patch', retractPatch?.agent === null, JSON.stringify(retractPatch))
    const after = project()
    check('reload clears reactions.agent after retraction', after.messages[0]?.reactions?.agent === undefined, JSON.stringify(after.messages[0]))
  }

  // ── 3. invalid input fails closed ───────────────────────────────────────
  {
    for (const [label, emoji] of [
      ['control character', 'a\nb'],
      ['over-long', 'x'.repeat(17)],
    ]) {
      const r = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji })
      check(`invalid emoji fails closed (${label})`, r.ok === false && /emoji/i.test(r.message), JSON.stringify(r))
    }
    const badSession = await reactions.applyAgentReaction({ sessionId: '../bad', emoji: '👍' })
    check('invalid session id fails closed', badSession.ok === false && /session/i.test(badSession.message), JSON.stringify(badSession))
    const badBack = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '👍', messagesBack: 21 })
    check('out-of-range messagesBack fails closed', badBack.ok === false, JSON.stringify(badBack))
  }

  // ── 4. zero windows: still durable, honestly "not applied" ───────────────
  {
    delivered = 0
    const r = await reactions.applyAgentReaction({ sessionId: SESSION_ID, emoji: '🎉' })
    check('zero windows returns ok/applied:false', r.ok === true && r.applied === false, JSON.stringify(r))
    check('zero windows reports reason:no-window', r.ok && r.reason === 'no-window', JSON.stringify(r))
    check('zero windows still persisted the reaction', r.ok && r.persisted === true, JSON.stringify(r))
    check('zero windows writes the agent slot to disk', currentEvents().at(-1)?.d?.reactions?.agent?.emoji === '🎉')
    delivered = 1
  }

  // ── 4b. defaultDelivery only broadcasts to this app's own windows ────────
  {
    check('app-window filter accepts file: renderers', reactions.isAppWindowUrl('file:///app/renderer/index.html'))
    check('app-window filter accepts app: renderers', reactions.isAppWindowUrl('app://fatiao/index.html'))
    check('app-window filter accepts the dev server on localhost', reactions.isAppWindowUrl('http://localhost:5173/'))
    check('app-window filter accepts the dev server on 127.0.0.1', reactions.isAppWindowUrl('http://127.0.0.1:5173/'))
    check('app-window filter skips an external browser probe', !reactions.isAppWindowUrl('https://example.com/probe'))
    check('app-window filter skips a lookalike http host', !reactions.isAppWindowUrl('http://localhost.evil.example/probe'))
    check('app-window filter skips a blank / non-string URL', !reactions.isAppWindowUrl('') && !reactions.isAppWindowUrl(undefined))
  }

  // ── 5. chat.react tool registration / mapping / approval ────────────────
  {
    toolModule.registerChatReactionTools()
    toolModule.registerChatReactionTools() // idempotent
    const defs = registry.listToolDefs().filter((d) => d.name === 'chat.react')
    check('registerChatReactionTools is idempotent (one def)', defs.length === 1, String(defs.length))
    check('CHAT_REACTION_TOOL_NAMES names chat.react', toolModule.CHAT_REACTION_TOOL_NAMES.includes('chat.react'))
    check('toApiToolName maps chat.react -> chat_react', toApiToolName('chat.react') === 'chat_react')
    check('fromApiToolName maps chat_react -> chat.react', fromApiToolName('chat_react') === 'chat.react')
    check('allBridgedRegistryNames includes chat.react', allBridgedRegistryNames(dataRoot).includes('chat.react'))
    check('SAFE_READ_TOOLS contains chat_react', SAFE_READ_TOOLS.has('chat_react'))

    const inside = await withAgentSessionId(SESSION_ID, () =>
      registry.invokeTool('chat.react', { emoji: '👏' }),
    )
    check('invoking chat.react inside a run context succeeds', inside.ok === true, JSON.stringify(inside))
    check('the tool returns the reaction result', inside.ok === true && inside.value?.ok === true, JSON.stringify(inside))

    setCurrentAgentSessionId(null)
    const outside = await registry.invokeTool('chat.react', { emoji: '👏' })
    check(
      'invoking chat.react without a session fails cleanly',
      outside.ok === false && outside.message === 'No active chat session context',
      JSON.stringify(outside),
    )
  }

  // ── 6. agentIpc wiring + negative mutation controls ─────────────────────
  {
    const src = readFileSync(join(here, '..', 'agentIpc.ts'), 'utf8')
    const indexSrc = readFileSync(join(here, '..', 'index.ts'), 'utf8')

    const hasSilentHold = (s) =>
      s.includes("const REACTION_CALLER_SLUG = 'chat-reaction'") &&
      /const holdSilentReply = callerSlug === PROACTIVE_CALLER_SLUG \|\| callerSlug === REACTION_CALLER_SLUG/.test(s) &&
      s.includes('const heldThinking: AgentEvent[] = []') &&
      /callerSlug === REACTION_CALLER_SLUG && event\.kind === 'assistant_thinking'/.test(s) &&
      s.includes('heldThinking.push(event)')
    check('agentIpc defines the reaction caller slug + silent hold + thinking buffer', hasSilentHold(src))
    check(
      'negative control: removing REACTION_CALLER_SLUG reds the silent-hold reader',
      hasSilentHold(src.replaceAll('REACTION_CALLER_SLUG', 'MUTATED_CALLER_SLUG')) === false,
    )
    check(
      'negative control: removing the thinking buffer reds the silent-hold reader',
      hasSilentHold(src.replace('const heldThinking: AgentEvent[] = []', '')) === false,
    )

    const handlerBlock = (source, channel) => {
      const start = source.indexOf(`ipcMain.handle('${channel}'`)
      if (start === -1) return ''
      const next = source.indexOf("\n  ipcMain.handle('", start + 10)
      return source.slice(start, next === -1 ? undefined : next)
    }
    const ackBlock = handlerBlock(src, 'message:reaction:ack')
    check('message:reaction:ack is registered', ackBlock.length > 0)
    check('message:reaction:ack is sender-gated', ackBlock.includes('isTrustedSender('))
    check('message:reaction:ack resolves through resolveMessageReactionAck', ackBlock.includes('resolveMessageReactionAck(p.id, p)'))

    const reactBlock = handlerBlock(src, 'agent:reactToMessage')
    check('agent:reactToMessage is registered', reactBlock.length > 0)
    check('agent:reactToMessage is sender-gated', reactBlock.includes('isTrustedSender('))
    for (const token of ['sessionId:', 'messageId:', 'entryId:', 'emoji:', 'messagePreview:', 'modelOverride:', 'permissionMode:', 'botId:']) {
      check(`agent:reactToMessage validates ${token.slice(0, -1)}`, reactBlock.includes(token))
    }
    check('agent:reactToMessage normalizes the emoji', reactBlock.includes('normalizeReactionEmoji(emoji)'))
    check('agent:reactToMessage persists the user slot best-effort', reactBlock.includes('buildReactionUiPatch(') && reactBlock.includes("'user'"))

    const retractionBeforeSubmit = (block) => {
      const guard = block.indexOf("if (normalized === '')")
      const submit = block.indexOf('const res = await submitGoal(')
      return guard >= 0 && submit > guard && block.slice(guard, submit).includes('triggered: false')
    }
    check('retraction returns triggered:false BEFORE submitGoal', retractionBeforeSubmit(reactBlock))
    check(
      'negative control: disabling the retraction guard reds the reader',
      retractionBeforeSubmit(reactBlock.replace("if (normalized === '')", 'if (false)')) === false,
    )
    check('non-empty reactions start a hidden, unattended reaction run', /REACTION_CALLER_SLUG,\s*true,\s*true,\s*botId/s.test(reactBlock))

    check(
      'agent:reactToMessage rejects path-like session ids',
      reactBlock.includes("parsed.data.sessionId.includes('..')") &&
        reactBlock.includes('/[/\\\\]/.test(parsed.data.sessionId)') &&
        reactBlock.includes("message: 'Invalid session id'"),
    )
    check(
      'agent:reactToMessage skips the duplicate host append when alreadyPersisted',
      reactBlock.includes('alreadyPersisted: z.boolean().optional()') &&
        reactBlock.includes('entryId && alreadyPersisted !== true'),
    )

    const unconfiguredGuardBeforeSubmit = (block) => {
      const guard = block.indexOf('const hasAuth =')
      const submit = block.indexOf('const res = await submitGoal(')
      if (guard === -1 || submit === -1 || submit < guard) return false
      const slice = block.slice(guard, submit)
      return (
        slice.includes('providerHasPiAuth(modelOverride.providerId)') &&
        slice.includes('await hasConfiguredPiAuth()') &&
        slice.includes('triggered: false') &&
        slice.includes("reason: 'no-credentials'")
      )
    }
    check(
      'agent:reactToMessage guards unconfigured models before submitGoal',
      unconfiguredGuardBeforeSubmit(reactBlock),
    )
    check(
      'negative control: removing the unconfigured-model guard reds the reader',
      unconfiguredGuardBeforeSubmit(reactBlock.replace('const hasAuth =', 'const mutatedAuth =')) === false,
    )
    check(
      'negative control: dropping the no-credentials reason reds the reader',
      unconfiguredGuardBeforeSubmit(reactBlock.replace("reason: 'no-credentials'", '')) === false,
    )
    check(
      'negative control: removing await from hasConfiguredPiAuth() reds the reader',
      unconfiguredGuardBeforeSubmit(reactBlock.replace('await hasConfiguredPiAuth()', 'hasConfiguredPiAuth()')) ===
        false,
    )

    check('src/main/index.ts calls registerChatReactionTools()', /registerChatReactionTools\s*\(\s*\)/.test(indexSrc))
  }
} finally {
  reactions.setMessageReactionDelivery(null)
  reactions.setTranscriptUserEntriesResolver(null)
  setCurrentAgentSessionId(null)
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* best-effort temp cleanup */
  }
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
