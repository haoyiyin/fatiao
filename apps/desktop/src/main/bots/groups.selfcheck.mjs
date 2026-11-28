#!/usr/bin/env node
/**
 * bots/groups selfcheck — run:
 *   node --import tsx apps/desktop/src/main/bots/groups.selfcheck.mjs
 *
 * WHY (issue #253): a group chat is the one surface where "answer everyone" is a
 * single mistake away from turning one user message into N model runs. Two rules
 * carry the product here, and both are asserted below against the REAL module:
 *
 *   · `mention` mode (the default) answers ONLY the members the user named — a
 *     non-member mention resolves to nothing and no mention resolves to silence;
 *   · `auto` mode is BOUNDED (`MAX_GROUP_AUTO_TURNS` bot replies per user turn),
 *     and every reply keeps its own `senderBotId` attribution.
 *
 * The third rule is the deletion contract: deleting a bot removes it from every
 * `memberBotIds` but never touches the transcript — history is not membership.
 *
 * Negative controls (mutation, run by the parent from a copy):
 *   · route every member in mention mode (drop `parseBotMentions`)
 *     → "mention mode answers only the mentioned member" RED;
 *   · drop the `replies.length < budget` guard in auto mode
 *     → "auto mode stops at MAX_GROUP_AUTO_TURNS" RED;
 *   · make `handleBotDeletedInGroups` also delete the transcript folder
 *     → "past messages survive a member's deletion" RED.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const groups = await import('./groups.ts')
const a2a = await import('./a2a.ts')
const store = await import('./store.ts')
const lifecycle = await import('./lifecycle.ts')
const hooks = await import('./hooks.ts')
const sessionStore = await import('../session/store.ts')
const artifactStore = await import('../artifact/store.ts')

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

const root = mkdtempSync(join(tmpdir(), 'fatiao-groups-'))
sessionStore.setSessionsDataRoot(root)
artifactStore.setArtifactDataRoot(root)

/** Every bot answers with `reply(botId)`; every call is recorded. */
function runner(reply) {
  const calls = []
  const fn = async (req) => {
    calls.push(req)
    return { ok: true, text: typeof reply === 'function' ? reply(req.botId, req) : reply }
  }
  return { fn, calls }
}

