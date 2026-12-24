#!/usr/bin/env node
/**
 * session/multiBotSession selfcheck — run:
 *   node --import tsx apps/desktop/src/main/session/multiBotSession.selfcheck.mjs
 *
 * WHY (issue #249, behaviour gate): every bot owns ONE persistent, non-deletable
 * main chat plus any number of child sessions, and nothing may leak across bots.
 * This drives the REAL modules — no replicas:
 *
 *   · `session/paths.ts` (the id helpers) and the renderer mirror
 *     `state/mainChat.ts` — the two copies must agree, or the renderer and the
 *     host would disagree about which session is a main chat;
 *   · the session store on a real temp dataRoot, including a hand-written
 *     pre-#249 `sessions/index.json` (no `botId` field anywhere) that must read
 *     back as `default` WITHOUT its bytes changing;
 *   · `search/index.ts` (real sqlite) for the bot-scoped query;
 *   · `state/sidebarRows.ts` for the renderer-side list;
 *   · the whole cascade: `bots/lifecycle.deleteBot` driven by the REAL hooks in
 *     `bots/hooks.ts` (cancelRuns / deleteSessions / cleanupSearchAndArtifacts),
 *     which is exactly what `bots/ipc.ts` wires at boot.
 *
 * Negative controls (see the report for the mutation runs): dropping the bot
 * filter from `sidebarRows`, dropping `botId` from the index row, dropping the
 * `isMainChatId` guard in `deleteSessionDir`, or resolving the run bot to
 * `default` all red named assertions below.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const main = await import('./paths.ts')
const rendererId = await import('../../renderer/src/state/mainChat.ts')
const store = await import('./store.ts')
const botsTypes = await import('../bots/types.ts')
const botsStore = await import('../bots/store.ts')
const lifecycle = await import('../bots/lifecycle.ts')
const hooks = await import('../bots/hooks.ts')
const search = await import('../search/index.ts')
const runRegistry = (await import('../agent/runRegistry.ts')).runRegistry
const sidebar = await import('../../renderer/src/state/sidebarRows.ts')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS: ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL: ${name}`)
    console.error(`  ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS: ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL: ${name}`)
    console.error(`  ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-multibot-'))
const sessionsDir = join(root, 'sessions')
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

// ── 1. id helpers: main chat id per bot ─────────────────────────────────────
check('[1] mainChatId: default keeps the historical `main`', () => {
  assert.equal(main.mainChatId(), 'main')
  assert.equal(main.mainChatId('default'), 'main')
  assert.equal(main.MAIN_CHAT_ID, 'main')
})

check('[1] mainChatId: a custom bot gets `main_<botId>`', () => {
  assert.equal(main.mainChatId('coder'), 'main_coder')
  assert.equal(main.mainChatId('bot-b'), 'main_bot-b')
})

check('[1] every main chat id passes the REAL assertSafeSessionId', () => {
  for (const botId of ['default', 'coder', 'bot-b', 'a'.repeat(64)]) {
    const id = main.mainChatId(botId)
    assert.equal(main.assertSafeSessionId(id), id, `assertSafeSessionId rejected ${id}`)
  }
  // negative control: the guard really guards
  assert.throws(() => main.assertSafeSessionId('main_../evil'), /Invalid session id/)
  assert.throws(() => main.assertSafeSessionId('main_a/b'), /Invalid session id/)
})

check('[1] mainChatId refuses an unsafe botId (no path traversal into sessions/)', () => {
  assert.throws(() => main.mainChatId('../evil'), /botId/)
  assert.throws(() => main.mainChatId('a/b'), /path separator|botId/)
  assert.throws(() => main.mainChatId(''), /empty/)
})

check('[1] isMainChat: only `main` / `main_<botId>`', () => {
  assert.equal(main.isMainChatId('main'), true)
  assert.equal(main.isMainChatId('main_coder'), true)
  assert.equal(main.isMainChatId('main2'), false, 'a prefix is not a main chat')
  assert.equal(main.isMainChatId('main_'), false)
  assert.equal(main.isMainChatId('sess-a1'), false)
  assert.equal(main.isMainChatId(null), false)
  assert.equal(main.isMainChatId(undefined), false)
})

check('[1] botIdFromMainChatId round-trips', () => {
  assert.equal(main.botIdFromMainChatId('main'), 'default')
  assert.equal(main.botIdFromMainChatId('main_coder'), 'coder')
  assert.equal(main.botIdFromMainChatId('main2'), null)
  for (const botId of ['default', 'coder', 'bot-b']) {
    assert.equal(main.botIdFromMainChatId(main.mainChatId(botId)), botId)
  }
})

check('[1] resolveBotId precedence: explicit → session meta → id shape → default', () => {
  assert.equal(main.resolveBotId('botx', 'boty', 'main_botz'), 'botx')
  assert.equal(main.resolveBotId(undefined, 'boty', 'main_botz'), 'boty')
  assert.equal(main.resolveBotId(undefined, undefined, 'main_botz'), 'botz')
  assert.equal(main.resolveBotId(undefined, undefined, 'sess-a1'), 'default')
})

check('[1] renderer mirror (state/mainChat.ts) agrees with the host helpers', () => {
  assert.equal(rendererId.MAIN_CHAT_ID, main.MAIN_CHAT_ID)
  assert.equal(rendererId.DEFAULT_BOT_ID, botsTypes.DEFAULT_BOT_ID)
  for (const botId of ['default', 'coder', 'bot-b']) {
    assert.equal(rendererId.mainChatId(botId), main.mainChatId(botId), `mainChatId(${botId}) drifted`)
    assert.equal(rendererId.isMainChat(main.mainChatId(botId)), true)
    assert.equal(rendererId.botIdFromMainChatId(main.mainChatId(botId)), main.botIdFromMainChatId(main.mainChatId(botId)))
  }
  for (const id of ['main', 'main_coder', 'main2', 'main_', 'sess-a1', '', null, undefined]) {
    assert.equal(rendererId.isMainChat(id), main.isMainChatId(id), `isMainChat(${String(id)}) drifted`)
    assert.equal(rendererId.botIdFromMainChatId(id), main.botIdFromMainChatId(id), `botIdFromMainChatId(${String(id)}) drifted`)
  }
})

// ── 2. legacy index without botId defaults to `default`, byte-identical ─────
mkdirSync(join(sessionsDir, 'legacy'), { recursive: true })
writeFileSync(join(sessionsDir, 'legacy', 'transcript.jsonl'), '{"id":"m1","role":"user","content":"旧会话","createdAt":1}\n')
const legacyIndex = {
  version: 1,
  items: [
    {
      sessionId: 'sess-legacy',
      relativeDir: 'legacy',
      createdDate: '20260101',
      folderName: 'legacy',
      createdAt: 1,
      title: '旧会话',
    },
  ],
  deleted: [],
}
writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(legacyIndex))
const legacyBefore = sha(join(sessionsDir, 'index.json'))
store.setSessionsDataRoot(root)

check('[2] a pre-#249 row (no botId) is owned by `default`', () => {
  const entry = store.getSessionEntry('sess-legacy')
  assert.ok(entry, 'the legacy row must still be there')
  assert.equal(entry.botId, undefined, 'reading must not invent a botId field')
  assert.equal(store.sessionBotId('sess-legacy'), 'default')
  assert.equal(store.sessionBotIdOf(entry), 'default')
})

check('[2] legacy row: zero data loss (fields + file bytes unchanged)', () => {
  const listed = store.listIndexEntries()
  assert.deepEqual(listed.map((e) => e.sessionId), ['sess-legacy'])
  assert.equal(listed[0].title, '旧会话')
  assert.equal(listed[0].relativeDir, 'legacy')
  assert.equal(sha(join(sessionsDir, 'index.json')), legacyBefore, 'the index file must not be rewritten')
})

check('[2] bot-scoped list: `default` sees the legacy row, others do not', () => {
  assert.deepEqual(store.listIndexEntries('default').map((e) => e.sessionId), ['sess-legacy'])
  assert.deepEqual(store.listIndexEntries('coder'), [])
  assert.equal(store.listIndexEntries().length, 1, 'an omitted filter still means every bot')
})

// ── 3. per-bot main chat + child sessions on one host store ─────────────────
const mainCoder = store.ensureSessionDir('main_coder', 'coder first message', undefined, 'coder')
store.ensureSessionDir('main_botb', 'botb first message', undefined, 'botb')
store.ensureSessionDir('sess-a1', 'bot A child', undefined, 'bota')
store.ensureSessionDir('sess-b1', 'bot B child', undefined, 'botb')
store.ensureSessionDir('main', 'default first message')

check('[3] a custom bot main chat lives in `sessions/<id>` (stable, no timestamp)', () => {
  assert.equal(mainCoder.relativeDir, 'main_coder')
  assert.equal(mainCoder.folderName, 'main_coder')
  assert.equal(mainCoder.absolutePath, join(sessionsDir, 'main_coder'))
  assert.ok(existsSync(join(sessionsDir, 'main_coder')), 'the folder must exist')
  assert.equal(store.getSessionEntry('main_coder').botId, 'coder')
})

check('[3] `default` keeps `sessions/main` and writes no botId field', () => {
  const entry = store.getSessionEntry('main')
  assert.equal(entry.relativeDir, 'main')
  assert.equal(entry.botId, undefined, 'default must not stamp a field (legacy parity)')
  assert.equal(store.sessionBotId('main'), 'default')
})

check('[3] child sessions carry their bot; lists isolate per bot', () => {
  assert.deepEqual(store.listIndexEntries('bota').map((e) => e.sessionId).sort(), ['sess-a1'])
  assert.deepEqual(store.listIndexEntries('botb').map((e) => e.sessionId).sort(), ['main_botb', 'sess-b1'])
  assert.deepEqual(store.listIndexEntries('coder').map((e) => e.sessionId).sort(), ['main_coder'])
  assert.deepEqual(store.listIndexEntries('default').map((e) => e.sessionId).sort(), ['main', 'sess-legacy'])
})

check('[3] a normal session delete cannot remove a bot main chat', () => {
  const refused = store.deleteSessionDir('main_coder')
  assert.equal(refused.removed, false)
  assert.equal(refused.reason, 'main-chat')
  assert.ok(existsSync(join(sessionsDir, 'main_coder')), 'the folder must survive')
  assert.ok(store.getSessionEntry('main_coder'), 'the row must survive')
  // negative control: the same call on a child session really deletes.
  const child = store.ensureSessionDir('sess-coder-child', 'x', undefined, 'coder')
  assert.equal(store.deleteSessionDir('sess-coder-child').removed, true)
  assert.equal(existsSync(child.absolutePath), false)
})

// ── 4. renderer sidebar list isolates per bot ───────────────────────────────
const rowsIn = [
  { id: 'main', updatedAt: 10, title: 'Fatiao', sessionDir: 'main', folderName: 'main' },
  { id: 'main_coder', updatedAt: 11, title: 'Fatiao', sessionDir: 'main_coder', folderName: 'main_coder' },
  { id: 'main_botb', updatedAt: 12, title: 'Fatiao', sessionDir: 'main_botb', folderName: 'main_botb' },
  { id: 'sess-a1', updatedAt: 20, title: 'A', sessionDir: 'a1', folderName: 'a1', botId: 'bota' },
  { id: 'sess-b1', updatedAt: 21, title: 'B', sessionDir: 'b1', folderName: 'b1', botId: 'botb' },
  { id: 'sess-legacy', updatedAt: 5, title: 'old', sessionDir: 'legacy', folderName: 'legacy' },
]

check('[4] sidebarRows(botId) shows only that bot main chat + children', () => {
  const botb = sidebar.buildSidebarRows(rowsIn, { botId: 'botb' })
  assert.equal(botb.mainChat?.id, 'main_botb')
  assert.deepEqual(botb.rows.map((s) => s.id), ['sess-b1'])
  const coder = sidebar.buildSidebarRows(rowsIn, { botId: 'coder' })
  assert.equal(coder.mainChat?.id, 'main_coder')
  assert.deepEqual(coder.rows, [], 'a bot with no child session shows no rows')
})

check('[4] sidebarRows(default) keeps legacy rows (missing botId = default)', () => {
  const def = sidebar.buildSidebarRows(rowsIn, { botId: 'default' })
  assert.equal(def.mainChat?.id, 'main')
  assert.deepEqual(def.rows.map((s) => s.id).sort(), ['sess-legacy'])
})

check('[4] sidebarRows without a botId is unfiltered (old callers unchanged)', () => {
  const all = sidebar.buildSidebarRows(rowsIn, {})
  assert.equal(all.mainChat?.id, 'main')
  assert.deepEqual(all.rows.map((s) => s.id).sort(), ['sess-a1', 'sess-b1', 'sess-legacy'])
})

check('[4] sidebarSessionBotId uses row botId, then id shape, then default', () => {
  assert.equal(sidebar.sidebarSessionBotId({ id: 'main_botb' }), 'botb')
  assert.equal(sidebar.sidebarSessionBotId({ id: 'main' }), 'default')
  assert.equal(sidebar.sidebarSessionBotId({ id: 'sess-b1', botId: 'botb' }), 'botb')
  assert.equal(sidebar.sidebarSessionBotId({ id: 'sess-x' }), 'default')
})

// ── 5. search index: bot-scoped query ───────────────────────────────────────
const opened = search.openSearchIndex(root)
const files = {
  '/tmp/mb-a.jsonl': [{ id: 'am1', role: 'user', text: 'alpha quarterly report', createdAt: 1 }],
  '/tmp/mb-b.jsonl': [{ id: 'bm1', role: 'user', text: 'beta quarterly plan', createdAt: 2 }],
}
const sources = [
  { filePath: '/tmp/mb-a.jsonl', sessionDir: '/tmp/sa', sessionId: 'sess-a1', mtimeMs: 1000, size: 10 },
  { filePath: '/tmp/mb-b.jsonl', sessionDir: '/tmp/sb', sessionId: 'sess-b1', mtimeMs: 1000, size: 10 },
]

await checkAsync('[5] search index opens (sqlite payload present)', async () => {
  assert.equal(opened, true, 'openSearchIndex must return true')
})

await checkAsync('[5] refresh indexes both bots; scoped query only returns its own rows', async () => {
  const readMessages = async (f) => files[f.filePath] ?? []
  await search.refreshSearchIndex({ sources, readMessages, artifactMetas: [], loadArtifactDoc: async () => null })
  const all = search.querySearchIndex({ query: 'quarterly', kinds: ['message'] })
  assert.equal(all.items.length, 2, `unscoped query must see both bots (got ${all.items.length})`)
  const botb = search.querySearchIndex({ query: 'quarterly', kinds: ['message'], botId: 'botb' })
  assert.deepEqual(botb.items.map((h) => h.sessionId), ['sess-b1'])
  const bota = search.querySearchIndex({ query: 'quarterly', kinds: ['message'], botId: 'bota' })
  assert.deepEqual(bota.items.map((h) => h.sessionId), ['sess-a1'])
  const coder = search.querySearchIndex({ query: 'quarterly', kinds: ['message'], botId: 'coder' })
  assert.deepEqual(coder.items, [], 'a bot with no indexed session sees nothing')
})

// ── 6. cascade delete of one bot ────────────────────────────────────────────
const artifactStore = await import('../artifact/store.ts')
artifactStore.setArtifactDataRoot(root)
const botA = botsStore.createBot(root, { id: 'bota', name: 'Bot A' })
const botB = botsStore.createBot(root, { id: 'botb', name: 'Bot B' })

const runB = runRegistry.beginRun('main_botb', 'agent', 'botb')
assert.ok(runB, 'a live run for bot B')
let queuedResult = null
runRegistry.enqueue('sess-b1', {
  goal: 'queued while deleting',
  botId: 'botb',
  enqueuedAt: Date.now(),
  resolve: (v) => {
    queuedResult = v
  },
  reject: () => {},
})
const runA = runRegistry.beginRun('sess-a1', 'agent', 'bota')

let guardSawDeleting = false
const deps = {
  cancelRuns: (botId) => {
    // Step order proof: the `deleting` flag is up BEFORE any hook runs, so a
    // submission landing during the cascade is refused, not queued.
    assert.throws(() => lifecycle.assertBotAcceptingRuns(botId), /being deleted/)
    guardSawDeleting = true
    return hooks.cancelBotRuns(botId)
  },
  stopCronJobs: () => {},
  disconnectChannels: () => {},
  deleteSessions: (botId) => hooks.deleteBotSessions(botId),
  cleanupSearchAndArtifacts: (botId) => hooks.cleanupBotSearchAndArtifacts(botId),
}
const cascade = await lifecycle.deleteBot(root, 'botb', deps)

await checkAsync('[6] deleteBot(botb) completes the frozen step order', async () => {
  assert.equal(cascade.ok, true, JSON.stringify(cascade))
  assert.deepEqual(cascade.steps, [
    'mark-deleting',
    'cancel-runs',
    'stop-cron-jobs',
    'disconnect-channels',
    'delete-sessions',
    'cleanup-search-artifacts',
    'purge-credentials',
    'remove-bot-dir',
    'remove-bot-record',
  ])
  assert.equal(guardSawDeleting, true, 'assertBotAcceptingRuns must throw for the whole cascade')
})

check('[6] bot B runs are cancelled and its queued goal is refused (not hung)', () => {
  assert.equal(runB.status, 'cancelled')
  assert.equal(runRegistry.isRunning('main_botb'), false)
  assert.equal(runRegistry.queueLength('sess-b1'), 0, 'the queued goal must be dropped, not left behind')
  assert.ok(queuedResult, 'a dropped queued goal must be RESOLVED, never abandoned')
  assert.equal(queuedResult.ok, false)
  assert.equal(queuedResult.fatiaoCode, 'E_BOT_DELETING')
})

check('[6] bot B main + child sessions are gone from disk and the index', () => {
  assert.equal(existsSync(join(sessionsDir, 'main_botb')), false, 'main_botb folder must be removed')
  assert.equal(existsSync(join(sessionsDir, 'sess-b1')), false, 'child folder must be removed')
  assert.equal(store.getSessionEntry('main_botb'), null)
  assert.equal(store.getSessionEntry('sess-b1'), null)
  assert.deepEqual(store.listIndexEntries('botb'), [])
})

check('[6] child sessions are tombstoned (deletion finality), the main chat is not', () => {
  assert.equal(store.isSessionDeleted('sess-b1'), true, 'a deleted child session must never resurrect')
  assert.equal(
    store.isSessionDeleted('main_botb'),
    false,
    'the bot main chat id must stay reusable (a recreated bot gets a working main chat)',
  )
  const again = store.ensureSessionDir('main_botb', 'fresh botb', undefined, 'botb')
  assert.equal(again.recreated, false)
  assert.equal(again.relativeDir, 'main_botb')
})

await checkAsync('[6] bot B search rows are gone; bot A rows survive', async () => {
  const botb = search.querySearchIndex({ query: 'quarterly', kinds: ['message'], botId: 'botb' })
  assert.deepEqual(botb.items, [], `bot B rows must be removed (got ${JSON.stringify(botb.items.map((h) => h.sessionId))})`)
  const bota = search.querySearchIndex({ query: 'quarterly', kinds: ['message'], botId: 'bota' })
  assert.deepEqual(bota.items.map((h) => h.sessionId), ['sess-a1'])
})

check('[6] default + bot A are untouched (sessions, folders, records)', () => {
  assert.ok(existsSync(join(sessionsDir, 'main')), 'default main folder must survive')
  const a1 = store.getSessionEntry('sess-a1')
  assert.ok(a1, 'bot A child row must survive')
  assert.ok(existsSync(join(sessionsDir, a1.relativeDir)), 'bot A child folder must survive')
  assert.ok(store.getSessionEntry('main'), 'default main row must survive')
  assert.equal(store.sessionBotId('sess-a1'), 'bota')
  assert.ok(botsStore.getBot(root, 'bota'), 'bot A record must survive')
  assert.equal(Boolean(botsStore.getBot(root, 'botb')), false, 'bot B record is gone')
  assert.equal(existsSync(botsStore.botDir(root, 'botb')), false, 'bot B directory is gone')
})

check('[6] the untouched bot A run is still live', () => {
  assert.equal(runA.status, 'running', 'a bot A run must not be cancelled by a bot B delete')
  runRegistry.abortRun('sess-a1')
})

// ── cleanup ─────────────────────────────────────────────────────────────────
runRegistry.abortRun('main_botb')
lifecycle.resetDeleteBotState()
search.closeSearchIndex()
rmSync(root, { recursive: true, force: true })

console.log(`\nmultiBotSession.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
