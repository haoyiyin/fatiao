#!/usr/bin/env node
/**
 * bots/groups selfcheck — run:
 *   node apps/desktop/src/main/bots/groups.selfcheck.mjs
 * (plain `node` works: Node 24 strips the types and the `registerHooks` below
 *  resolves the extensionless `./store` specifiers src/main is written in. It also
 *  runs under `--import tsx` — the hook is a no-op next to a real loader.)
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
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'

// Extensionless relative ESM specifiers ('./store'), like the rest of src/main.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../')
    const noExtension = !/\.[a-z0-9]+$/i.test(specifier)
    if (relative && noExtension) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})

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
// #256 — worktree provisioning shells out to real git, which resolves symlinks.
const wtRoot = mkdtempSync(join(realpathSync(tmpdir()), 'fatiao-groups-wt-'))

/** A real repo with one commit: `git worktree add` needs a HEAD to branch from. */
function makeRepo(name) {
  const dir = join(wtRoot, name)
  execFileSync('git', ['init', '-q', dir], { encoding: 'utf8' })
  execFileSync('git', ['config', 'user.name', 'Fatiao Selfcheck'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'selfcheck@fatiao.invalid'], { cwd: dir })
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir })
  return dir
}

/** Every participant a CLI turn is handed, so the delta can be asserted exactly. */
function cliRecorder(replyFor) {
  const calls = []
  const fn = async (req) => {
    calls.push(req)
    const out = typeof replyFor === 'function' ? replyFor(req, calls.length) : replyFor
    return out.error
      ? { ok: false, code: out.error, message: 'fake CLI failed', progress: [{ kind: 'status', summary: 'started', timestamp: Date.now() }] }
      : {
          ok: true,
          reply: out.reply ?? 'ok',
          ...(out.sessionHandle ? { sessionHandle: out.sessionHandle } : {}),
          progress: out.progress ?? [{ kind: 'status', summary: 'started', timestamp: Date.now() }],
        }
  }
  return { fn, calls }
}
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

  // ══ #256 — unified participants: user seats, external CLIs, worktrees ═════

  // ── 9. the human seat ──────────────────────────────────────────────────────
  await check('[9] a new group carries user:local alongside the bots', async () => {
    const group = groups.createGroup(root, { name: 'Unified', memberBotIds: ['bot-a', 'bot-b'] })
    assert.equal(groups.LOCAL_USER_PARTICIPANT_ID, 'user:local')
    const user = group.participants.find((p) => p.kind === 'user')
    assert.ok(user, 'every group must have its human seat')
    assert.equal(user.id, groups.LOCAL_USER_PARTICIPANT_ID)
    assert.equal(user.displayName, 'You')
    assert.equal(group.participants[0].id, 'user:local', 'the human is listed first')
    assert.deepEqual(
      group.participants.filter((p) => p.kind === 'bot').map((p) => p.id),
      ['bot-a', 'bot-b'],
    )
    // memberBotIds is DERIVED from participants, never independent state.
    assert.deepEqual(
      group.memberBotIds,
      group.participants.filter((p) => p.kind === 'bot').map((p) => p.id),
    )
    const file = JSON.parse(readFileSync(groups.groupsFilePath(root), 'utf-8'))
    const onDisk = file.groups.find((g) => g.id === group.id)
    assert.equal(onDisk.participants.length, group.participants.length, 'participants are persisted')
    assert.deepEqual(onDisk.memberBotIds, ['bot-a', 'bot-b'])
  })

  await check('[9b] a creator id/name replaces the default seat, and must be a safe id', async () => {
    const group = await groups.createGroupWithParticipants(root, {
      name: 'Creator',
      memberBotIds: ['bot-a', 'bot-b'],
      creatorUserId: 'user:alice',
      creatorDisplayName: 'Alice',
    })
    assert.equal(group.participants[0].id, 'user:alice')
    assert.equal(group.participants[0].kind, 'user')
    assert.equal(group.participants[0].displayName, 'Alice')
    assert.throws(
      () =>
        groups.createGroup(root, {
          name: 'Bad id',
          memberBotIds: ['bot-a', 'bot-b'],
          creatorUserId: '../evil',
        }),
      /unsafe participant id/,
    )
  })

  await check('[9c] the membership floor is TWO AGENTS, and the human seat does not count', async () => {
    assert.throws(() => groups.createGroup(root, { name: 'lonely', memberBotIds: ['bot-a'] }), /at least 2/)
    const wdForFloor = mkdtempSync(join(realpathSync(tmpdir()), 'fatiao-floor-'))
    await assert.rejects(groups.createGroupWithParticipants(root, { name: 'No agents' }), /at least 2/)
    // One CLI next to the human is not a group either.
    await assert.rejects(
      groups.createGroupWithParticipants(root, {
        name: 'Just me and a CLI',
        cliMembers: [{ driver: 'codex', workdir: wdForFloor, skipWorktreeProvision: true }],
      }),
      /at least 2/,
    )
  })

  await check('[9d] the only human seat cannot be removed (nobody to yield to)', async () => {
    const pair = groups.createGroup(root, { name: 'Pair', memberBotIds: ['bot-a', 'bot-b'] })
    await assert.rejects(
      groups.removeGroupParticipant(root, pair.id, groups.LOCAL_USER_PARTICIPANT_ID),
      (error) => groups.groupErrorCode(error) === groups.E_GROUP_INVALID,
      'removing the only user must be refused with E_GROUP_INVALID',
    )
    assert.ok(
      groups.getGroup(root, pair.id).participants.some((p) => p.kind === 'user'),
      'the human seat survives the refused removal',
    )
  })

  await check('[9e] legacy groups.json / messages.jsonl migrate on read', async () => {
    const legacyRoot = mkdtempSync(join(realpathSync(tmpdir()), 'fatiao-legacy-'))
    try {
      store.createBot(legacyRoot, { id: 'bot-a', name: 'Alpha', soul: 'Alpha.' })
      store.createBot(legacyRoot, { id: 'bot-b', name: 'Beta', soul: 'Beta.' })
      const legacyGroupId = 'grp-legacy0001'
      mkdirSync(dirname(groups.groupsFilePath(legacyRoot)), { recursive: true })
      // Exactly the #253 on-disk shape: no participants, no senderId, no senderKind.
      writeFileSync(
        groups.groupsFilePath(legacyRoot),
        `${JSON.stringify({
          version: 1,
          groups: [
            {
              id: legacyGroupId,
              name: 'Old',
              memberBotIds: ['bot-a', 'bot-b'],
              routingMode: 'auto',
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        })}\n`,
      )
      mkdirSync(groups.groupDir(legacyRoot, legacyGroupId), { recursive: true })
      writeFileSync(
        join(groups.groupDir(legacyRoot, legacyGroupId), 'messages.jsonl'),
        `${JSON.stringify({
          id: 'msg-old',
          groupId: legacyGroupId,
          senderType: 'bot',
          senderBotId: 'bot-a',
          text: 'hello',
          createdAt: 10,
        })}\n`,
      )

      const group = groups.getGroup(legacyRoot, legacyGroupId)
      assert.ok(group, 'a legacy row must still be readable')
      assert.deepEqual(group.memberBotIds, ['bot-a', 'bot-b'])
      assert.equal(group.routingMode, 'auto', 'legacy routing is preserved')
      assert.deepEqual(
        group.participants.map((p) => `${p.kind}:${p.id}`),
        ['user:user:local', 'bot:bot-a', 'bot:bot-b'],
        'legacy membership gains the human seat and real bot participants',
      )

      const rows = groups.readGroupMessages(legacyRoot, legacyGroupId)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].senderType, 'bot', 'legacy field survives')
      assert.equal(rows[0].senderBotId, 'bot-a', 'legacy field survives')
      assert.equal(rows[0].senderId, 'bot-a', 'senderId backfills from senderBotId')
      assert.equal(rows[0].senderKind, 'bot', 'senderKind backfills from senderType')

      // The migrated group is still WRITABLE: the next turn appends #256 rows.
      const res = await groups.sendGroupMessage(legacyRoot, legacyGroupId, {
        text: '@Alpha ping',
        runTargetFn: runner('present').fn,
      })
      assert.equal(res.ok, true)
      const after = groups.readGroupMessages(legacyRoot, legacyGroupId)
      assert.equal(after.length, 3)
      assert.equal(after[1].senderId, 'user:local')
      assert.equal(after[2].senderKind, 'bot')
      assert.equal(after[2].senderBotId, 'bot-a')
    } finally {
      rmSync(legacyRoot, { recursive: true, force: true })
    }
  })

  // ── 10. external CLI members + git worktree isolation ───────────────────────
  const repo = makeRepo('repo')
  const plainDir = join(wtRoot, 'plain-dir')
  mkdirSync(plainDir, { recursive: true })
  const repoRoot = mkdtempSync(join(realpathSync(tmpdir()), 'fatiao-repo-'))
  store.createBot(repoRoot, { id: 'bot-a', name: 'Alpha', soul: 'Alpha.' })
  store.createBot(repoRoot, { id: 'bot-b', name: 'Beta', soul: 'Beta.' })
  let repoGroup
  let claudeCli

  await check('[10] a CLI member in a git repo is provisioned into its own worktree', async () => {
    repoGroup = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Repo Group',
      memberBotIds: ['bot-a'],
      cliMembers: [{ driver: 'claude-code', displayName: 'Claude', workdir: repo }],
    })
    assert.deepEqual(
      repoGroup.participants.map((p) => p.kind),
      ['user', 'bot', 'cli'],
      'user + bot + cli',
    )
    claudeCli = repoGroup.participants.find((p) => p.kind === 'cli')
    assert.match(claudeCli.id, /^cli:claude-code:[0-9a-f]{8}$/, `stable id shape, got ${claudeCli.id}`)
    assert.equal(claudeCli.displayName, 'Claude')
    assert.equal(claudeCli.cli.permissionMode, 'readonly', 'readonly is stored explicitly')
    assert.equal(claudeCli.cli.isolationMode, 'worktree')
    assert.equal(realpathSync(claudeCli.cli.repoRoot), realpathSync(repo))
    assert.ok(existsSync(claudeCli.cli.worktreePath), `worktree missing: ${claudeCli.cli.worktreePath}`)
    assert.equal(
      realpathSync(claudeCli.cli.effectiveWorkdir),
      realpathSync(claudeCli.cli.worktreePath),
      'turns run IN the worktree, never the source checkout',
    )
    assert.notEqual(realpathSync(claudeCli.cli.effectiveWorkdir), realpathSync(repo))
    assert.match(claudeCli.cli.branch, /^fatiao\/group-/)
    assert.equal(claudeCli.cli.baseCommit.length, 40, 'the base commit is pinned')
    assert.deepEqual(repoGroup.memberBotIds, ['bot-a'], 'memberBotIds is bots only')
  })

  await check('[10b] two CLIs on one repo never share a directory', async () => {
    const second = await groups.addCliGroupMember(repoRoot, repoGroup.id, {
      driver: 'codex',
      workdir: repo,
      permissionMode: 'edit',
    })
    const clis = second.participants.filter((p) => p.kind === 'cli')
    assert.equal(clis.length, 2, 'both CLI members are listed')
    const codex = clis.find((p) => p.cli.driver === 'codex')
    const claude = clis.find((p) => p.id === claudeCli.id)
    assert.ok(codex && claude)
    assert.notEqual(codex.id, claude.id)
    assert.notEqual(realpathSync(codex.cli.worktreePath), realpathSync(claude.cli.worktreePath))
    assert.notEqual(codex.cli.branch, claude.cli.branch)
    assert.equal(codex.cli.permissionMode, 'edit')
    assert.equal(codex.displayName, 'Codex')
    assert.ok(existsSync(codex.cli.worktreePath))
  })

  // ── 11. CLI dispatch: explicit @ only, delta context, persisted handle ─────
  await check('[11] a CLI is NEVER auto-selected; it runs only on an explicit @', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Quiet CLIs',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Codex Dev', workdir: plainDir }],
      routingMode: 'auto',
    })
    const cli = group.participants.find((p) => p.kind === 'cli')
    const cliRec = cliRecorder({ reply: 'cli says hi' })
    const bots = runner('bot says hi')

    // auto + no @: the coordinator bot speaks, the CLI must not.
    const plain = await groups.sendGroupMessage(repoRoot, group.id, {
      text: 'what do we do next?',
      runTargetFn: bots.fn,
      runCliFn: cliRec.fn,
    })
    assert.equal(plain.ok, true)
    assert.equal(plain.addressedBotIds.length, 1)
    assert.deepEqual(plain.addressedCliIds, [])
    assert.equal(cliRec.calls.length, 0, 'a CLI participant is NEVER auto-selected')

    // auto + explicit @: the CLI runs and nobody else is auto-added.
    const explicit = await groups.sendGroupMessage(repoRoot, group.id, {
      text: `@${cli.displayName} please look`,
      runTargetFn: bots.fn,
      runCliFn: cliRec.fn,
    })
    assert.equal(explicit.ok, true)
    assert.deepEqual(explicit.addressedCliIds, [cli.id])
    assert.equal(cliRec.calls.length, 1)
    assert.equal(cliRec.calls[0].participantId, cli.id)
    assert.equal(cliRec.calls[0].permissionMode, 'readonly')
    assert.equal(cliRec.calls[0].workdir, resolve(plainDir))
  })

  await check('[11b] a CLI turn gets the directory + a DELTA, then persists cursor and session', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Delta',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Coder', workdir: plainDir, permissionMode: 'edit' }],
    })
    const cli = group.participants.find((p) => p.kind === 'cli')
    const prompts = []
    const rec = cliRecorder({ reply: '@Coder noted', sessionHandle: 'sess.from.cli-reply' })
    const runCliFn = (req) => {
      prompts.push(req.prompt)
      return rec.fn(req)
    }

    // A bot speaks first; the CLI is not named, so it does not run at all.
    const first = await groups.sendGroupMessage(repoRoot, group.id, {
      text: '@Alpha say the first thing',
      runTargetFn: runner('first thing from Alpha').fn,
      runCliFn,
    })
    assert.equal(first.ok, true)
    assert.equal(prompts.length, 0)

    // First CLI turn: no cursor yet, so the delta is the whole transcript.
    const second = await groups.sendGroupMessage(repoRoot, group.id, {
      text: '@Coder note this line',
      runTargetFn: runner('not used').fn,
      runCliFn,
    })
    assert.equal(second.ok, true)
    assert.equal(prompts.length, 1)
    const firstPrompt = prompts[0]
    assert.match(firstPrompt, /group participants/, 'the participant directory is always in the prompt')
    assert.match(firstPrompt, /- @You — user \(/, 'the human is in the directory')
    assert.match(firstPrompt, /- @Alpha — bot \(/, 'bots are in the directory')
    assert.match(firstPrompt, /- @Coder — cli \(/, 'CLIs are in the directory with their driver')
    assert.match(firstPrompt, /\[user: You\] @Alpha say the first thing/, 'the delta is attributed by kind and name')
    assert.match(firstPrompt, /\[bot: Alpha\] first thing from Alpha/)
    assert.match(firstPrompt, /group message\(s\) since your last turn/)

    const afterFirst = groups.getGroup(repoRoot, group.id).participants.find((p) => p.kind === 'cli')
    assert.equal(afterFirst.cli.sessionHandle, 'sess.from.cli-reply', 'the session handle persists')
    const allRows = groups.readGroupMessages(repoRoot, group.id)
    // The cursor is the newest message INSIDE the delta (the triggering user
    // turn), not the CLI's own reply appended after it — a reply must never
    // swallow itself.
    const replyRow = groups.readGroupMessages(repoRoot, group.id).find((m) => m.senderType === 'cli')
    assert.ok(replyRow, 'the CLI reply is on disk')
    const replyAt = allRows.findIndex((m) => m.id === replyRow.id)
    assert.ok(replyAt > 0, 'the reply is at the end of the transcript')
    const triggerRow = allRows[replyAt - 1]
    assert.equal(triggerRow.senderType, 'user')
    assert.equal(triggerRow.text, '@Coder note this line')
    assert.equal(
      afterFirst.cli.lastSeenMessageId,
      triggerRow.id,
      'the cursor advances to the newest message the turn was SHOWN',
    )
    assert.notEqual(afterFirst.cli.lastSeenMessageId, replyRow.id, 'never to its own reply')
    const cliRow = second.messages.find((m) => m.senderType === 'cli')
    assert.ok(cliRow, 'the CLI reply is a transcript row')
    assert.equal(cliRow.senderId, cli.id)
    assert.equal(cliRow.senderKind, 'cli')
    assert.equal(cliRow.cliMeta.driver, 'codex')
    assert.equal(cliRow.cliMeta.permissionMode, 'edit')
    assert.equal(cliRow.cliMeta.workdir, resolve(plainDir))
    assert.ok(cliRow.cliProgress.length > 0, 'progress is recorded on the row')
    assert.equal(cliRow.mentions, undefined, 'a CLI @mentioning itself produces no mention')

    // Second CLI turn: ONLY the new messages, the ones it already saw are gone.
    const third = await groups.sendGroupMessage(repoRoot, group.id, {
      text: '@Coder and one more',
      runTargetFn: runner('not used').fn,
      runCliFn,
    })
    assert.equal(third.ok, true)
    assert.equal(prompts.length, 2)
    const delta = prompts[1]
    assert.ok(
      !delta.includes('@Alpha say the first thing'),
      'a message before the cursor must never be re-sent',
    )
    assert.ok(!delta.includes('first thing from Alpha'), 'a bot reply before the cursor is not re-sent')
    assert.match(delta, /\[cli: Coder\] @Coder noted/, 'the CLI sees its OWN last reply in the next delta')
    assert.match(delta, /\[user: You\] @Coder and one more/)
    // The session handle is handed BACK to the CLI on the next turn.
    assert.equal(rec.calls[1].sessionHandle, 'sess.from.cli-reply')
  })

  await check('[11c] a failing CLI turn becomes a transcript row (never a silent void)', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Progress',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Streamer', workdir: plainDir }],
    })
    const cli = group.participants.find((p) => p.kind === 'cli')
    const progress = [
      { kind: 'status', summary: 'booting', timestamp: 1 },
      { kind: 'tool', summary: 'reading file.txt', timestamp: 2 },
    ]
    const runCliFn = async () => ({ ok: false, code: 'E_CLI_FAILED', message: 'binary exploded', progress })
    const res = await groups.sendGroupMessage(repoRoot, group.id, {
      text: `@${cli.displayName} stream`,
      runTargetFn: runner('x').fn,
      runCliFn,
    })
    assert.equal(res.ok, true, 'the send succeeded — one participant failed')
    assert.deepEqual(res.addressedCliIds, [cli.id])
    const row = res.messages.find((m) => m.senderType === 'cli')
    assert.ok(row, 'a failed turn still gets a row, so the user sees WHY nobody answered')
    assert.equal(row.senderId, cli.id)
    assert.match(row.text, /E_CLI_FAILED: binary exploded/)
    assert.deepEqual(
      row.cliProgress.map((p) => p.summary),
      ['booting', 'reading file.txt'],
    )
  })

  await check('[11d] @You in an auto reply yields the turn and stops the chain', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Yield',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Coder', workdir: plainDir }],
      routingMode: 'auto',
    })
    const calls = []
    const runTargetFn = async (req) => {
      calls.push(req.botId)
      // The coordinator asks the human a question AND names nobody else.
      return { ok: true, text: '@You which of the two options do you want?' }
    }
    const cliRec = cliRecorder({ reply: 'should never run' })
    const res = await groups.sendGroupMessage(repoRoot, group.id, {
      text: 'compare the options',
      runTargetFn,
      runCliFn: cliRec.fn,
    })
    assert.equal(res.ok, true)
    assert.equal(res.yieldedToUser, true, 'a reply that names only the human hands the turn back')
    assert.equal(calls.length, 1, 'no further autonomous turn runs')
    assert.equal(cliRec.calls.length, 0)
    const botRow = res.messages.find((m) => m.senderType === 'bot')
    assert.ok(
      botRow.mentions.some((m) => m.id === 'user:local' && m.kind === 'user'),
      'the @You mention is structured and persisted',
    )
    // And no A2A trace claims a turn that never happened.
    const traces = a2a.readA2aTraces(repoRoot, { botId: 'bot-b' })
    assert.equal(traces.length, 0)
  })

  await check('[11e] @You WITH another agent continues the chain instead of yielding', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Yield2',
      memberBotIds: ['bot-a', 'bot-b'],
      routingMode: 'auto',
    })
    const calls = []
    const runTargetFn = async (req) => {
      calls.push(req.botId)
      return req.botId === 'bot-a'
        ? { ok: true, text: '@You decide, but @Beta check the numbers first' }
        : { ok: true, text: 'numbers checked' }
    }
    const res = await groups.sendGroupMessage(repoRoot, group.id, {
      text: 'what now?',
      runTargetFn,
      maxAutoTurns: 2,
    })
    assert.equal(res.ok, true)
    assert.equal(res.yieldedToUser, false, 'naming an agent too is not a yield')
    assert.deepEqual(calls, ['bot-a', 'bot-b'], 'the bot-to-bot follow-up runs through the same bus')
  })

  await check('[11f] bot -> CLI follow-ups carry the hop chain (one budget, one cycle guard)', async () => {
    const group = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Hops',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Coder', workdir: plainDir }],
      routingMode: 'auto',
    })
    const botCalls = []
    const cliCalls = []
    const runTargetFn = async (req) => {
      botCalls.push(req)
      return req.botId === 'bot-a'
        ? { ok: true, text: '@Coder sanity-check that' }
        : { ok: true, text: 'checked' }
    }
    const runCliFn = async (req) => {
      cliCalls.push(req)
      return { ok: true, reply: 'looks fine', progress: [] }
    }
    const res = await groups.sendGroupMessage(repoRoot, group.id, {
      text: 'check it',
      runTargetFn,
      runCliFn,
      maxAutoTurns: 3,
    })
    assert.equal(res.ok, true)
    assert.equal(botCalls.length, 1)
    assert.equal(cliCalls.length, 1)
    assert.deepEqual(res.addressedCliIds.length, 1)
    // The CLI was invoked with the bot as the A2A caller and the bot chain.
    const trace = a2a.readA2aTraces(repoRoot, { botId: res.addressedCliIds[0] })
    assert.equal(trace.length, 1)
    assert.equal(trace[0].callerBotId, 'bot-a', 'the follow-up comes FROM the bot that named it')
    assert.equal(trace[0].hopDepth, 1, 'the bot already had a turn')

    // A CLI reply that names the bot again is a CYCLE, not a second run.
    const cyclic = await groups.createGroupWithParticipants(repoRoot, {
      name: 'Cycle',
      memberBotIds: ['bot-a', 'bot-b'],
      cliMembers: [{ driver: 'codex', displayName: 'Looper', workdir: plainDir }],
      routingMode: 'auto',
    })
    const looper = cyclic.participants.find((p) => p.kind === 'cli')
    const runTargetCycle = async (req) => {
      botCalls.push(req)
      return req.botId === 'bot-a' ? { ok: true, text: `@${looper.displayName} go` } : { ok: true, text: 'again' }
    }
    const runCliCycle = async () => ({ ok: true, reply: '@Alpha go', progress: [] })
    const seen = []
    const wrapped = async (req) => {
      seen.push(req.botId)
      return runTargetCycle(req)
    }
    const res2 = await groups.sendGroupMessage(repoRoot, cyclic.id, {
      text: 'loop forever',
      runTargetFn: wrapped,
      runCliFn: runCliCycle,
      maxAutoTurns: 3,
    })
    assert.equal(res2.ok, true)
    // bot-a → CLI → bot-a is a cycle: no third run.
    assert.deepEqual(seen, ['bot-a'], 'no participant runs twice in one chain')
  })

} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(wtRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
