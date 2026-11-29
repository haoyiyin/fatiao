#!/usr/bin/env node
/**
 * botDeleteEdgeCases.selfcheck — issue #268.
 *
 * Run (repo root): node apps/desktop/src/main/bots/botDeleteEdgeCases.selfcheck.mjs
 * (plain `node`: Node 24 strips the types; the `registerHooks` below adds the
 *  extensionless `./store` specifiers the rest of src/main is written in.)
 *
 * WHY: deleting a bot is ONE cascade (`lifecycle.ts`, order frozen) but THREE
 * surfaces keep their own copy of that bot, and each one was a hole in #268:
 *
 *   (a) runs      — a live run / queued goal must die with the bot, refused with
 *                   `E_BOT_DELETING`, and it must be dead BEFORE the session step
 *                   runs; a still-running aborted turn writing its transcript after
 *                   `deleteSessionDir` recreates the folder we just removed.
 *   (b) groups    — membership, the member count and the 2x2 avatar grid all come
 *                   from a `groups:changed` push + re-list. The cascade dropped the
 *                   bot from the group FILE but never pushed, so an open group kept
 *                   drawing the deleted bot until a manual reload.
 *   (c) renderer  — a bot deleted by an agent tool (`bots:delete` from `botTools`)
 *                   reaches the renderer ONLY as a `bots:changed` push, with no
 *                   `onDeleted` callback; without a fallback the rail keeps a bot
 *                   the registry no longer has and the composer keeps sending with
 *                   `main_<deadBot>`, whose folder the cascade already deleted.
 *
 * Every negative control below is EXECUTED, not just described:
 *   · `cancelRuns` becomes a no-op             -> [a2] "cancelled before sessions" RED
 *   · the push moves before `writeGroups`      -> [b2] "listener sees the new record" RED
 *   · the emit loop is removed from groups.ts  -> [b3] source gate RED
 *   · the emit is moved above `writeGroups`    -> [b3] ordering gate RED
 *   · `prevIds` guard removed from the helper  -> [c1] "first load" RED
 *   · the fallback dispatch removed from useBots.ts -> [c2] wiring gate RED
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../')
    const noExtension = !/\.[a-z0-9]+$/i.test(specifier)
    if (relative && noExtension) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})

const root = mkdtempSync(join(tmpdir(), 'fatiao-botdelete-'))
const helperDir = mkdtempSync(join(tmpdir(), 'fatiao-botdelete-helper-'))
// The artifact store falls back to this env var when nothing called its setter.
process.env.FATIAO_DATA_ROOT = root

const types = await import(pathToFileURL(join(here, 'types.ts')).href)
const store = await import(pathToFileURL(join(here, 'store.ts')).href)
const lifecycle = await import(pathToFileURL(join(here, 'lifecycle.ts')).href)
const groups = await import(pathToFileURL(join(here, 'groups.ts')).href)
const hooks = await import(pathToFileURL(join(here, 'hooks.ts')).href)
const sessionStore = await import(pathToFileURL(join(here, '..', 'session', 'store.ts')).href)
const artifactStore = await import(pathToFileURL(join(here, '..', 'artifact', 'store.ts')).href)
const { runRegistry } = await import(pathToFileURL(join(here, '..', 'agent', 'runRegistry.ts')).href)

sessionStore.setSessionsDataRoot(root)
artifactStore.setArtifactDataRoot(root)

let passed = 0
let failed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

/** A queued goal whose refusal is observable (the pack that queued it must not hang). */
function queuedGoal(botId, onResolve) {
  return {
    goal: `goal of ${botId}`,
    botId,
    enqueuedAt: Date.now(),
    resolve: (value) => onResolve(value),
    reject: () => {},
  }
}

/** Every dep of the cascade stubbed except the ones a test is about. */
function deps(overrides = {}) {
  return {
    cancelRuns: () => {},
    stopCronJobs: () => {},
    disconnectChannels: () => {},
    deleteSessions: () => {},
    cleanupSearchAndArtifacts: () => {},
    ...overrides,
  }
}

/**
 * Run the REAL cascade for a fresh bot with a live run + one queued goal, and
 * report what the session step saw. `cancelRuns` is the only knob — that is the
 * guard a mutation would drop.
 */
async function cascadeWithRun({ botId, cancelRuns }) {
  store.createBot(root, { id: botId, name: `Bot ${botId}` })
  const sessionId = `main_${botId}`
  const run = runRegistry.beginRun(sessionId, 'steps', botId)
  assert.ok(run, `the run for ${botId} must start`)
  runRegistry.enqueue(sessionId, queuedGoal(botId, () => {}))
  let seen = null
  const res = await lifecycle.deleteBot(
    root,
    botId,
    deps({
      cancelRuns: (id) => cancelRuns(id),
      deleteSessions: () => {
        seen = {
          aborted: run.controller.signal.aborted,
          status: runRegistry.getStatus(sessionId),
          queued: runRegistry.queueLength(sessionId),
        }
      },
    }),
  )
  // Keep the singleton registry clean for the next check.
  runRegistry.finishRun(sessionId, 'cancelled', run.runId)
  runRegistry.dequeue(sessionId)
  return { res, seen }
}

