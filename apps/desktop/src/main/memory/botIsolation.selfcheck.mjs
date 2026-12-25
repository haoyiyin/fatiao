// Host memory selfcheck — per-bot memory isolation (#250). Pure node, no Electron.
//
// Proves the four things the issue asks for:
//   1. `default` (or an omitted botId) keeps the legacy memory dir; every other
//      bot stores under `<dataRoot>/bots/<botId>/memory/`.
//   2. A memory written OR auto-learned under Bot A is returned for Bot A and is
//      never searchable/injected from Bot B or from `default`.
//   3. `deleteBotMemory` closes the partition's sqlite handles, removes Bot A's
//      dir, leaves `default` + Bot B intact, and refuses `default`.
//   4. Routing covers all four surfaces: prompt/tools (extension.ts), auto-learn
//      (memoryLearn.ts), the FTS index, and the host UI/ops helpers.
//
// Run: node --import tsx apps/desktop/src/main/memory/botIsolation.selfcheck.mjs

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

import {
  DEFAULT_BOT_ID,
  addMemoryEntry,
  assertSafeBotId,
  botIdFromSessionId,
  deleteBotMemory,
  findEntriesBySubstring,
  listMemoryEntries,
  memoryDirForBot,
  readSessionBotId,
  removeMemoryEntry,
  resolveBotId,
  sessionRootForBot,
  setMemoryIndexReconciler,
} from './memoryStore.ts'
import { openMemoryDb, setMemoryDatabase, closeMemoryDb } from './memoryDb.ts'
import { upsertMemory, searchMemories } from './memoryIndex.ts'
import { createExtensions, createHostMemoryExtension } from './extension.ts'
import { runEndLearn, resetMemoryLearn, onAssistantTurnEnd } from './memoryLearn.ts'
import {
  executeHostMemoryOps,
  listHostBotMemory,
  removeHostBotMemory,
} from './index.ts'

let pass = 0
let fail = 0
const failures = []

async function check(name, fn) {
  try {
    const r = await fn()
    if (r === false) throw new Error('returned false')
    pass++
  } catch (e) {
    fail++
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    console.error(`FAIL: ${name} — ${e instanceof Error ? e.message : String(e)}`)
  }
}

function toText(res) {
  return (res?.content ?? []).map((c) => c.text ?? '').join('\n')
}

