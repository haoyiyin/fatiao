#!/usr/bin/env node
/**
 * hostTodo selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/todo/hostTodo.selfcheck.mjs
 *
 * Migrates the pack todo selfcheck's CRUD, validation, per-session isolation,
 * persistence/lock/lock-reclaim assertions to the host modules, plus reload
 * replay from todo-state.json, pluginEvents `todo:updated`, and IPC handlers.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TODO_TOOL_NAME,
  TODO_TOOL_DESCRIPTION,
  TODO_TOOL_PARAMETERS,
  TODO_PROMPT_SNIPPET,
  TODO_PROMPT_GUIDELINES,
  executeHostTodo,
  todoListOp,
  todoAddOp,
  todoUpdateOp,
  todoRemoveOp,
  createHostTodoExtension,
  registerTodoIpc,
} from './tool.ts'
import { clearState, createTodoStore, readState, TODO_LOCK_FILE, TODO_STATE_FILE } from './store.ts'
import { applyTaskMutation } from './reducer.ts'
import { buildToolResult } from './envelope.ts'
import { pluginEvents } from '../pluginEvents.ts'

const root = mkdtempSync(join(tmpdir(), 'fatiao-host-todo-'))

let failures = 0
let passed = 0
const check = (name, cond) => {
  if (cond) {
    passed++
    console.log('PASS ', name)
  } else {
    console.log('FAIL ', name)
    failures += 1
  }
}

function sessionDir(sessionId) {
  const dir = join(root, sessionId)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeCtx(sessionId) {
  const events = []
  const calls = []
  const ctx = {
    sessionId,
    events,
    calls,
    host: {
      call: async (name, args) => {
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
    },
    emitAgentEvent: (e) => events.push(e),
    log: () => {},
  }
  return ctx
}
function hapiFor(ctx) {
  return {
    hostCall: (name, args) => ctx.host.call(name, args),
    log: ctx.log,
    emit: (e) => ctx.emitAgentEvent(e),
  }
}

const runOn = (ctx, sessionId, params) => executeHostTodo(params, ctx, { sessionId, seat: 'main' })
const text = (res) => (typeof res === 'string' ? res : res.content[0].text)
const stateFor = (ctx, sessionId) => readState(sessionId, hapiFor(ctx))

// ── tool contract ──
check('tool name is todo', TODO_TOOL_NAME === 'todo')
check(
  'tool description preserved verbatim',
  TODO_TOOL_DESCRIPTION ===
    'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone. Use as the default workflow for multi-step tasks: break the task into steps first, mark one in_progress at a time, complete it immediately when done.',
)
check('prompt snippet preserved', TODO_PROMPT_SNIPPET === 'Manage a task list to track multi-step progress')
check('prompt guidelines preserved (8)', Array.isArray(TODO_PROMPT_GUIDELINES) && TODO_PROMPT_GUIDELINES.length === 8)
check('parameters require action', Array.isArray(TODO_TOOL_PARAMETERS.required) && TODO_TOOL_PARAMETERS.required.includes('action'))
check('parameters carry the six actions', TODO_TOOL_PARAMETERS.properties.action.enum.join(',') === 'create,update,list,get,delete,clear')
check('parameters carry blockedBy/addBlockedBy/removeBlockedBy arrays', ['blockedBy', 'addBlockedBy', 'removeBlockedBy'].every((k) => TODO_TOOL_PARAMETERS.properties[k].type === 'array'))
check('parameters carry the metadata object', TODO_TOOL_PARAMETERS.properties.metadata.type === 'object')

// extension registration
{
  const registered = []
  createHostTodoExtension()({ registerTool: (t) => registered.push(t) })
  check('extension registers exactly the todo tool', registered.length === 1 && registered[0].name === TODO_TOOL_NAME)
  check('registered tool is executable', typeof registered[0].execute === 'function')
}

const ctxA = makeCtx('sess-A')
const run = (params) => runOn(ctxA, 'sess-A', params)

// ── CRUD passthrough ──
{
  const add = await run({ action: 'create', subject: 'do thing' })
  check('create: envelope + pending id=1', text(add) === 'Created #1: do thing (pending)' && (await stateFor(ctxA, 'sess-A')).tasks[0].status === 'pending')

  const list1 = await run({ action: 'list' })
  check('list: returns the created task', text(list1) === '[pending] #1 do thing')

  const listFiltered = await run({ action: 'list', status: 'completed' })
  check('list: status filter hides pending', text(listFiltered) === 'No tasks')

  const upd = await run({ action: 'update', id: 1, status: 'in_progress', activeForm: 'writing tests' })
  check('update: transition text', text(upd) === 'Updated #1 (pending → in_progress)')
  check('update: activeForm shows on list line', text(await run({ action: 'list' })) === '[in_progress] #1 do thing (writing tests)')

  const noop = await run({ action: 'update', id: 1, status: 'in_progress' })
  check('update: no-change envelope', text(noop) === 'No change: #1 already matches the requested values (status: in_progress)')

  const badTransition = await run({ action: 'update', id: 1, status: 'completed' })
  check('update: completed allowed', text(badTransition) === 'Updated #1 (in_progress → completed)')
  const illegal = await run({ action: 'update', id: 1, status: 'pending' })
  check('update: illegal transition rejected', text(illegal) === 'Error: illegal transition completed → pending')

  const rm = await run({ action: 'delete', id: 1 })
  check('delete: tombstone envelope', text(rm) === 'Deleted #1: do thing')
  check('list: hides deleted by default', text(await run({ action: 'list' })) === 'No tasks')
  check('list: includeDeleted shows tombstone', text(await run({ action: 'list', includeDeleted: true })) === '[deleted] #1 do thing')

  const add2 = await run({ action: 'create', subject: 'second' })
  check('create: nextId advanced', text(add2) === 'Created #2: second (pending)')

  const badAdd = await run({ action: 'create', subject: '   ' })
  check('create: empty subject rejected', text(badAdd) === 'Error: subject required for create')
  const badUpdate = await run({ action: 'update', id: 999, status: 'in_progress' })
  check('update: unknown id rejected', text(badUpdate) === 'Error: #999 not found')
  const badRemove = await run({ action: 'delete', id: 999 })
  check('delete: unknown id rejected', text(badRemove) === 'Error: #999 not found')

  const get = await run({ action: 'get', id: 2 })
  check('get: detail lines', text(get) === '#2 [pending] second')
}

// ── blockedBy graph ──
{
  await run({ action: 'create', subject: 'blocker' }) // #3
  await run({ action: 'create', subject: 'dependent', blockedBy: [3] })
  check('create: blockedBy recorded', (await stateFor(ctxA, 'sess-A')).tasks.find((t) => t.subject === 'dependent').blockedBy.join(',') === '3')
  const cycle = await run({ action: 'update', id: 3, addBlockedBy: [4] })
  check('update: cycle rejected', text(cycle).includes('cycle'))
  const missingDep = await run({ action: 'update', id: 4, addBlockedBy: [99] })
  check('update: unknown dependency rejected', text(missingDep) === 'Error: addBlockedBy: #99 not found')
}

// ── metadata + owner envelope ──
{
  await run({ action: 'create', subject: 'meta', metadata: { a: 1 }, owner: 'agent' })
  const id = (await stateFor(ctxA, 'sess-A')).tasks.find((t) => t.subject === 'meta').id
  await run({ action: 'update', id, metadata: { a: null, b: 2 } })
  const state = await stateFor(ctxA, 'sess-A')
  check('update: metadata null deletes key', state.tasks.find((t) => t.id === id).metadata.b === 2 && state.tasks.find((t) => t.id === id).metadata.a === undefined)
  const getMeta = await run({ action: 'get', id })
  check('get: owner line', text(getMeta).includes('owner: agent'))
}

// ── fail-closed: no live run context ──
{
  const none = await executeHostTodo({ action: 'list' }, ctxA, { sessionId: null })
  check('no session: exact host error text', text(none) === 'Error: no active run context for todo')
  const viaTool = await runOn(ctxA, null, { action: 'list' })
  check('no session: tool path is the same envelope', text(viaTool) === 'Error: no active run context for todo')
}

// ── emit snapshot contract + todo:updated ──
{
  const last = ctxA.events[ctxA.events.length - 1]
  check('emit: kind todo + nextId + tasks', last.kind === 'todo' && typeof last.nextId === 'number' && Array.isArray(last.tasks))
  check('emit: loader stamps identity (host never sends sessionId)', !('sessionId' in last) && !('runId' in last))
  check('emit: deleted tombstones filtered out', last.tasks.every((t) => t.status !== 'deleted'))
  const blocked = ctxA.events.find((e) => e.tasks.some((t) => t.blockedBy && t.blockedBy.length))
  check('emit: blockedBy projected', !!blocked)
  const active = ctxA.events.find((e) => e.tasks.some((t) => t.activeForm))
  check('emit: activeForm projected', !!active)

  const bus = []
  const origEmit = pluginEvents.emit.bind(pluginEvents)
  pluginEvents.emit = (name, payload) => {
    bus.push({ name, payload })
    return origEmit(name, payload)
  }
  try {
    await run({ action: 'create', subject: 'bus event' })
  } finally {
    pluginEvents.emit = origEmit
  }
  const upd = bus.find((b) => b.name === 'todo:updated')
  check(
    'pluginEvents todo:updated emitted with sessionId/tasks/nextId',
    !!upd && upd.payload.sessionId === 'sess-A' && Array.isArray(upd.payload.tasks) && typeof upd.payload.nextId === 'number',
  )
}

// ── session-dir persistence + reload replay ──
{
  const dir = sessionDir('sess-A')
  const raw = JSON.parse(readFileSync(join(dir, TODO_STATE_FILE), 'utf8'))
  check('persist: todo-state.json written in the session dir', Array.isArray(raw.tasks) && typeof raw.nextId === 'number' && typeof raw.ts === 'number')
  check('persist: snapshot only (no rich fields)', raw.tasks.every((t) => t.description === undefined && t.owner === undefined && t.metadata === undefined))
  check('hydrate: hostCall used ensureSessionDir with the session id', ctxA.calls.every((c) => c.name === 'ensureSessionDir' && c.args.sessionId === 'sess-A'))

  clearState('sess-A')
  const rehydrated = await executeHostTodo({ action: 'list' }, ctxA, { sessionId: 'sess-A' })
  check('hydrate: memory cleared → session file restores tasks', text(rehydrated).includes('dependent'))
  const rehydratedState = await stateFor(ctxA, 'sess-A')
  const rehydratedIds = rehydratedState.tasks.map((t) => t.id)
  check('hydrate: nextId restored (no id collisions)', rehydratedState.nextId > Math.max(...rehydratedIds))

  // real reload: a fresh store instance over the same file sees the JSON shape
  const freshStore = createTodoStore()
  const fresh = await freshStore.readState('sess-A', hapiFor(ctxA))
  check('reload replay: fresh store reads todo-state.json', fresh.tasks.some((t) => t.subject === 'dependent') && fresh.nextId === rehydratedState.nextId)
}

// ── per-session isolation ──
{
  const ctxB = makeCtx('sess-B')
  check('session B starts empty', text(await runOn(ctxB, 'sess-B', { action: 'list' })) === 'No tasks')
  await runOn(ctxB, 'sess-B', { action: 'create', subject: 'b-task' })
  const listB = await runOn(ctxB, 'sess-B', { action: 'list' })
  const listA = await executeHostTodo({ action: 'list' }, ctxA, { sessionId: 'sess-A' })
  check('session B isolated from A', text(listB) === '[pending] #1 b-task' && !text(listA).includes('b-task'))
}

// ── explicit ports ──
{
  const first = makeCtx('sess-resident')
  const second = makeCtx('sess-resident')
  await runOn(first, 'sess-resident', { action: 'create', subject: 'run one' })
  await runOn(second, 'sess-resident', { action: 'create', subject: 'run two' })
  check(
    "explicit ports: each run's tool emits only through its own ctx",
    first.events.length >= 1 && second.events.length >= 1 && first.events.at(-1).kind === 'todo' && second.events.at(-1).kind === 'todo',
  )
}

// ── cross-seat consistency (two stores over one file) ──
{
  const storeA = createTodoStore()
  const storeB = createTodoStore()
  const ctxCross = makeCtx('sess-cross')
  const hapi = hapiFor(ctxCross)

  const sa = await storeA.readState('sess-cross', hapi)
  const created = applyTaskMutation(sa, 'create', { subject: 'from seat A' })
  storeA.setState('sess-cross', created.state)
  await storeA.persistState('sess-cross', created.state, hapi)
  check('cross-seat: B hydrates the snapshot A just wrote', (await storeB.readState('sess-cross', hapi)).tasks.some((t) => t.subject === 'from seat A'))

  const sb = await storeB.readState('sess-cross', hapi)
  const removed = applyTaskMutation(sb, 'delete', { id: created.op.taskId })
  storeB.setState('sess-cross', removed.state)
  await storeB.persistState('sess-cross', removed.state, hapi)
  check("cross-seat: A re-reads B's newer snapshot (delete converges)", (await storeA.readState('sess-cross', hapi)).tasks.length === 0)

  const sa2 = await storeA.readState('sess-cross', hapi)
  const created2 = applyTaskMutation(sa2, 'create', { subject: 'second from A' })
  storeA.setState('sess-cross', created2.state)
  await storeA.persistState('sess-cross', created2.state, hapi)
  check("cross-seat: B re-reads A's newer snapshot (add converges)", (await storeB.readState('sess-cross', hapi)).tasks.some((t) => t.subject === 'second from A'))

  const crossFile = join(sessionDir('sess-cross'), TODO_STATE_FILE)
  writeFileSync(
    crossFile,
    JSON.stringify({ tasks: [{ id: 9, subject: 'touched by absent seat', status: 'pending' }], nextId: 10, ts: Date.now() + 1000 }),
  )
  check('cross-seat: file newer than the cache wins even mid-run', (await storeA.readState('sess-cross', hapi)).tasks.some((t) => t.id === 9))

  const ownRead = await storeA.readState('sess-cross', hapi)
  check('cross-seat: own write does not invalidate the own cache entry', ownRead === (await storeA.readState('sess-cross', hapi)))

  const ownStore = createTodoStore()
  const ownCtx = makeCtx('sess-own-write')
  const ownHapi = hapiFor(ownCtx)
  const own = await ownStore.readState('sess-own-write', ownHapi)
  own.tasks = [{ id: 1, subject: 'own wrote', status: 'pending' }]
  own.nextId = 2
  ownStore.setState('sess-own-write', own)
  await ownStore.persistState('sess-own-write', own, ownHapi)
  check('cross-seat: own write keeps the cached snapshot identity', (await ownStore.readState('sess-own-write', ownHapi)) === own)

  // same ts + same mtime but changed raw content converges
  {
    const twinStore = createTodoStore()
    const twinCtx = makeCtx('sess-twin')
    const twinHapi = hapiFor(twinCtx)
    const twinPath = join(sessionDir('sess-twin'), TODO_STATE_FILE)
    const fixed = new Date(1_700_000_000_000)
    writeFileSync(twinPath, JSON.stringify({ tasks: [{ id: 1, subject: 'C1 task', status: 'pending' }], nextId: 2, ts: 1000 }))
    utimesSync(twinPath, fixed, fixed)
    const observed = await twinStore.readState('sess-twin', twinHapi)
    check('cross-seat: twin read observes C1', observed.tasks.some((t) => t.subject === 'C1 task'))
    const mObserved = statSync(twinPath).mtimeMs
    writeFileSync(twinPath, JSON.stringify({ tasks: [{ id: 7, subject: 'C2 task', status: 'pending' }], nextId: 8, ts: 1000 }))
    utimesSync(twinPath, fixed, fixed)
    check('cross-seat: twin rewrite has the SAME mtimeMs as the observed snapshot', statSync(twinPath).mtimeMs === mObserved)
    const converged = await twinStore.readState('sess-twin', twinHapi)
    check('cross-seat: same ts + same mtime still converges on changed content', converged.tasks.some((t) => t.subject === 'C2 task') && !converged.tasks.some((t) => t.subject === 'C1 task'))
  }

  // backwards ts clock skew still converges
  {
    const skewStore = createTodoStore()
    const skewCtx = makeCtx('sess-skew')
    const skewHapi = hapiFor(skewCtx)
    const skewPath = join(sessionDir('sess-skew'), TODO_STATE_FILE)
    writeFileSync(skewPath, JSON.stringify({ tasks: [{ id: 1, subject: 'skew C1', status: 'pending' }], nextId: 2, ts: 2000 }))
    utimesSync(skewPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    const skewFirst = await skewStore.readState('sess-skew', skewHapi)
    check('cross-seat: skew read observes ts=2000 snapshot', skewFirst.tasks.some((t) => t.subject === 'skew C1'))
    writeFileSync(skewPath, JSON.stringify({ tasks: [{ id: 7, subject: 'skew C2', status: 'pending' }], nextId: 8, ts: 1000 }))
    utimesSync(skewPath, new Date(1_800_000_000_000), new Date(1_800_000_000_000))
    const skewConverged = await skewStore.readState('sess-skew', skewHapi)
    check('cross-seat: backwards ts (clock skew) still converges on changed content', skewConverged.tasks.some((t) => t.subject === 'skew C2') && !skewConverged.tasks.some((t) => t.subject === 'skew C1'))
  }
}

// ── advisory lock ──
{
  const storeA = createTodoStore()
  const storeB = createTodoStore()
  const ctxL = makeCtx('sess-lock')
  const hapiL = hapiFor(ctxL)
  const cycle = (store, action, params) =>
    store.withStateLock('sess-lock', hapiL, async () => {
      const prev = await store.readState('sess-lock', hapiL)
      const result = applyTaskMutation(prev, action, params)
      store.setState('sess-lock', result.state)
      await store.persistState('sess-lock', result.state, hapiL)
      return result
    })
  await Promise.all([cycle(storeA, 'create', { subject: 'from A' }), cycle(storeB, 'create', { subject: 'from B' })])
  const lockDir = sessionDir('sess-lock')
  const finalRaw = JSON.parse(readFileSync(join(lockDir, TODO_STATE_FILE), 'utf8'))
  check('lock: concurrent two-store creates both survive (no lost update)', finalRaw.tasks.some((t) => t.subject === 'from A') && finalRaw.tasks.some((t) => t.subject === 'from B'))
  check('lock: released after the cycle', !existsSync(join(lockDir, TODO_LOCK_FILE)))

  const staleDir = sessionDir('sess-lock-stale')
  const stalePath = join(staleDir, TODO_LOCK_FILE)
  writeFileSync(stalePath, 'dead-holder')
  const past = new Date(Date.now() - 60_000)
  utimesSync(stalePath, past, past)
  let ranStale = false
  await storeA.withStateLock('sess-lock-stale', hapiL, async () => { ranStale = true }, { waitMs: 500, retryMs: 10, staleMs: 1000 })
  check('lock: breaks a stale lock and still runs', ranStale && !existsSync(stalePath))

  const heldDir = sessionDir('sess-lock-held')
  const heldPath = join(heldDir, TODO_LOCK_FILE)
  writeFileSync(heldPath, 'other-seat')
  let ranHeld = false
  const ctxHeld = makeCtx('sess-lock-held')
  const hapiHeld = hapiFor(ctxHeld)
  const t0 = Date.now()
  let heldError = ''
  try {
    await storeA.withStateLock('sess-lock-held', hapiHeld, async () => { ranHeld = true }, { waitMs: 40, retryMs: 5, staleMs: 60_000 })
  } catch (err) {
    heldError = err instanceof Error ? err.message : String(err)
  }
  check('lock: contention rejects without entering mutation', !ranHeld && Date.now() - t0 < 2000 && heldError.includes('todo lock unavailable'))
  check("lock: rejection does not delete the other seat's lock", existsSync(heldPath))

  const raceDir = sessionDir('sess-lock-reclaim')
  const racePath = join(raceDir, TODO_LOCK_FILE)
  writeFileSync(racePath, 'dead-holder:1')
  const racePast = new Date(Date.now() - 60_000)
  utimesSync(racePath, racePast, racePast)
  let inCritical = 0
  let overlapped = false
  let completed = 0
  const critical = async () => {
    inCritical++
    if (inCritical > 1) overlapped = true
    await new Promise((r) => setTimeout(r, 25))
    inCritical--
    completed++
  }
  const raceOpts = { waitMs: 1500, retryMs: 5, staleMs: 1000 }
  const raceHapi = hapiFor(makeCtx('sess-lock-reclaim'))
  let raceError = ''
  try {
    await Promise.all([
      storeA.withStateLock('sess-lock-reclaim', raceHapi, critical, raceOpts),
      storeA.withStateLock('sess-lock-reclaim', raceHapi, critical, raceOpts),
    ])
  } catch (err) {
    raceError = err instanceof Error ? err.message : String(err)
  }
  check('lock: concurrent stale reclaim never overlaps critical sections', !overlapped && completed === 2 && !raceError, `overlapped=${overlapped} completed=${completed} err=${raceError}`)
  check('lock: reclaimed lock is released on exit', !existsSync(racePath))
}

// ── ops + envelope / validation (UI half port) ──
{
  const ctxUi = makeCtx('sess-ui')
  const hapi = hapiFor(ctxUi)
  const reject = async (fn) => {
    try {
      await fn()
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  check('op list: fresh session is empty', (await todoListOp(hapi, { sessionId: 'sess-ui' })).tasks.length === 0)
  const added = await todoAddOp(hapi, { sessionId: 'sess-ui', subject: 'ui task' })
  check('op add: task envelope', added.task.id === 1 && added.task.status === 'pending')
  clearState('sess-ui')
  const crossPath = await executeHostTodo({ action: 'list' }, ctxUi, { sessionId: 'sess-ui' })
  check('op and tool share the session-dir snapshot', text(crossPath) === '[pending] #1 ui task')
  const listed = await todoListOp(hapi, { sessionId: 'sess-ui' })
  check('op list: sees the task', listed.tasks.length === 1 && listed.nextId === 2)
  const updated = await todoUpdateOp(hapi, { sessionId: 'sess-ui', id: 1, status: 'completed' })
  check('op update: status changes', updated.task.status === 'completed')
  const midFile = JSON.parse(readFileSync(join(sessionDir('sess-ui'), TODO_STATE_FILE), 'utf8'))
  check('op persists into the session dir', midFile.tasks.length === 1 && midFile.tasks[0].status === 'completed')
  const removed = await todoRemoveOp(hapi, { sessionId: 'sess-ui', id: 1 })
  check('op remove: tombstone id returned', removed.id === 1)
  check('op list: tombstone hidden', (await todoListOp(hapi, { sessionId: 'sess-ui' })).tasks.length === 0)
  check('op list: includeDeleted shows it', (await todoListOp(hapi, { sessionId: 'sess-ui', includeDeleted: true })).tasks.length === 1)

  const dir = sessionDir('sess-ui')
  clearState('sess-ui')
  const viaTool = await executeHostTodo({ action: 'list' }, ctxUi, { sessionId: 'sess-ui' })
  check('tool hydrates what the op persisted (session-dir snapshot)', text(viaTool) === 'No tasks' && (await stateFor(ctxUi, 'sess-ui')).tasks.length === 0)
  check('op persisted snapshot shape in the session dir', Array.isArray(JSON.parse(readFileSync(join(dir, TODO_STATE_FILE), 'utf8')).tasks))

  check('missing sessionId → no active todo session', (await reject(() => todoListOp(hapi, {}))) === 'no active todo session')
  check('sessionId number → invalid', (await reject(() => todoListOp(hapi, { sessionId: 3 }))) === 'invalid sessionId')
  check('sessionId empty → invalid', (await reject(() => todoListOp(hapi, { sessionId: '' }))) === 'invalid sessionId')
  check('sessionId slash → invalid', (await reject(() => todoListOp(hapi, { sessionId: 'a/b' }))) === 'invalid sessionId')
  check('sessionId backslash → invalid', (await reject(() => todoListOp(hapi, { sessionId: 'a\\b' }))) === 'invalid sessionId')
  check('sessionId control char → invalid', (await reject(() => todoListOp(hapi, { sessionId: 'a\x00b' }))) === 'invalid sessionId')
  check('sessionId >200 chars → invalid', (await reject(() => todoListOp(hapi, { sessionId: 'x'.repeat(201) }))) === 'invalid sessionId')

  check('op add: empty subject throws reducer message', (await reject(() => todoAddOp(hapi, { sessionId: 'sess-ui', subject: '' }))) === 'subject: must be a non-empty string (max 2000)')
  check('op update: unknown id throws', (await reject(() => todoUpdateOp(hapi, { sessionId: 'sess-ui', id: 99, status: 'completed' }))) === '#99 not found')
  check('op remove: unknown id throws', (await reject(() => todoRemoveOp(hapi, { sessionId: 'sess-ui', id: 99 }))) === '#99 not found')
  check('op: validation still checks session', (await reject(() => todoAddOp(hapi, { subject: 'x' }))) === 'no active todo session')
}

// ── registerTodoIpc handlers ──
{
  const handlers = {}
  const fakeIpc = {
    handle(chan, fn) {
      if (handlers[chan]) throw new Error(`duplicate handler: ${chan}`)
      handlers[chan] = fn
    },
  }
  registerTodoIpc(root, fakeIpc)
  registerTodoIpc(root, fakeIpc) // idempotent
  check(
    'registerTodoIpc registers four channels',
    ['todo:list', 'todo:add', 'todo:update', 'todo:remove'].every((c) => typeof handlers[c] === 'function'),
  )
  const ev = {}
  const sid = 'sess-ipc'
  const list0 = await handlers['todo:list'](ev, { sessionId: sid })
  check('IPC todo:list returns ok envelope', list0.ok === true && Array.isArray(list0.value.tasks) && list0.value.tasks.length === 0)
  const addRes = await handlers['todo:add'](ev, { sessionId: sid, subject: 'ipc task' })
  check('IPC todo:add creates task', addRes.ok === true && addRes.value.task.subject === 'ipc task')
  const list1 = await handlers['todo:list'](ev, { sessionId: sid })
  check('IPC todo:list sees persisted task', list1.ok === true && list1.value.tasks.length === 1)
  const updRes = await handlers['todo:update'](ev, { sessionId: sid, id: 1, status: 'completed' })
  check('IPC todo:update changes status', updRes.ok === true && updRes.value.task.status === 'completed')
  const rmRes = await handlers['todo:remove'](ev, { sessionId: sid, id: 1 })
  check('IPC todo:remove returns id', rmRes.ok === true && rmRes.value.id === 1)
  const bad = await handlers['todo:add'](ev, { sessionId: sid, subject: '' })
  check('IPC failures return ok:false envelope', bad.ok === false && /non-empty/.test(bad.message))
  const missing = await handlers['todo:list'](ev, {})
  check('IPC missing session fails closed', missing.ok === false && missing.message === 'no active todo session')
}

// helper envelope still intact
{
  const r = buildToolResult('list', {}, { tasks: [], nextId: 1 }, { kind: 'list', includeDeleted: false })
  check('envelope buildToolResult returns text No tasks', r.content[0].text === 'No tasks')
}

rmSync(root, { recursive: true, force: true })

console.log(failures === 0 ? `\nOK: ${passed} passed, 0 failure(s)` : `\nFAILED: ${failures} failure(s) (${passed} passed)`)
process.exit(failures === 0 ? 0 : 1)