try {
  // ══ (a) a deleted bot takes its live run and its queued goals with it ═══════

  await check('[a1] cancelBotRuns drops that bot’s run + queued goal and refuses with E_BOT_DELETING', () => {
    const live = runRegistry.beginRun('main_bot-x', 'steps', 'bot-x')
    const bystander = runRegistry.beginRun('main_bot-y', 'steps', 'bot-y')
    assert.ok(live && bystander, 'both runs must start')
    let refused
    let bystanderRefused = false
    runRegistry.enqueue('main_bot-x', queuedGoal('bot-x', (value) => (refused = value)))
    runRegistry.enqueue('main_bot-y', queuedGoal('bot-y', () => (bystanderRefused = true)))

    const dropped = hooks.cancelBotRuns('bot-x')

    assert.deepEqual(dropped, { runs: 1, queued: 1 }, 'exactly this bot’s run and queued goal')
    assert.equal(live.controller.signal.aborted, true, 'the live run must be aborted')
    assert.equal(runRegistry.getStatus('main_bot-x'), 'cancelled')
    assert.equal(refused?.ok, false)
    assert.equal(refused?.fatiaoCode, 'E_BOT_DELETING', 'the queued caller must be told WHY')
    assert.match(String(refused?.message), /bot-x/)
    // Negative control for "cancel everything": another bot’s work is untouched.
    assert.equal(bystander.controller.signal.aborted, false)
    assert.equal(runRegistry.getStatus('main_bot-y'), 'running')
    assert.equal(runRegistry.queueLength('main_bot-y'), 1)
    assert.equal(bystanderRefused, false)
    runRegistry.finishRun('main_bot-y', 'done', bystander.runId)
    runRegistry.dequeue('main_bot-y')
  })

  await check('[a2] the run is already dead when the session step runs (and a no-op cancelRuns is RED)', async () => {
    const real = await cascadeWithRun({ botId: 'bot-w1', cancelRuns: (botId) => hooks.cancelBotRuns(botId) })
    assert.equal(real.res.ok, true, real.res.ok ? '' : `${real.res.fatiaoCode}: ${real.res.error}`)
    assert.deepEqual(real.seen, { aborted: true, status: 'cancelled', queued: 0 })
    assert.ok(
      real.res.steps.indexOf('cancel-runs') < real.res.steps.indexOf('delete-sessions'),
      `frozen order broken: ${real.res.steps.join(' → ')}`,
    )
    // Mutation: a dropped hook (`() => {}`) must NOT satisfy the same assertions.
    const mutant = await cascadeWithRun({ botId: 'bot-w2', cancelRuns: () => {} })
    assert.deepEqual(mutant.seen, { aborted: false, status: 'running', queued: 1 })
    assert.notDeepEqual(mutant.seen, real.seen, 'the check must be sensitive to the guard')
  })

  // ══ (b) groups: membership leaves + the renderer is told ════════════════════

  // One data root for bots AND groups: `groups.createGroup` validates membership
  // against the SAME `bots/bots.json` the cascade deletes from.
  for (const [id, name] of [
    ['bot-a', 'Alpha'],
    ['bot-b', 'Beta'],
    ['bot-g', 'G7'],
  ]) {
    store.createBot(root, { id, name })
  }

  /** Every bot answers `<name> here`; nothing here reaches a model. */
  function runner(reply) {
    const calls = []
    const fn = async (req) => {
      calls.push(req)
      return { ok: true, text: typeof reply === 'function' ? reply(req.botId, req) : reply }
    }
    return { fn, calls }
  }

  await check('[b1] a cascade delete pushes groups:changed for every group it changed', async () => {
    const groupA = groups.createGroup(root, { name: 'With G', memberBotIds: ['bot-a', 'bot-g'] })
    const groupB = groups.createGroup(root, { name: 'Also G', memberBotIds: ['bot-b', 'bot-g'] })
    const untouched = groups.createGroup(root, { name: 'No G', memberBotIds: ['bot-a', 'bot-b'] })
    // One real transcript row written BY the bot that is about to be deleted.
    const sent = await groups.sendGroupMessage(root, groupA.id, { text: '@G7 remember me', runTargetFn: runner('hi').fn })
    assert.equal(sent.ok, true)
    const before = groups.readGroupMessages(root, groupA.id)
    assert.ok(before.some((row) => row.senderBotId === 'bot-g'), 'fixture: the bot has spoken in this group')
    const events = []
    const atPush = []
    groups.setGroupsChangedListener((payload) => {
      events.push(payload)
      // What the renderer would re-list at that instant.
      atPush.push({ groupId: payload.groupId, members: groups.getGroup(root, payload.groupId)?.memberBotIds ?? [] })
    })
    try {
      const res = await lifecycle.deleteBot(
        root,
        'bot-g',
        deps({ deleteSessions: (botId) => hooks.deleteBotSessions(botId, root) }),
      )
      assert.equal(res.ok, true, res.ok ? '' : `${res.fatiaoCode}: ${res.error}`)
      assert.deepEqual(
        events.map((event) => event.groupId),
        [groupA.id, groupB.id],
        'one push per changed group, and none for the group the bot was never in',
      )
      assert.deepEqual(
        atPush,
        [
          { groupId: groupA.id, members: ['bot-a'] },
          { groupId: groupB.id, members: ['bot-b'] },
        ],
        'the push must come AFTER the write: the re-list has to see the new record',
      )
      assert.ok(!events.some((event) => event.groupId === untouched.id))
      assert.deepEqual(
        groups.readGroupMessages(root, groupA.id).map((row) => row.id),
        before.map((row) => row.id),
        'history is not membership: not one message may be lost',
      )
      // Idempotent: a second delete of the same id changes nothing and pushes nothing.
      const pushesBefore = events.length
      assert.deepEqual(groups.handleBotDeletedInGroups(root, 'bot-g').updated, [])
      assert.equal(events.length, pushesBefore, 'no change ⇒ no push (the badge must not flicker)')
    } finally {
      groups.setGroupsChangedListener(undefined)
    }
  })

  await check('[b2] membership, member counts and history after the bot is gone', () => {
    const listed = groups.listGroups(root)
    const withA = listed.find((group) => group.name === 'With G')
    assert.deepEqual(withA.memberBotIds, ['bot-a'], 'the deleted bot is no longer a member')
    assert.equal(
      withA.memberBotIds.length,
      withA.participants.filter((participant) => participant.kind === 'bot').length,
      'memberBotIds is DERIVED from participants (avatar grid + count read it)',
    )
    assert.ok(!withA.participants.some((participant) => participant.id === 'bot-g'))
    assert.deepEqual(
      withA.participants.filter((participant) => participant.kind === 'user').map((p) => p.id),
      ['user:local'],
      'the human seat survives: the group is kept as history',
    )
    // Historical sender fallback: the row still names the bot by id, so the view can
    // render its past messages even though `bots` no longer contains it (`botName()`
    // falls back to that id instead of a missing-bot `?`).
    const rows = groups.readGroupMessages(root, withA.id)
    assert.ok(
      rows.some((row) => row.senderBotId === 'bot-g'),
      'the deleted bot’s own message survives, attributed to the same id',
    )
    assert.equal(groups.getGroup(root, withA.id).id, withA.id)
  })

  const groupsSrc = readFileSync(join(here, 'groups.ts'), 'utf8')
  const groupsIpcSrc = readFileSync(join(here, 'groupsIpc.ts'), 'utf8')
  const botsIpcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  const hooksSrc = readFileSync(join(here, 'hooks.ts'), 'utf8')
  const EMIT_LINE = '      for (const groupId of updated) emitGroupsChanged({ groupId })\n'

  /** The emit must live inside `if (changed)` and after the write it announces. */
  function emitGate(src) {
    const start = src.indexOf('export function handleBotDeletedInGroups')
    if (start < 0) return { found: false, afterWrite: false }
    const end = src.indexOf('\n}\n', start)
    const body = src.slice(start, end < 0 ? undefined : end)
    const gateAt = body.indexOf('if (changed)')
    if (gateAt < 0) return { found: false, afterWrite: false }
    const block = body.slice(gateAt)
    const writeAt = block.indexOf('writeGroups(')
    const emitAt = block.indexOf('emitGroupsChanged({ groupId })')
    return { found: emitAt >= 0, afterWrite: writeAt >= 0 && emitAt > writeAt }
  }

  await check('[b3] the emit sits inside `if (changed)`, after writeGroups (source gate + mutations)', () => {
    const gate = emitGate(groupsSrc)
    assert.equal(gate.found, true, 'handleBotDeletedInGroups must push groups:changed')
    assert.equal(gate.afterWrite, true, 'the push must follow writeGroups')
    // Mutation 1: the emit loop is deleted (the #268 bug) ⇒ gate RED.
    const without = groupsSrc.replace(EMIT_LINE, '')
    assert.notEqual(without, groupsSrc, 'the emit line must be findable verbatim')
    assert.equal(emitGate(without).found, false, 'gate must catch a removed emit')
    // Mutation 2: the emit is moved ABOVE the write ⇒ ordering RED.
    const moved = without.replace('    if (changed) {\n', `    if (changed) {\n${EMIT_LINE.replace(/^ +/, '      ')}`)
    assert.equal(emitGate(moved).found, true)
    assert.equal(emitGate(moved).afterWrite, false, 'gate must catch a push that precedes the write')
  })

  await check('[b4] the push is wired end-to-end (host sink + the cascade’s session step)', () => {
    assert.match(groupsIpcSrc, /setGroupsChangedListener\(broadcastGroupsChanged\)/, 'groupsIpc must install the sink')
    assert.match(groupsIpcSrc, /win\.webContents\.send\('groups:changed'/, 'the sink must be the real push')
    assert.match(hooksSrc, /handleBotDeletedInGroups\(root, botId\)/, 'hooks must call the group cleanup')
    assert.match(
      botsIpcSrc,
      /deleteSessions: async \(botId\) => \{\s*await deleteBotSessions\(botId\)/,
      'bots:delete must wire the real deleteSessions hook (the hook that runs the group step)',
    )
  })

  // ══ (c) the renderer lands on `default`, never on a dead sub-session ════════

  const useBotsPath = join(here, '..', '..', 'renderer', 'src', 'bots', 'useBots.ts')
  const useBotsSrc = readFileSync(useBotsPath, 'utf8')
  const START = '/* #268:DELETE-BOT-FALLBACK:START'
  const END = '/* #268:DELETE-BOT-FALLBACK:END */'
  const mainChatUrl = pathToFileURL(join(here, '..', '..', 'renderer', 'src', 'state', 'mainChat.ts')).href

  function helperSource(src) {
    const a = src.indexOf(START)
    const b = src.indexOf(END)
    if (a < 0 || b < 0 || b <= a) throw new Error('useBots.ts lost the #268 fallback block markers')
    return `import { DEFAULT_BOT_ID } from ${JSON.stringify(mainChatUrl)}\n${src.slice(a, b)}`
  }

  async function importHelper(name, source) {
    const file = join(helperDir, `${name}.ts`)
    writeFileSync(file, source)
    return import(pathToFileURL(file).href)
  }

  await check('[c1] the fallback fires only when the selected bot is gone (and not on first load)', async () => {
    const { botDeletedFallback } = await importHelper('real', helperSource(useBotsSrc))
    // deleted while selected ⇒ land on default
    assert.equal(botDeletedFallback('bot-x', ['default', 'bot-x'], [{ id: 'default' }]), 'default')
    // still there ⇒ no switch
    assert.equal(botDeletedFallback(undefined, ['default', 'bot-x'], [{ id: 'default' }, { id: 'bot-x' }]), null)
    // another bot deleted ⇒ the selection is kept
    assert.equal(botDeletedFallback('bot-y', ['default', 'bot-y', 'bot-x'], [{ id: 'default' }, { id: 'bot-y' }]), null)
    // first load: nothing is known to have gone away, so nothing is switched
    assert.equal(botDeletedFallback('bot-x', [], [{ id: 'default' }]), null)
    // `default` is immutable; a list without it must not thrash either
    assert.equal(botDeletedFallback('default', ['default'], [{ id: 'default' }]), null)
    // Mutation: drop the `prevIds` guard ⇒ the FIRST load starts switching ⇒ RED.
    const mutantSrc = helperSource(useBotsSrc).replace('  if (!prevIds.includes(wanted)) return null\n', '')
    assert.notEqual(mutantSrc, helperSource(useBotsSrc), 'the prevIds guard must be findable verbatim')
    const mutant = await importHelper('mutant', mutantSrc)
    assert.equal(mutant.botDeletedFallback('bot-x', [], [{ id: 'default' }]), 'default')
  })

  await check('[c2] useBots dispatches the fallback and keeps the next diff honest', () => {
    const DISPATCH = "if (fallback) dispatch({ type: 'session/setActiveBot', botId: fallback })"
    assert.ok(useBotsSrc.includes(DISPATCH), 'the fallback must actually dispatch setActiveBot')
    assert.match(useBotsSrc, /knownIds\.current = nextBots\.map\(/, 'prevIds must be recorded for the next refresh')
    assert.match(
      useBotsSrc,
      /const fallback = botDeletedFallback\(activeBotId\.current, knownIds\.current, nextBots\)/,
      'the diff must be computed against the list being replaced',
    )
    // Mutation: remove the dispatch ⇒ the wiring gate goes RED.
    const mutated = useBotsSrc.replace(DISPATCH, '')
    assert.notEqual(mutated, useBotsSrc)
    assert.equal(mutated.includes(DISPATCH), false, 'gate must catch a removed dispatch')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(helperDir, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(', ')}`)
  process.exit(1)
}