try {
  // ── Fixtures ──────────────────────────────────────────────────────────────
  for (const [id, name] of [
    ['bot-a', 'Alpha'],
    ['bot-b', 'Beta'],
    ['bot-c', 'Gamma'],
    ['bot-d', 'Delta'],
    ['bot-e', 'Epsilon'],
    ['outsider', 'Outsider'],
  ]) {
    store.createBot(root, { id, name, soul: `${name} the bot.` })
  }

  // ── 1. Membership rules ───────────────────────────────────────────────────
  await check('[1] a group needs at least 2 unique EXISTING bots', async () => {
    assert.throws(() => groups.createGroup(root, { name: 'solo', memberBotIds: ['bot-a'] }), /at least 2/)
    assert.throws(() => groups.createGroup(root, { name: 'empty', memberBotIds: [] }), /at least 2/)
    assert.throws(
      () => groups.createGroup(root, { name: 'dupe', memberBotIds: ['bot-a', 'bot-a'] }),
      /at least 2/,
      'two mentions of one bot is still one member',
    )
    assert.throws(
      () => groups.createGroup(root, { name: 'ghost', memberBotIds: ['bot-a', 'nope'] }),
      /does not exist/,
    )
    assert.throws(() => groups.createGroup(root, { name: '  ', memberBotIds: ['bot-a', 'bot-b'] }), /name/)
  })

  await check('[2] create defaults to routingMode=mention and persists to groups.json', async () => {
    const group = groups.createGroup(root, { name: 'Two bots', memberBotIds: ['bot-a', 'bot-b'] })
    assert.equal(group.routingMode, 'mention')
    assert.deepEqual(group.memberBotIds, ['bot-a', 'bot-b'])
    assert.ok(group.id.startsWith('grp-'))

    const file = groups.groupsFilePath(root)
    assert.ok(existsSync(file), 'groups.json must exist')
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.groups.length, 1)
    assert.equal(raw.groups[0].id, group.id)

    assert.deepEqual(groups.listGroups(root).map((g) => g.id), [group.id])
    assert.equal(groups.getGroup(root, group.id).name, 'Two bots')
    assert.ok(existsSync(groups.groupDir(root, group.id)), 'the transcript folder must exist')
    // Crash-atomic writes leave no temp files behind.
    assert.equal(readdirSync(join(root, 'bots')).filter((f) => f.includes('.tmp-')).length, 0)
  })

  // ── 2. mention mode ───────────────────────────────────────────────────────
  await check('[3] mention mode answers ONLY the mentioned member', async () => {
    const group = groups.createGroup(root, { name: 'Mention', memberBotIds: ['bot-a', 'bot-b', 'bot-c'] })
    const rec = runner((botId) => `${botId} here`)
    const res = await groups.sendGroupMessage(root, group.id, { text: '@Beta say hi', runTargetFn: rec.fn })
    assert.equal(res.ok, true)
    assert.deepEqual(res.addressedBotIds, ['bot-b'])
    assert.equal(rec.calls.length, 1)
    assert.equal(rec.calls[0].botId, 'bot-b')
    assert.deepEqual(
      res.messages.map((m) => m.senderType),
      ['user', 'bot'],
    )
    assert.equal(res.messages[1].senderBotId, 'bot-b')
    assert.equal(res.messages[1].text, 'bot-b here')
    assert.equal(res.messages[1].a2aTraces.length, 1)
    assert.equal(res.messages[1].a2aTraces[0].targetBotId, 'bot-b')
  })

  await check('[3b] a non-member mention is ignored (membership is the only source)', async () => {
    const group = groups.createGroup(root, { name: 'Closed', memberBotIds: ['bot-a', 'bot-b'] })
    const rec = runner('should not run')
    const res = await groups.sendGroupMessage(root, group.id, { text: '@Outsider please help', runTargetFn: rec.fn })
    assert.equal(res.ok, true)
    assert.deepEqual(res.addressedBotIds, [])
    assert.equal(rec.calls.length, 0, 'a non-member must never be run from this group')
    assert.equal(res.messages.length, 1, 'the user message is still recorded')
  })

  await check('[3c] no mention ⇒ no bot runs at all (no multi-bot spam)', async () => {
    const group = groups.createGroup(root, { name: 'Quiet', memberBotIds: ['bot-a', 'bot-b', 'bot-c'] })
    const rec = runner('spam')
    const res = await groups.sendGroupMessage(root, group.id, { text: 'just thinking out loud', runTargetFn: rec.fn })
    assert.equal(res.ok, true)
    assert.deepEqual(res.addressedBotIds, [])
    assert.equal(rec.calls.length, 0)
    assert.equal(groups.readGroupMessages(root, group.id).length, 1)
  })

  await check('[3d] several mentions answer in mention order, once each', async () => {
    const group = groups.createGroup(root, { name: 'Order', memberBotIds: ['bot-a', 'bot-b', 'bot-c'] })
    const rec = runner((botId) => `${botId}!`)
    const res = await groups.sendGroupMessage(root, group.id, {
      text: '@Gamma then @Alpha then @gamma',
      runTargetFn: rec.fn,
    })
    assert.deepEqual(res.addressedBotIds, ['bot-c', 'bot-a'])
    assert.deepEqual(
      rec.calls.map((c) => c.botId),
      ['bot-c', 'bot-a'],
    )
    assert.deepEqual(
      res.messages.filter((m) => m.senderType === 'bot').map((m) => m.senderBotId),
      ['bot-c', 'bot-a'],
    )
  })

  await check('[3e] a refused bot turn is recorded, not silently dropped', async () => {
    const group = groups.createGroup(root, { name: 'Refused', memberBotIds: ['bot-a', 'bot-b'] })
    const res = await groups.sendGroupMessage(root, group.id, {
      text: '@Beta hi',
      runTargetFn: async () => ({ ok: false, message: 'model exploded' }),
    })
    assert.equal(res.ok, true)
    const botRow = res.messages.find((m) => m.senderType === 'bot')
    assert.ok(botRow, 'the failure must be visible in the conversation')
    assert.equal(botRow.senderBotId, 'bot-b')
    assert.match(botRow.text, /E_A2A_TARGET_FAILED/)
    assert.equal(botRow.a2aTraces[0].status, 'failed')
  })

  // ── 3. auto mode ──────────────────────────────────────────────────────────
  await check('[4] auto mode follows real @-mentions between members', async () => {
    const group = groups.createGroup(root, {
      name: 'Auto',
      memberBotIds: ['bot-a', 'bot-b', 'bot-c'],
      routingMode: 'auto',
    })
    assert.equal(group.routingMode, 'auto')
    const rec = runner((botId) =>
      botId === 'bot-a' ? 'I will ask @Beta about it' : botId === 'bot-b' ? 'Beta answered' : 'unused',
    )
    const res = await groups.sendGroupMessage(root, group.id, { text: 'plan the launch', runTargetFn: rec.fn })
    assert.equal(res.ok, true)
    assert.deepEqual(res.addressedBotIds, ['bot-a', 'bot-b'], 'the coordinator replies, then the member it named')
    assert.deepEqual(
      rec.calls.map((c) => c.botId),
      ['bot-a', 'bot-b'],
    )
    const botRows = res.messages.filter((m) => m.senderType === 'bot')
    assert.deepEqual(
      botRows.map((m) => m.senderBotId),
      ['bot-a', 'bot-b'],
      'each reply keeps its own senderBotId',
    )
    assert.equal(new Set(botRows.map((m) => m.senderBotId)).size, botRows.length, 'no double attribution')
    // The follow-up carries the A2A chain, so a loop back is refused by a2a.ts.
    assert.deepEqual(rec.calls[1].hopChain, ['bot-a'])
  })

  await check('[4b] auto mode stops at MAX_GROUP_AUTO_TURNS replies', async () => {
    const group = groups.createGroup(root, {
      name: 'Bounded',
      memberBotIds: ['bot-a', 'bot-b', 'bot-c', 'bot-d', 'bot-e'],
      routingMode: 'auto',
    })
    // Every bot names everyone else: without the budget this never ends.
    const everyone = ['@Alpha', '@Beta', '@Gamma', '@Delta', '@Epsilon']
    const rec = runner((botId, req) => `${botId} says ${everyone.join(' ')} (turn ${req.hopChain.length})`)
    const res = await groups.sendGroupMessage(root, group.id, { text: 'go', runTargetFn: rec.fn })
    assert.equal(res.ok, true)
    const botRows = res.messages.filter((m) => m.senderType === 'bot')
    assert.equal(botRows.length, groups.MAX_GROUP_AUTO_TURNS, `expected ${groups.MAX_GROUP_AUTO_TURNS} replies`)
    assert.equal(rec.calls.length, groups.MAX_GROUP_AUTO_TURNS)
    assert.equal(new Set(botRows.map((m) => m.senderBotId)).size, botRows.length, 'distinct senderBotId per row')
  })

  await check('[4c] auto mode honors an explicit coordinator', async () => {
    const group = groups.createGroup(root, {
      name: 'Coordinator',
      memberBotIds: ['bot-a', 'bot-b', 'bot-c'],
      routingMode: 'auto',
    })
    const rec = runner('no further mentions')
    const res = await groups.sendGroupMessage(root, group.id, {
      text: 'who answers?',
      coordinatorBotId: 'bot-c',
      runTargetFn: rec.fn,
    })
    assert.deepEqual(res.addressedBotIds, ['bot-c'])
    assert.equal(rec.calls.length, 1, 'a reply with no mention ends the turn')
  })

  // ── 4. CRUD ───────────────────────────────────────────────────────────────
  await check('[5] rename / add / remove / disband persist', async () => {
    const group = groups.createGroup(root, { name: 'CRUD', memberBotIds: ['bot-a', 'bot-b'] })
    const renamed = groups.updateGroup(root, group.id, { name: 'CRUD 2', routingMode: 'auto' })
    assert.equal(renamed.name, 'CRUD 2')
    assert.equal(renamed.routingMode, 'auto')

    const added = groups.addGroupMember(root, group.id, 'bot-c')
    assert.deepEqual(added.memberBotIds, ['bot-a', 'bot-b', 'bot-c'])
    assert.deepEqual(groups.addGroupMember(root, group.id, 'bot-c').memberBotIds, added.memberBotIds, 'idempotent')
    assert.throws(() => groups.addGroupMember(root, group.id, 'nope'), /does not exist/)

    const removed = groups.removeGroupMember(root, group.id, 'bot-b')
    assert.deepEqual(removed.memberBotIds, ['bot-a', 'bot-c'])
    assert.throws(() => groups.removeGroupMember(root, group.id, 'bot-a'), /at least 2/)

    // Everything above is on disk, not only in the returned object.
    const reread = groups.getGroup(root, group.id)
    assert.deepEqual(reread.memberBotIds, ['bot-a', 'bot-c'])
    assert.equal(reread.name, 'CRUD 2')

    groups.sendGroupMessage(root, group.id, { text: '@Alpha hi', runTargetFn: runner('hey').fn })
    assert.ok(existsSync(groups.groupMessagesPath(root, group.id)))
    assert.equal(groups.deleteGroup(root, group.id).removed, true)
    assert.equal(groups.getGroup(root, group.id), undefined)
    assert.equal(existsSync(groups.groupDir(root, group.id)), false, 'the transcript folder is gone')
    assert.equal(groups.deleteGroup(root, group.id).removed, false, 'deleting twice is a no-op')
  })

  // ── 5. Bot deletion ───────────────────────────────────────────────────────
  await check('[6] handleBotDeletedInGroups drops membership, keeps every message', async () => {
    const group = groups.createGroup(root, { name: 'Doomed', memberBotIds: ['bot-a', 'bot-d'] })
    await groups.sendGroupMessage(root, group.id, { text: '@Alpha @Delta report', runTargetFn: runner((botId) => `${botId} reporting`).fn })
    const before = groups.readGroupMessages(root, group.id)
    assert.equal(before.filter((m) => m.senderBotId === 'bot-d').length, 1)

    const out = groups.handleBotDeletedInGroups(root, 'bot-d')
    assert.ok(out.updated.includes(group.id), `expected ${group.id} in ${JSON.stringify(out.updated)}`)
    const after = groups.getGroup(root, group.id)
    assert.deepEqual(after.memberBotIds, ['bot-a'])
    assert.deepEqual(
      groups.readGroupMessages(root, group.id).map((m) => m.id),
      before.map((m) => m.id),
      'not one message may be lost',
    )
    assert.equal(groups.readGroupMessages(root, group.id).filter((m) => m.senderBotId === 'bot-d').length, 1)
    // Unknown bot / second call: still no throw, idempotent.
    assert.deepEqual(groups.handleBotDeletedInGroups(root, 'bot-d').updated, [])
    assert.deepEqual(groups.handleBotDeletedInGroups(root, 'not-a-bot').updated, [])
  })

  await check('[6b] deleteBot (the real cascade) updates groups through bots/hooks', async () => {
    store.createBot(root, { id: 'bot-z', name: 'Zeta' })
    const group = groups.createGroup(root, { name: 'Cascade', memberBotIds: ['bot-a', 'bot-z'] })
    await groups.sendGroupMessage(root, group.id, { text: '@Zeta @Alpha hello', runTargetFn: runner('hi').fn })
    const before = groups.readGroupMessages(root, group.id)

    const res = await lifecycle.deleteBot(root, 'bot-z', {
      cancelRuns: () => {},
      stopCronJobs: () => {},
      disconnectChannels: () => {},
      // The REAL hook, exactly what `bots/ipc.ts` wires at boot.
      deleteSessions: (botId) => hooks.deleteBotSessions(botId, root),
      cleanupSearchAndArtifacts: () => {},
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.fatiaoCode}: ${res.error}`)
    assert.equal(store.getBot(root, 'bot-z'), undefined)
    const after = groups.getGroup(root, group.id)
    assert.deepEqual(after.memberBotIds, ['bot-a'], 'the deleted bot is no longer a member')
    assert.equal(groups.readGroupMessages(root, group.id).length, before.length, 'history is untouched')
    assert.ok(
      groups.readGroupMessages(root, group.id).some((m) => m.senderBotId === 'bot-z'),
      "the deleted bot's own past message must survive",
    )
  })

  // ── 6. transcript / trace contract ────────────────────────────────────────
  await check('[7] every bot reply carries its A2A trace ref and the trace is on disk', async () => {
    const group = groups.createGroup(root, { name: 'Traced', memberBotIds: ['bot-a', 'bot-b'] })
    const res = await groups.sendGroupMessage(root, group.id, { text: '@Beta trace me', runTargetFn: runner('traced').fn })
    const botRow = res.messages.find((m) => m.senderType === 'bot')
    assert.equal(botRow.a2aTraces.length, 1)
    const ref = botRow.a2aTraces[0]
    assert.equal(ref.callerBotId, groups.GROUP_USER_CALLER)
    assert.equal(ref.targetBotId, 'bot-b')
    assert.equal(ref.status, 'ok')
    const traces = a2a.readA2aTraces(root, { botId: 'bot-b' })
    assert.ok(traces.some((t) => t.id === ref.id), 'the group turn must be in a2a-traces.jsonl')
  })

  await check('[7b] an empty message is rejected without touching the transcript', async () => {
    const group = groups.createGroup(root, { name: 'Blank', memberBotIds: ['bot-a', 'bot-b'] })
    const res = await groups.sendGroupMessage(root, group.id, { text: '   ', runTargetFn: runner('x').fn })
    assert.equal(res.ok, false)
    assert.equal(res.fatiaoCode, 'E_GROUP_INVALID')
    assert.equal(groups.readGroupMessages(root, group.id).length, 0)
    const missing = await groups.sendGroupMessage(root, 'grp-nope', { text: 'hi', runTargetFn: runner('x').fn })
    assert.equal(missing.ok, false)
    assert.equal(missing.fatiaoCode, 'E_GROUP_NOT_FOUND')
  })

  await check('[8] an unsafe group id can never become a path', () => {
    for (const bad of ['../escape', 'a/b', '', 'a'.repeat(65)]) {
      assert.throws(() => groups.assertSafeGroupId(bad), /unsafe group id/)
    }
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
