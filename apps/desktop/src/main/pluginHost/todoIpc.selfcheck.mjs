#!/usr/bin/env node
/**
 * pluginHost/todoIpc selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/todoIpc.selfcheck.mjs
 *
 * Verifies the fail-closed todo capability gate (todoGateAllows), and the
 * CRUD passthrough shape (list / add / update / remove) against a mock store.
 * An op is allowed only when SOME enabled plugin declares `todo: true`; the
 * active-session resolver + store are injected so the real reducer path is
 * exercised without electron.
 *
 * Imports the REAL todoIpc.ts via the node typeless ESM resolve hook (same
 * mechanism as composerIpc.selfcheck.mjs / capabilityRegistry.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { join as joinPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { todoGateAllows, todoListOp, todoAddOp, todoUpdateOp, todoRemoveOp, registerTodoIpc, resolveTodoSessionId, explicitTodoSessionId } = await import(
  './todoIpc.ts'
)
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── mock store (in-memory; mirrors TodoStore interface) ──
function mockStore() {
  const m = new Map()
  return {
    get: (sid) => m.get(sid) ?? { tasks: [], nextId: 1 },
    set: (sid, st) => {
      m.set(sid, st)
    },
    emit: () => {},
  }
}

function writePack(dataRoot, slug, { capabilities, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['ui'] }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), 'return (ctx) => null\n')
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

function scenario(name, packs, fn) {
  const dr = mkdtempSync(join(tmpdir(), `fatiao-todo-${name}-`))
  for (const p of packs) writePack(dr, p.slug, p)
  try {
    fn(dr)
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── gate: no dataRoot → closed (fail-closed; missing dataRoot never opens a cap) ──
check('no dataRoot: gate closed', todoGateAllows(undefined) === false)

// ── gate: todo:true enabled → open ──
scenario('todo-on', [{ slug: 'p', capabilities: { todo: true } }], (dr) => {
  check('todo:true enabled → gate open', todoGateAllows(dr) === true)
})

// ── gate: todo:false → closed ──
scenario('todo-off', [{ slug: 'p', capabilities: { todo: false } }], (dr) => {
  check('todo:false → gate closed', todoGateAllows(dr) === false)
})

// ── gate: capability object but no todo key → closed ──
scenario('no-cap', [{ slug: 'p', capabilities: {} }], (dr) => {
  check('no todo cap → gate closed', todoGateAllows(dr) === false)
})

// ── gate: disabled pack with todo:true → closed ──
scenario('disabled', [{ slug: 'p', capabilities: { todo: true }, disabled: true }], (dr) => {
  check('disabled pack → gate closed', todoGateAllows(dr) === false)
})

// ── CRUD passthrough shape (mock store) ──
{
  const store = mockStore()
  const SID = 'sess-1'

  const add = todoAddOp(store, SID, { subject: 'do thing' })
  check('add: ok + task id=1 + pending', add.ok && add.value.task.id === 1 && add.value.task.status === 'pending')

  const list1 = todoListOp(store, SID, {})
  check('list: returns created task', list1.ok && list1.value.tasks.length === 1)

  const upd = todoUpdateOp(store, SID, { id: 1, status: 'completed' })
  check('update: sets status completed', upd.ok && upd.value.task.status === 'completed')

  const rm = todoRemoveOp(store, SID, { id: 1 })
  check('remove: tombstones (ok + id)', rm.ok && rm.value.id === 1)

  const list2 = todoListOp(store, SID, {})
  check('list: hides deleted by default', list2.ok && list2.value.tasks.length === 0)

  const list3 = todoListOp(store, SID, { includeDeleted: true })
  check(
    'list: includeDeleted shows tombstone',
    list3.ok && list3.value.tasks.length === 1 && list3.value.tasks[0].status === 'deleted',
  )

  const add2 = todoAddOp(store, SID, { subject: 'second' })
  check('add: second task id=2 (nextId advanced)', add2.ok && add2.value.task.id === 2)

  const badAdd = todoAddOp(store, SID, { subject: '' })
  check('add: empty subject → E_INVALID', !badAdd.ok && badAdd.fatiaoCode === 'E_INVALID')

  const badUpd = todoUpdateOp(store, SID, { status: 'in_progress' })
  check('update: missing id → invalid', !badUpd.ok)

  const updMissing = todoUpdateOp(store, SID, { id: 999, status: 'completed' })
  check('update: unknown id → E_BAD_ARG', !updMissing.ok && updMissing.fatiaoCode === 'E_BAD_ARG')

  const rmMissing = todoRemoveOp(store, SID, { id: 999 })
  check('remove: unknown id → E_BAD_ARG', !rmMissing.ok && rmMissing.fatiaoCode === 'E_BAD_ARG')
}

// ── mock ipcMain (records handlers; invoke returns the Result directly) ──
function mockIpcMain() {
  const handlers = {}
  return {
    handle: (chan, fn) => {
      handlers[chan] = fn
    },
    invoke: (chan, params) => handlers[chan]({}, params),
  }
}

// ── ① explicit sessionId routes to store key; two keys isolated ──
{
  const store = mockStore()
  const a = resolveTodoSessionId({ sessionId: 'sess-A' })
  const b = resolveTodoSessionId({ sessionId: 'sess-B' })
  check('explicit sessionId A → string', a === 'sess-A')
  check('explicit sessionId B → string', b === 'sess-B')
  todoAddOp(store, a, { subject: 'a-task' })
  todoAddOp(store, b, { subject: 'b-task' })
  const la = todoListOp(store, a, {})
  const lb = todoListOp(store, b, {})
  check('explicit routes to A store key (1 task)', la.ok && la.value.tasks.length === 1)
  check('explicit routes to B store key (isolated, 1 task)', lb.ok && lb.value.tasks.length === 1)
}

// ── ② absent sessionId → injected resolver fallback used ──
{
  const r = resolveTodoSessionId({}, () => 'active-sid')
  check('absent sessionId → fallback resolver (active-sid)', r === 'active-sid')
  const r2 = resolveTodoSessionId({}, () => null)
  check('absent + no active → null', r2 === null)
}

// ── ③ invalid type / path separators / control → 'invalid' ──
check('invalid: number → invalid', explicitTodoSessionId({ sessionId: 123 }) === 'invalid')
check('invalid: empty string → invalid', explicitTodoSessionId({ sessionId: '' }) === 'invalid')
check('invalid: slash → invalid', explicitTodoSessionId({ sessionId: 'a/b' }) === 'invalid')
check('invalid: backslash → invalid', explicitTodoSessionId({ sessionId: 'a\\b' }) === 'invalid')
check('invalid: control char → invalid', explicitTodoSessionId({ sessionId: 'a\x00b' }) === 'invalid')
check('invalid: >200 chars → invalid', explicitTodoSessionId({ sessionId: 'x'.repeat(201) }) === 'invalid')
check('valid: absent key → null', explicitTodoSessionId({}) === null)
check('valid: ok-1 → string', explicitTodoSessionId({ sessionId: 'ok-1' }) === 'ok-1')

// ── ④ capability off still denies before param handling ──
scenario('todo-off-handler', [{ slug: 'p', capabilities: { todo: false } }], (dr) => {
  const ipc = mockIpcMain()
  registerTodoIpc(dr, ipc)
  const r = ipc.invoke('pluginTodo:list', { sessionId: 'a/b' })
  check('capability off: E_TODO_DISABLED before param', r.ok === false && r.fatiaoCode === 'E_TODO_DISABLED')
})

scenario('todo-on-handler', [{ slug: 'p', capabilities: { todo: true } }], (dr) => {
  const ipc = mockIpcMain()
  registerTodoIpc(dr, ipc)
  const r = ipc.invoke('pluginTodo:list', { sessionId: 'a/b' })
  check('capability on + invalid sessionId → E_INVALID (param handled after gate)', r.ok === false && r.fatiaoCode === 'E_INVALID')
})

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