let Database = null
try {
  Database = createRequire(import.meta.url)('better-sqlite3')
} catch {
  Database = null
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-memory-bot-'))
process.env.FATIAO_DATA_ROOT = tmp

const legacyDir = join(tmp, 'agent', 'plugins', 'memory', 'data')
const dirA = join(tmp, 'bots', 'botA', 'memory')
const dirB = join(tmp, 'bots', 'botB', 'memory')
mkdirSync(legacyDir, { recursive: true })

// One session index row, so the "session metadata" precedence step is real.
mkdirSync(join(tmp, 'sessions'), { recursive: true })
writeFileSync(
  join(tmp, 'sessions', 'index.json'),
  JSON.stringify({ version: 1, items: [{ sessionId: 'sess-owned', botId: 'botA' }], deleted: [] }),
)

/** Build an extension api for one session id and capture its registered tools. */
async function extFor(sessionId) {
  const tools = new Map()
  const api = {
    slug: 'memory',
    dataRoot: tmp,
    dataDir: legacyDir,
    sessionId,
    cwd: tmp,
    require: async (id) => {
      if (id === 'better-sqlite3') {
        if (!Database) throw new Error('unavailable')
        return { default: Database }
      }
      throw new Error(`denied: ${id}`)
    },
    hostCall: async (name) => {
      throw new Error(`no host in selfcheck: ${name}`)
    },
    log: () => {},
  }
  const ext = await createExtensions(api)
  const handlers = new Map()
  ext.memory[0]({
    registerTool: (t) => tools.set(t.name, t),
    on: (ev, fn) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
  })
  return { tools, handlers }
}

const memoryOf = (dir, preview) => listMemoryEntries(dir).entries.some((e) => e.preview === preview)

try {
  // ── 1. Partition paths ──────────────────────────────────────────
  await check('path: default bot keeps the legacy memory dir', () =>
    memoryDirForBot(tmp, 'default', legacyDir) === legacyDir)
  await check('path: omitted / null / empty botId all mean default', () =>
    memoryDirForBot(tmp, undefined, legacyDir) === legacyDir &&
    memoryDirForBot(tmp, null, legacyDir) === legacyDir &&
    memoryDirForBot(tmp, '', legacyDir) === legacyDir)
  await check('path: custom bot → <dataRoot>/bots/<botId>/memory', () =>
    memoryDirForBot(tmp, 'botA', legacyDir) === dirA)
  await check('path: session root default = dataRoot, custom = <dataRoot>/bots/<id>', () =>
    sessionRootForBot(tmp, 'default') === join(tmp) && sessionRootForBot(tmp, 'botA') === join(tmp, 'bots', 'botA'))
  await check('path: safe ids accepted', () => {
    for (const id of ['botA', 'A-b_9', 'x'.repeat(64)]) assertSafeBotId(id)
    return true
  })
  await check('path: traversal / separator / empty / overlong / dotted ids rejected', () => {
    const bad = ['../evil', '..', 'a/b', 'a\\b', '', ' ', ' x', 'x ', 'a.b', 'a b', 'x'.repeat(65), 'é']
    let rejected = 0
    for (const id of bad) {
      try {
        assertSafeBotId(id)
      } catch {
        rejected++
      }
    }
    return rejected === bad.length
  })

  // ── 2. botId resolution precedence ──────────────────────────────
  await check('resolve: explicit param wins over index row and id shape', () =>
    resolveBotId('botB', 'main_botA', tmp) === 'botB')
  await check('resolve: session index row wins over the id shape', () =>
    resolveBotId(undefined, 'sess-owned', tmp) === 'botA')
  await check('resolve: main_<botId> shape', () =>
    botIdFromSessionId('main_botA') === 'botA' &&
    botIdFromSessionId('main') === 'default' &&
    botIdFromSessionId('sess-plain') === null &&
    resolveBotId(undefined, 'main_botC', tmp) === 'botC')
  await check('resolve: unknown session → default', () => resolveBotId(undefined, 'sess-plain', tmp) === 'default')
  await check('resolve: unsafe explicit id throws instead of reading a partition', () => {
    let threw = false
    try {
      resolveBotId('../evil', 'main_botA', tmp)
    } catch {
      threw = true
    }
    return threw
  })
  await check('resolve: index read soft-fails on garbage / missing file', () => {
    const other = mkdtempSync(join(tmpdir(), 'fatiao-memory-bot-bad-'))
    try {
      mkdirSync(join(other, 'sessions'), { recursive: true })
      writeFileSync(join(other, 'sessions', 'index.json'), '{not json')
      return readSessionBotId(other, 'x') === null && resolveBotId(undefined, 'x', other) === 'default'
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  // ── 3. Store + FTS stay inside one partition ────────────────────
  await check('store: entries written to Bot A never appear in default or Bot B', () => {
    addMemoryEntry(dirA, 'memory', 'BOT_A_SECRET_FACT', { metadata: { created: '2024-01-01T00:00:00.000Z' } })
    addMemoryEntry(dirB, 'memory', 'BOT_B_FACT', { metadata: { created: '2024-01-01T00:00:00.000Z' } })
    addMemoryEntry(dirB, 'memory', 'BOT_B_REMOVABLE', { metadata: { created: '2024-01-01T00:00:00.000Z' } })
    return (
      memoryOf(dirA, 'BOT_A_SECRET_FACT') &&
      !memoryOf(legacyDir, 'BOT_A_SECRET_FACT') &&
      !memoryOf(dirB, 'BOT_A_SECRET_FACT') &&
      !memoryOf(dirA, 'BOT_B_FACT')
    )
  })
  await check('store: Bot A memory lives at <dataRoot>/bots/botA/memory/MEMORY.md', () =>
    existsSync(join(dirA, 'MEMORY.md')) &&
    readFileSync(join(dirA, 'MEMORY.md'), 'utf8').includes('BOT_A_SECRET_FACT') &&
    !existsSync(join(legacyDir, 'MEMORY.md')))

  await check('index: FTS search is partitioned (A finds, B/default do not)', () => {
    if (!Database) return true
    setMemoryDatabase(Database)
    upsertMemory(dirA, { target: 'memory', content: 'BOT_A_SECRET_FACT' })
    upsertMemory(dirB, { target: 'memory', content: 'BOT_B_FACT' })
    const a = searchMemories(dirA, { query: 'BOT_A_SECRET_FACT' })
    const b = searchMemories(dirB, { query: 'BOT_A_SECRET_FACT' })
    const d = searchMemories(legacyDir, { query: 'BOT_A_SECRET_FACT' })
    return a.ok && a.results.length === 1 && b.ok && b.results.length === 0 && d.ok && d.results.length === 0
  })

  await check('store: remove passes the owning dir to the FTS reconciler', () => {
    const dirRecon = join(tmp, 'bots', 'botRecon', 'memory')
    addMemoryEntry(dirRecon, 'memory', 'RECON_FACT', { metadata: { created: '2024-01-01T00:00:00.000Z' } })
    const seen = []
    setMemoryIndexReconciler((dir, target, content) => {
      seen.push([dir, target, content])
      return true
    })
    const [match] = findEntriesBySubstring(dirRecon, 'memory', 'RECON_FACT')
    removeMemoryEntry(dirRecon, 'memory', match.raw)
    setMemoryIndexReconciler(null)
    return seen.length === 1 && seen[0][0] === dirRecon && seen[0][1] === 'memory'
  })

  // ── 4. Extension (prompt + tools) routes by session ─────────────
  const botAExt = await extFor('main_botA')
  await check('extension: Bot A tool write lands in Bot A partition', async () => {
    const res = await botAExt.tools.get('memory').execute('t1', { action: 'add', target: 'memory', content: 'BOT_A_TOOL_FACT' })
    return toText(res).startsWith('Memory entry added') && memoryOf(dirA, 'BOT_A_TOOL_FACT') && !memoryOf(legacyDir, 'BOT_A_TOOL_FACT')
  })
  await check('extension: Bot A prompt carries its own core memory and no other bot\'s memory', () => {
    const [hook] = botAExt.handlers.get('before_agent_start')
    const { systemPrompt } = hook({ prompt: 'hi', systemPrompt: 'BASE' })
    return systemPrompt.includes('## Memory (Auto-Learn)') &&
      systemPrompt.includes('BOT_A_SECRET_FACT') &&
      !systemPrompt.includes('BOT_B_FACT')
  })

  const botBExt = await extFor('main_botB')
  await check('extension: Bot A fact is NOT searchable from Bot B', async () => {
    const res = await botBExt.tools.get('memory_search').execute('t2', { query: 'BOT_A_SECRET_FACT' })
    const text = toText(res)
    return !text.includes('BOT_A_SECRET_FACT') && (text.includes('No matching') || text.includes('Found 0'))
  })
  await check('extension: Bot A fact is NOT searchable from default', async () => {
    const defExt = await extFor('sess-plain')
    const res = await defExt.tools.get('memory_search').execute('t3', { query: 'BOT_A_SECRET_FACT' })
    return !toText(res).includes('BOT_A_SECRET_FACT')
  })
  await check('extension: default session writes into the legacy dir', async () => {
    const defExt = await extFor('sess-plain')
    await defExt.tools.get('memory').execute('t4', { action: 'add', target: 'user', content: 'DEFAULT_FACT' })
    return memoryOf(legacyDir, 'DEFAULT_FACT') && !memoryOf(dirA, 'DEFAULT_FACT') && !memoryOf(dirB, 'DEFAULT_FACT')
  })
  await check('extension: plain session id is routed by its index row', async () => {
    const ownedExt = await extFor('sess-owned')
    await ownedExt.tools.get('memory').execute('t5', { action: 'add', target: 'memory', content: 'BOT_A_INDEXED_FACT' })
    return memoryOf(dirA, 'BOT_A_INDEXED_FACT') && !memoryOf(legacyDir, 'BOT_A_INDEXED_FACT')
  })
  await check('extension: session_search walks only the owning bot session root', async () => {
    const seed = (root, text) => {
      const dir = join(root, 'sessions', '20240101', '120000', 'transcripts')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 't.jsonl'), JSON.stringify({ role: 'user', content: text }) + '\n')
    }
    seed(tmp, 'DEFAULT_SESSION_SECRET')
    seed(join(tmp, 'bots', 'botA'), 'BOT_A_SESSION_SECRET')
    const own = toText(await botAExt.tools.get('session_search').execute('t6', { query: 'BOT_A_SESSION_SECRET' }))
    const other = toText(await botAExt.tools.get('session_search').execute('t6b', { query: 'DEFAULT_SESSION_SECRET' }))
    const plain = (s) => s.replace(/\\/g, '')
    if (!Database) return !plain(other).includes('DEFAULT_SESSION_SECRET')
    return plain(own).includes('BOT_A_SESSION_SECRET') && !plain(own).includes('DEFAULT_SESSION_SECRET') && !plain(other).includes('DEFAULT_SESSION_SECRET')
  })

  // ── 5. Auto-learn follows the same partition ────────────────────
  await check('learn: runEndLearn writes into the owning bot dir only', async () => {
    resetMemoryLearn('sess-owned')
    const deps = {
      sessionId: 'sess-owned',
      dataDir: dirA,
      dataRoot: tmp,
      botId: 'botA',
      sessionRoot: sessionRootForBot(tmp, 'botA'),
      completeSimple: async () => '[{"action":"add","target":"memory","content":"BOT_A_LEARNED_FACT"}]',
    }
    for (let i = 0; i < 6; i++) onAssistantTurnEnd(deps, `assistant turn ${i}`)
    await runEndLearn(deps, 'goal\nassistant text')
    return memoryOf(dirA, 'BOT_A_LEARNED_FACT') && !memoryOf(dirB, 'BOT_A_LEARNED_FACT') && !memoryOf(legacyDir, 'BOT_A_LEARNED_FACT')
  })
  await check('learn: Bot B search cannot see Bot A learned memory', async () => {
    const res = await botBExt.tools.get('memory_search').execute('t7', { query: 'BOT_A_LEARNED_FACT' })
    return !toText(res).includes('BOT_A_LEARNED_FACT')
  })

  // ── 6. Host UI helpers accept an optional botId ──────────────────
  await check('host helpers: list defaults to the legacy partition', () => {
    const value = listHostBotMemory(tmp)
    return value.entries.some((e) => e.preview === 'DEFAULT_FACT') &&
      !value.entries.some((e) => e.preview === 'BOT_A_SECRET_FACT')
  })
  await check('host helpers: list(dataRoot, botId) reads that bot partition only', () => {
    const a = listHostBotMemory(tmp, 'botA')
    const b = listHostBotMemory(tmp, 'botB')
    return a.entries.some((e) => e.preview === 'BOT_A_SECRET_FACT') &&
      !a.entries.some((e) => e.preview === 'BOT_B_FACT') &&
      b.entries.some((e) => e.preview === 'BOT_B_FACT') &&
      !b.entries.some((e) => e.preview === 'BOT_A_SECRET_FACT')
  })
  await check('host ops: readTarget is per-bot', async () => {
    const a = await executeHostMemoryOps(tmp, { op: 'readTarget', target: 'memory', botId: 'botA' })
    const d = await executeHostMemoryOps(tmp, { op: 'readTarget', target: 'memory' })
    return String(a ?? '').includes('BOT_A_SECRET_FACT') && !String(d ?? '').includes('BOT_A_SECRET_FACT')
  })
  await check('host helpers: remove(dataRoot, botId, ...) touches only that partition', () => {
    const [entry] = listHostBotMemory(tmp, 'botB').entries.filter((e) => e.preview === 'BOT_B_REMOVABLE')
    removeHostBotMemory(tmp, 'botB', entry.target, entry.content)
    return !memoryOf(dirB, 'BOT_B_REMOVABLE') && memoryOf(dirA, 'BOT_A_SECRET_FACT') && memoryOf(dirB, 'BOT_B_FACT')
  })
  await check('host helpers: unsafe botId is rejected, not silently defaulted', () => {
    let threw = false
    try {
      listHostBotMemory(tmp, '../evil')
    } catch {
      threw = true
    }
    return threw
  })
  await check('host ops: closeMemoryDb available to close every partition handle', () => typeof closeMemoryDb === 'function')

  // ── 6b. createHostMemoryExtension + executeHostMemoryOps partition ──
  const hostBotId = 'hostIso'
  const hostDir = join(tmp, 'bots', hostBotId, 'memory')
  {
    await check('host extension: default partition vs custom bot partition', async () => {
      const makePi = () => {
        const tools = new Map()
        const handlers = new Map()
        return {
          tools,
          handlers,
          pi: {
            registerTool: (t) => tools.set(t.name, t),
            on: (ev, fn) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
          },
        }
      }
      const defCap = makePi()
      const defInstall = await createHostMemoryExtension({ dataRoot: tmp, sessionId: 'sess-host-def' })
      defInstall(defCap.pi)
      await defCap.tools.get('memory').execute('h1', {
        action: 'add',
        target: 'memory',
        content: 'HOST_ISO_DEFAULT_FACT',
      })

      const botCap = makePi()
      const botInstall = await createHostMemoryExtension({
        dataRoot: tmp,
        botId: hostBotId,
        sessionId: 'sess-host-bot',
      })
      botInstall(botCap.pi)
      await botCap.tools.get('memory').execute('h2', {
        action: 'add',
        target: 'memory',
        content: 'HOST_ISO_BOT_FACT',
      })

      return (
        memoryOf(legacyDir, 'HOST_ISO_DEFAULT_FACT') &&
        !memoryOf(hostDir, 'HOST_ISO_DEFAULT_FACT') &&
        memoryOf(hostDir, 'HOST_ISO_BOT_FACT') &&
        !memoryOf(legacyDir, 'HOST_ISO_BOT_FACT')
      )
    })

    await check('host ops: execute/readTarget isolates default and custom bot', async () => {
      await executeHostMemoryOps(tmp, {
        op: 'execute',
        ops: [{ action: 'add', target: 'memory', content: 'HOST_OPS_ISO_DEFAULT' }],
      })
      await executeHostMemoryOps(tmp, {
        op: 'execute',
        botId: hostBotId,
        ops: [{ action: 'add', target: 'memory', content: 'HOST_OPS_ISO_BOT' }],
      })
      const defText = String(await executeHostMemoryOps(tmp, { op: 'readTarget', target: 'memory' }))
      const botText = String(
        await executeHostMemoryOps(tmp, { op: 'readTarget', target: 'memory', botId: hostBotId }),
      )
      return (
        defText.includes('HOST_OPS_ISO_DEFAULT') &&
        !defText.includes('HOST_OPS_ISO_BOT') &&
        botText.includes('HOST_OPS_ISO_BOT') &&
        !botText.includes('HOST_OPS_ISO_DEFAULT')
      )
    })
  }

  // ── 7. deleteBotMemory ──────────────────────────────────────────
  await check('delete: refuses the default bot', () => {
    const r = deleteBotMemory(tmp, DEFAULT_BOT_ID)
    return r.ok === false && existsSync(legacyDir) && memoryOf(legacyDir, 'DEFAULT_FACT')
  })
  await check('delete: unsafe botId throws', () => {
    let threw = false
    try {
      deleteBotMemory(tmp, '../evil')
    } catch {
      threw = true
    }
    return threw
  })
  await check('delete: closes Bot A handles and leaves Bot B handle open', () => {
    class FakeDb {
      constructor(p) {
        this.path = p
        this.open = true
        this.closeCalls = 0
      }
      exec() {}
      close() {
        this.closeCalls += 1
        this.open = false
      }
    }
    closeMemoryDb()
    setMemoryDatabase(FakeDb)
    const dbA = openMemoryDb(dirA)
    const dbB = openMemoryDb(dirB)
    const r = deleteBotMemory(tmp, 'botA')
    const closedA = dbA.open === false && dbA.closeCalls === 1
    const untouchedB = dbB.open === true && dbB.closeCalls === 0
    setMemoryDatabase(null)
    closeMemoryDb()
    return r.ok === true && r.removed === true && closedA && untouchedB
  })
  await check('delete: removes Bot A dir, leaves default + Bot B intact', () =>
    !existsSync(dirA) &&
    memoryOf(legacyDir, 'DEFAULT_FACT') &&
    existsSync(legacyDir) &&
    existsSync(dirB) &&
    readFileSync(join(dirB, 'MEMORY.md'), 'utf8').includes('BOT_B_FACT'))
  await check('delete: idempotent (second call is still ok)', () => {
    const r = deleteBotMemory(tmp, 'botA')
    return r.ok === true && r.removed === true
  })
  await check('delete: default with force:true closes handles and removes legacy dir only', () => {
    class FakeDb {
      constructor(p) {
        this.path = p
        this.open = true
        this.closeCalls = 0
      }
      exec() {}
      close() {
        this.closeCalls += 1
        this.open = false
      }
    }
    closeMemoryDb()
    setMemoryDatabase(FakeDb)
    const dbLegacy = openMemoryDb(legacyDir)
    const dbB = openMemoryDb(dirB)
    const r = deleteBotMemory(tmp, DEFAULT_BOT_ID, { force: true })
    const closedLegacy = dbLegacy.open === false && dbLegacy.closeCalls === 1
    const untouchedB = dbB.open === true && dbB.closeCalls === 0
    setMemoryDatabase(null)
    closeMemoryDb()
    return (
      r.ok === true &&
      r.removed === true &&
      closedLegacy &&
      untouchedB &&
      !existsSync(legacyDir) &&
      existsSync(dirB) &&
      readFileSync(join(dirB, 'MEMORY.md'), 'utf8').includes('BOT_B_FACT')
    )
  })
  await check('delete: default with force:true honours legacyDir override', () => {
    const custom = mkdtempSync(join(tmpdir(), 'fatiao-memory-default-legacy-'))
    try {
      mkdirSync(custom, { recursive: true })
      writeFileSync(join(custom, 'MEMORY.md'), 'CUSTOM\n')
      const r = deleteBotMemory(tmp, DEFAULT_BOT_ID, { force: true, legacyDir: custom })
      return r.ok === true && r.removed === true && !existsSync(custom) && existsSync(dirB)
    } finally {
      rmSync(custom, { recursive: true, force: true })
    }
  })
} finally {
  closeMemoryDb()
  setMemoryDatabase(null)
  rmSync(tmp, { recursive: true, force: true })
  delete process.env.FATIAO_DATA_ROOT
}

console.log(`\nbotIsolation.selfcheck: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  for (const f of failures) console.error(`  · ${f}`)
  process.exit(1)
}
