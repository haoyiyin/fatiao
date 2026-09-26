#!/usr/bin/env node
// todo.selfcheck — the pack-owned todo tool + UI services, plain node (no Electron).
//
// Ports the coverage that lived in the host selfcheck
// (src/main/pluginHost/todoIpc.selfcheck.mjs): CRUD passthrough envelope,
// sessionId validation/isolation, fail-closed no-session, plus the pack-owned
// file snapshot and the emitSnapshot contract. The host capability gate
// (capabilityEnabled dataRoot 'todo') stays host-side and is NOT re-testable
// from a pack (the pack only loads when some enabled pack declares it).
//
// Run: node apps/desktop/resources/plugins/todo/todo.selfcheck.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createPiExtensions,
  executeTodo,
  TODO_TOOL_NAME,
} from './pi-extension.js'
import { register as registerBackend, todoListOp } from './backend.js'
import { clearState, createTodoStore, TODO_LOCK_FILE, TODO_STATE_FILE } from './todo-store.js'
import { applyTaskMutation } from './state-reducer.js'

const root = mkdtempSync(join(tmpdir(), 'fatiao-todo-selfcheck-'))

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failures += 1
  }
}

function sessionDir(sessionId) {
  const dir = join(root, sessionId)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeApi(sessionId) {
  const events = []
  const calls = []
  const api = {
    sessionId,
    events,
    calls,
    emitEvent: (e) => events.push(e),
    hostCall: async (name, args) => {
      calls.push({ name, args })
      if (name !== 'ensureSessionDir') throw new Error(`unexpected hostCall: ${name}`)
      return {
        sessionId: args.sessionId,
        absolutePath: sessionDir(args.sessionId),
        relativeDir: `x/${args.sessionId}`,
        createdDate: '20260101',
        folderName: 'x',
        recreated: false,
      }
    },
  }
  return api
}

function makePi() {
  const tools = new Map()
  return { tools, registerTool: (t) => tools.set(t.name, t) }
}

const run = (tool, params) => tool.execute('call-1', params)

const apiA = makeApi('sess-A')
const pi = makePi()
createPiExtensions(apiA).todo[0](pi)
const tool = pi.tools.get(TODO_TOOL_NAME)

// ── tool contract ──
check('tool name is todo', TODO_TOOL_NAME === 'todo')
check('extension registers exactly the todo tool', pi.tools.size === 1 && !!tool)
check('tool label is Todo', tool.label === 'Todo')
check(
  'tool description preserved verbatim',
  tool.description ===
    'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone. Use as the default workflow for multi-step tasks: break the task into steps first, mark one in_progress at a time, complete it immediately when done.',
)
check('prompt snippet preserved', tool.promptSnippet === 'Manage a task list to track multi-step progress')
check('prompt guidelines preserved (8)', Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length === 8)
check('parameters require action', Array.isArray(tool.parameters.required) && tool.parameters.required.includes('action'))
check('parameters carry the six actions', tool.parameters.properties.action.enum.join(',') === 'create,update,list,get,delete,clear')

// ── CRUD passthrough (mock-store assertions from todoIpc.selfcheck) ──
const text = (res) => res.content[0].text

{
  const add = await run(tool, { action: 'create', subject: 'do thing' })
  check('create: envelope + pending id=1', text(add) === 'Created #1: do thing (pending)' && add.details.tasks[0].status === 'pending')

  const list1 = await run(tool, { action: 'list' })
  check('list: returns the created task', text(list1) === '[pending] #1 do thing')

  const listFiltered = await run(tool, { action: 'list', status: 'completed' })
  check('list: status filter hides pending', text(listFiltered) === 'No tasks')

  const upd = await run(tool, { action: 'update', id: 1, status: 'in_progress', activeForm: 'writing tests' })
  check('update: transition text', text(upd) === 'Updated #1 (pending → in_progress)')
  check('update: activeForm shows on list line', (await run(tool, { action: 'list' })).content[0].text === '[in_progress] #1 do thing (writing tests)')

  const noop = await run(tool, { action: 'update', id: 1, status: 'in_progress' })
  check('update: no-change envelope', text(noop) === 'No change: #1 already matches the requested values (status: in_progress)')

  const badTransition = await run(tool, { action: 'update', id: 1, status: 'completed' })
  check('update: completed allowed', text(badTransition) === 'Updated #1 (in_progress → completed)')
  const illegal = await run(tool, { action: 'update', id: 1, status: 'pending' })
  check('update: illegal transition rejected', text(illegal) === 'Error: illegal transition completed → pending')

  const rm = await run(tool, { action: 'delete', id: 1 })
  check('delete: tombstone envelope', text(rm) === 'Deleted #1: do thing')
  check('list: hides deleted by default', text(await run(tool, { action: 'list' })) === 'No tasks')
  check('list: includeDeleted shows tombstone', text(await run(tool, { action: 'list', includeDeleted: true })) === '[deleted] #1 do thing')

  const add2 = await run(tool, { action: 'create', subject: 'second' })
  check('create: nextId advanced', text(add2) === 'Created #2: second (pending)')

  const badAdd = await run(tool, { action: 'create', subject: '   ' })
  check('create: empty subject rejected', text(badAdd) === 'Error: subject required for create')
  const badUpdate = await run(tool, { action: 'update', id: 999, status: 'in_progress' })
  check('update: unknown id rejected', text(badUpdate) === 'Error: #999 not found')
  const badRemove = await run(tool, { action: 'delete', id: 999 })
  check('delete: unknown id rejected', text(badRemove) === 'Error: #999 not found')

  const get = await run(tool, { action: 'get', id: 2 })
  check('get: detail lines', text(get) === '#2 [pending] second')
}

// ── blockedBy graph ──
{
  await run(tool, { action: 'create', subject: 'blocker' }) // #3
  const dep = await run(tool, { action: 'create', subject: 'dependent', blockedBy: [3] })
  check('create: blockedBy recorded', dep.details.tasks.find((t) => t.subject === 'dependent').blockedBy.join(',') === '3')
  const cycle = await run(tool, { action: 'update', id: 3, addBlockedBy: [4] })
  check('update: cycle rejected', text(cycle).includes('cycle'))
  const missingDep = await run(tool, { action: 'update', id: 4, addBlockedBy: [99] })
  check('update: unknown dependency rejected', text(missingDep) === 'Error: addBlockedBy: #99 not found')
}

// ── metadata + owner envelope ──
{
  const created = await run(tool, { action: 'create', subject: 'meta', metadata: { a: 1 }, owner: 'agent' })
  const id = created.details.tasks.find((t) => t.subject === 'meta').id
  const meta = await run(tool, { action: 'update', id, metadata: { a: null, b: 2 } })
  check('update: metadata null deletes key', meta.details.tasks.find((t) => t.id === id).metadata.b === 2 && meta.details.tasks.find((t) => t.id === id).metadata.a === undefined)
  const getMeta = await run(tool, { action: 'get', id })
  check('get: owner line', text(getMeta).includes('owner: agent'))
}

// ── fail-closed: no live session ──
{
  const none = await executeTodo({ action: 'list' }, null)
  check('no session: exact host envelope', text(none) === 'Error: no active run context for todo' && none.details.error === 'no active run context' && none.details.nextId === 1)
}

// ── emit snapshot contract ──
{
  const last = apiA.events[apiA.events.length - 1]
  check('emit: kind todo + nextId + tasks', last.kind === 'todo' && typeof last.nextId === 'number' && Array.isArray(last.tasks))
  check('emit: loader stamps identity (pack never sends sessionId)', !('sessionId' in last) && !('runId' in last))
  check('emit: deleted tombstones filtered out', last.tasks.every((t) => t.status !== 'deleted'))
  const blocked = apiA.events.find((e) => e.tasks.some((t) => t.blockedBy && t.blockedBy.length))
  check('emit: blockedBy projected', !!blocked)
  const active = apiA.events.find((e) => e.tasks.some((t) => t.activeForm))
  check('emit: activeForm projected', !!active)
}

// ── session-dir persistence (same path/shape as the host snapshot) ──
{
  const dir = sessionDir('sess-A')
  const raw = JSON.parse(readFileSync(join(dir, TODO_STATE_FILE), 'utf8'))
  check('persist: todo-state.json written in the session dir', Array.isArray(raw.tasks) && typeof raw.nextId === 'number' && typeof raw.ts === 'number')
  check('persist: snapshot only (no rich fields)', raw.tasks.every((t) => t.description === undefined && t.owner === undefined && t.metadata === undefined))
  check('hydrate: hostCall used ensureSessionDir with the session id', apiA.calls.every((c) => c.name === 'ensureSessionDir' && c.args.sessionId === 'sess-A'))

  clearState('sess-A')
  const rehydrated = await executeTodo({ action: 'list' }, 'sess-A')
  check('hydrate: memory cleared → session file restores tasks', rehydrated.content[0].text.includes('dependent'))
  const rehydratedIds = rehydrated.details.tasks.map((t) => t.id)
  check('hydrate: nextId restored (no id collisions)', rehydrated.details.nextId > Math.max(...rehydratedIds))
}

// ── per-session isolation ──
{
  const apiB = makeApi('sess-B')
  const piB = makePi()
  createPiExtensions(apiB).todo[0](piB)
  const toolB = piB.tools.get(TODO_TOOL_NAME)
  check('session B starts empty', text(await run(toolB, { action: 'list' })) === 'No tasks')
  await run(toolB, { action: 'create', subject: 'b-task' })
  const listB = await run(toolB, { action: 'list' })
  const listA = await executeTodo({ action: 'list' }, 'sess-A')
  check('session B isolated from A', listB.content[0].text === '[pending] #1 b-task' && !listA.content[0].text.includes('b-task'))
}

// ── resident-session freshness (loader re-binds api per run) ──
{
  const first = makeApi('sess-resident')
  const piR = makePi()
  createPiExtensions(first).todo[0](piR)
  const residentTool = piR.tools.get(TODO_TOOL_NAME)
  // A second run on the same resident session: fresh api, same session id.
  const second = makeApi('sess-resident')
  createPiExtensions(second)
  await run(residentTool, { action: 'create', subject: 'fresh emit' })
  check(
    'resident reuse: emit goes through the CURRENT run api',
    second.events.length > 0 && first.events.length === 0 && second.events[0].kind === 'todo',
  )
}

// ── FIX 8: two stores over one file (worker seat + main seat) ──
//
// The model tool (worker) and the dock services (main) each hold their own
// cache over the same session file. A cache that only bridged cold starts
// would keep serving a todo the other seat already cleared; the file must win
// whenever it is newer than the cache.
{
  const storeA = createTodoStore()
  const storeB = createTodoStore()
  const apiCross = makeApi('sess-cross')

  // Seat A (worker) creates a task → its cache + the file advance.
  const sa = await storeA.readState('sess-cross', apiCross)
  const created = applyTaskMutation(sa, 'create', { subject: 'from seat A' })
  storeA.setState('sess-cross', created.state)
  await storeA.persistState('sess-cross', created.state, apiCross)
  check(
    'cross-seat: B hydrates the snapshot A just wrote',
    (await storeB.readState('sess-cross', apiCross)).tasks.some((t) => t.subject === 'from seat A'),
  )

  // Seat B (dock) deletes the task → A's stale cache must converge on next read.
  const sb = await storeB.readState('sess-cross', apiCross)
  const removed = applyTaskMutation(sb, 'delete', { id: created.op.taskId })
  storeB.setState('sess-cross', removed.state)
  await storeB.persistState('sess-cross', removed.state, apiCross)
  check(
    'cross-seat: A re-reads B\'s newer snapshot (delete converges)',
    (await storeA.readState('sess-cross', apiCross)).tasks.length === 0,
  )

  // Reverse: A adds while B's cache is stale → B converges on the new file.
  const sa2 = await storeA.readState('sess-cross', apiCross)
  const created2 = applyTaskMutation(sa2, 'create', { subject: 'second from A' })
  storeA.setState('sess-cross', created2.state)
  await storeA.persistState('sess-cross', created2.state, apiCross)
  check(
    'cross-seat: B re-reads A\'s newer snapshot (add converges)',
    (await storeB.readState('sess-cross', apiCross)).tasks.some((t) => t.subject === 'second from A'),
  )

  // Raw file touch with a newer ts (the other seat wrote straight to disk).
  const crossFile = join(sessionDir('sess-cross'), TODO_STATE_FILE)
  writeFileSync(
    crossFile,
    JSON.stringify({ tasks: [{ id: 9, subject: 'touched by absent seat', status: 'pending' }], nextId: 10, ts: Date.now() + 1000 }),
  )
  check(
    'cross-seat: file newer than the cache wins even mid-run',
    (await storeA.readState('sess-cross', apiCross)).tasks.some((t) => t.id === 9),
  )

  // Own writes must NOT trigger re-read loops: the store remains served by its
  // cache between its own persist and the next read (identity, not just value).
  const ownRead = await storeA.readState('sess-cross', apiCross)
  check('cross-seat: own write does not invalidate the own cache entry', ownRead === (await storeA.readState('sess-cross', apiCross)))

  // A store's own write keeps its cache entry by IDENTITY: persistState records
  // the exact raw text it wrote, so the immediate next read is served from
  // memory instead of being re-parsed and rebuilt.
  {
    const ownStore = createTodoStore()
    const ownApi = makeApi('sess-own-write')
    const own = await ownStore.readState('sess-own-write', ownApi)
    own.tasks = [{ id: 1, subject: 'own wrote', status: 'pending' }]
    own.nextId = 2
    ownStore.setState('sess-own-write', own)
    await ownStore.persistState('sess-own-write', own, ownApi)
    check('cross-seat: own write keeps the cached snapshot identity', (await ownStore.readState('sess-own-write', ownApi)) === own)
  }

  // NTFS mtime is quantised (~1-15ms), so two seats writing the same file inside
  // one tick produce equal `ts` AND equal `mtimeMs`; an mtime-only tiebreak then
  // serves the stale cache. utimesSync pins mtime to a fixed value, making this
  // deterministic on ANY filesystem (ns-precision APFS included) and red before
  // the content-aware isNewer().
  {
    const twinStore = createTodoStore()
    const twinApi = makeApi('sess-twin')
    const twinPath = join(sessionDir('sess-twin'), TODO_STATE_FILE)
    const fixed = new Date(1_700_000_000_000)

    const c1 = { tasks: [{ id: 1, subject: 'C1 task', status: 'pending' }], nextId: 2, ts: 1000 }
    writeFileSync(twinPath, JSON.stringify(c1))
    utimesSync(twinPath, fixed, fixed) // pin ts=1000 + mtime, shared with C2 below
    const observed = await twinStore.readState('sess-twin', twinApi)
    check('cross-seat: twin read observes C1', observed.tasks.some((t) => t.subject === 'C1 task'))
    const mObserved = statSync(twinPath).mtimeMs

    const c2 = { tasks: [{ id: 7, subject: 'C2 task', status: 'pending' }], nextId: 8, ts: 1000 }
    writeFileSync(twinPath, JSON.stringify(c2))
    utimesSync(twinPath, fixed, fixed)
    check('cross-seat: twin rewrite has the SAME mtimeMs as the observed snapshot', statSync(twinPath).mtimeMs === mObserved)

    const converged = await twinStore.readState('sess-twin', twinApi)
    check(
      'cross-seat: same ts + same mtime still converges on changed content',
      converged.tasks.some((t) => t.subject === 'C2 task') && !converged.tasks.some((t) => t.subject === 'C1 task'),
    )
  }

  // Clock rollback: another seat's clock lags, so its rewrite carries a SMALLER
  // `ts` (and an arbitrary mtime) while the payload differs. The raw comparison
  // must still win — a `ts`-first short-circuit would return false and keep the
  // stale cache. Deterministic: no reliance on mtime granularity.
  {
    const skewStore = createTodoStore()
    const skewApi = makeApi('sess-skew')
    const skewPath = join(sessionDir('sess-skew'), TODO_STATE_FILE)

    writeFileSync(skewPath, JSON.stringify({ tasks: [{ id: 1, subject: 'skew C1', status: 'pending' }], nextId: 2, ts: 2000 }))
    utimesSync(skewPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    const skewFirst = await skewStore.readState('sess-skew', skewApi)
    check('cross-seat: skew read observes ts=2000 snapshot', skewFirst.tasks.some((t) => t.subject === 'skew C1'))

    writeFileSync(skewPath, JSON.stringify({ tasks: [{ id: 7, subject: 'skew C2', status: 'pending' }], nextId: 8, ts: 1000 }))
    utimesSync(skewPath, new Date(1_800_000_000_000), new Date(1_800_000_000_000))
    const skewConverged = await skewStore.readState('sess-skew', skewApi)
    check(
      'cross-seat: backwards ts (clock skew) still converges on changed content',
      skewConverged.tasks.some((t) => t.subject === 'skew C2') && !skewConverged.tasks.some((t) => t.subject === 'skew C1'),
    )
  }
}

// ── TASK D: advisory lock serialises the two seats' read-modify-write ──
//
// Without a lock both cycles read the empty file, then each persists its own
// result and the later write wins (the verifier's A-read/B-read/A-write,
// B-write probe). With the lock the second cycle cannot start its read until
// the first released, so it reads the first one's snapshot and both survive.
{
  const storeA = createTodoStore()
  const storeB = createTodoStore()
  const apiL = makeApi('sess-lock')
  const cycle = (store, action, params) =>
    store.withStateLock('sess-lock', apiL, async () => {
      const prev = await store.readState('sess-lock', apiL)
      const result = applyTaskMutation(prev, action, params)
      store.setState('sess-lock', result.state)
      await store.persistState('sess-lock', result.state, apiL)
      return result
    })

  await Promise.all([
    cycle(storeA, 'create', { subject: 'from A' }),
    cycle(storeB, 'create', { subject: 'from B' }),
  ])
  const lockDir = sessionDir('sess-lock')
  const finalRaw = JSON.parse(readFileSync(join(lockDir, TODO_STATE_FILE), 'utf8'))
  check(
    'lock: concurrent two-store creates both survive (no lost update)',
    finalRaw.tasks.some((t) => t.subject === 'from A') && finalRaw.tasks.some((t) => t.subject === 'from B'),
  )
  check('lock: released after the cycle', !existsSync(join(lockDir, TODO_LOCK_FILE)))

  // Stale lock (dead holder): broken after the conservative age, not waited on.
  const staleDir = sessionDir('sess-lock-stale')
  const stalePath = join(staleDir, TODO_LOCK_FILE)
  writeFileSync(stalePath, 'dead-holder')
  const past = new Date(Date.now() - 60_000)
  utimesSync(stalePath, past, past)
  let ranStale = false
  await storeA.withStateLock('sess-lock-stale', apiL, async () => { ranStale = true }, { waitMs: 500, retryMs: 10, staleMs: 1000 })
  check('lock: breaks a stale lock and still runs', ranStale && !existsSync(stalePath))

  // Held (fresh) lock: bounded wait, then the old unlocked write + a log.
  const heldDir = sessionDir('sess-lock-held')
  const heldPath = join(heldDir, TODO_LOCK_FILE)
  writeFileSync(heldPath, 'other-seat')
  let ranHeld = false
  const heldLogs = []
  const apiHeld = makeApi('sess-lock-held')
  apiHeld.log = (msg) => heldLogs.push(String(msg))
  const t0 = Date.now()
  await storeA.withStateLock('sess-lock-held', apiHeld, async () => { ranHeld = true }, { waitMs: 40, retryMs: 5, staleMs: 60_000 })
  check(
    'lock: contention falls back to the unlocked cycle (no hang) + logs',
    ranHeld && Date.now() - t0 < 2000 && heldLogs.some((m) => m.includes('lock unavailable')),
  )
  check("lock: fallback does not delete the other seat's lock", existsSync(heldPath))
}

// ── backend services (UI half port) ──
{
  const services = new Map()
  const hostCalls = []
  const bridge = {
    slug: 'todo',
    host: {
      call: async (name, args) => {
        hostCalls.push({ name, args })
        if (name !== 'ensureSessionDir') throw new Error(`unexpected host call ${name}`)
        return { sessionId: args.sessionId, absolutePath: sessionDir(args.sessionId), relativeDir: `x/${args.sessionId}`, createdDate: '20260101', folderName: 'x', recreated: false }
      },
    },
    registerService: (name, fn) => services.set(name, fn),
  }
  registerBackend(bridge)
  const call = (name, args) => services.get(name)(args)
  const reject = async (name, args) => {
    try {
      await call(name, args)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  check(
    'backend registers the four UI services',
    ['todoList', 'todoAdd', 'todoUpdate', 'todoRemove'].every((n) => services.has(n)),
  )
  check('backend list: fresh session is empty', (await call('todoList', { sessionId: 'sess-ui' })).tasks.length === 0)
  const added = await call('todoAdd', { sessionId: 'sess-ui', subject: 'ui task' })
  check('backend add: task envelope', added.task.id === 1 && added.task.status === 'pending')
  clearState('sess-ui')
  const crossPath = await executeTodo({ action: 'list' }, 'sess-ui')
  check('backend and tool share the session-dir snapshot', crossPath.content[0].text === '[pending] #1 ui task')
  const listed = await call('todoList', { sessionId: 'sess-ui' })
  check('backend list: sees the task', listed.tasks.length === 1 && listed.nextId === 2)
  const updated = await call('todoUpdate', { sessionId: 'sess-ui', id: 1, status: 'completed' })
  check('backend update: status changes', updated.task.status === 'completed')
  const midFile = JSON.parse(readFileSync(join(sessionDir('sess-ui'), TODO_STATE_FILE), 'utf8'))
  check('backend persists into the session dir', midFile.tasks.length === 1 && midFile.tasks[0].status === 'completed')
  const removed = await call('todoRemove', { sessionId: 'sess-ui', id: 1 })
  check('backend remove: tombstone id returned', removed.id === 1)
  check('backend list: tombstone hidden', (await call('todoList', { sessionId: 'sess-ui' })).tasks.length === 0)
  check('backend list: includeDeleted shows it', (await call('todoList', { sessionId: 'sess-ui', includeDeleted: true })).tasks.length === 1)

  const dir = sessionDir('sess-ui')
  clearState('sess-ui')
  const viaTool = await executeTodo({ action: 'list' }, 'sess-ui')
  check(
    'tool hydrates what the backend persisted (session-dir snapshot)',
    viaTool.content[0].text === 'No tasks' && viaTool.details.tasks.length === 0,
  )
  check('backend persisted snapshot shape in the session dir', Array.isArray(JSON.parse(readFileSync(join(dir, TODO_STATE_FILE), 'utf8')).tasks))

  // sessionId validation (todoIpc explicitTodoSessionId assertions)
  check('missing sessionId → no active todo session', (await reject('todoList', {})) === 'no active todo session')
  check('sessionId number → invalid', (await reject('todoList', { sessionId: 3 })) === 'invalid sessionId')
  check('sessionId empty → invalid', (await reject('todoList', { sessionId: '' })) === 'invalid sessionId')
  check('sessionId slash → invalid', (await reject('todoList', { sessionId: 'a/b' })) === 'invalid sessionId')
  check('sessionId backslash → invalid', (await reject('todoList', { sessionId: 'a\\b' })) === 'invalid sessionId')
  check('sessionId control char → invalid', (await reject('todoList', { sessionId: 'a\x00b' })) === 'invalid sessionId')
  check('sessionId >200 chars → invalid', (await reject('todoList', { sessionId: 'x'.repeat(201) })) === 'invalid sessionId')

  // reducer error strings surface through the service too
  check('backend add: empty subject throws reducer message', (await reject('todoAdd', { sessionId: 'sess-ui', subject: '' })) === 'subject: must be a non-empty string (max 2000)')
  check('backend update: unknown id throws', (await reject('todoUpdate', { sessionId: 'sess-ui', id: 99, status: 'completed' })) === '#99 not found')
  check('backend remove: unknown id throws', (await reject('todoRemove', { sessionId: 'sess-ui', id: 99 })) === '#99 not found')
  check('backend: capability-free op still validates the session', (await reject('todoAdd', { subject: 'x' })) === 'no active todo session')
}

rmSync(root, { recursive: true, force: true })

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
