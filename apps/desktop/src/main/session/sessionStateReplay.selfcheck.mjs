#!/usr/bin/env node
/**
 * sessionStateReplay selfcheck — the todo/subagent session snapshots are
 * PACK-OWNED content that must survive a run end + session switch.
 *
 * Contract under test (host-side defect: the agentIpc terminal branch used to
 * overwrite todo-state.json with {tasks:[],…} on done/error/cancelled):
 *   1. sessionStateReplayable: a snapshot WITHOUT runId (a pack write) is
 *      always replayable — a missing runId means "replay it", never "reject".
 *      A snapshot WITH a runId only replays for that run (legacy host file /
 *      foreign run).
 *   2. Real round-trip: the todo pack store persists tasks to the session dir;
 *      the file carries {tasks,nextId,ts} and NO runId; the host rehydrate
 *      predicate replays it for ANY later run/session view → a todo written by
 *      the model survives run end and session switch.
 *   3. Source lock on agentIpc.ts: the terminal todo wipe is GONE, the
 *      read-for-rehydrate path remains, and both snapshots go through the
 *      helper.
 *
 * Run: node apps/desktop/src/main/session/sessionStateReplay.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const HERE = dirname(fileURLToPath(import.meta.url))
const { sessionStateReplayable } = await import('./sessionStateReplay.ts')
const { createTodoStore, TODO_STATE_FILE } = await import(
  new URL('../../../resources/plugins/todo/todo-store.js', import.meta.url).href
)
const { applyTaskMutation } = await import(
  new URL('../../../resources/plugins/todo/state-reducer.js', import.meta.url).href
)

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failures += 1
  }
}

// ── 1. predicate ──
check('null snapshot is not replayable', sessionStateReplayable(null, 'run-1') === false)
check('missing runId means replay (pack snapshot)', sessionStateReplayable({ tasks: [] }, 'run-9') === true)
check('empty runId means missing → replay', sessionStateReplayable({ runId: '' }, 'run-9') === true)
check('matching runId replays', sessionStateReplayable({ runId: 'run-1' }, 'run-1') === true)
check('foreign runId is rejected', sessionStateReplayable({ runId: 'run-1' }, 'run-2') === false)
check('runId with no current run is rejected', sessionStateReplayable({ runId: 'run-1' }, undefined) === false)

// ── 2. real pack round-trip ──
const root = mkdtempSync(join(tmpdir(), 'fatiao-todo-replay-'))

function makeApi(sessionId) {
  return {
    sessionId,
    emitEvent: () => {},
    hostCall: async (name, args) => {
      if (name !== 'ensureSessionDir') throw new Error(`unexpected hostCall: ${name}`)
      const dir = join(root, args.sessionId)
      mkdirSync(dir, { recursive: true })
      return { sessionId: args.sessionId, absolutePath: dir, relativeDir: `x/${args.sessionId}` }
    },
  }
}

const sessionId = 'sess-replay'
const api = makeApi(sessionId)
const store = createTodoStore()

// Model writes a todo mid-run (the pack's own locked read-modify-write cycle).
await store.withStateLock(sessionId, api, async () => {
  const prev = await store.readState(sessionId, api)
  const created = applyTaskMutation(prev, 'create', { subject: 'survives run end' })
  store.setState(sessionId, created.state)
  await store.persistState(sessionId, created.state, api)
  return created
})

const filePath = join(root, sessionId, TODO_STATE_FILE)
const raw = JSON.parse(readFileSync(filePath, 'utf8'))
check('pack snapshot shape is {tasks,nextId,ts} with NO runId', Array.isArray(raw.tasks) && typeof raw.nextId === 'number' && typeof raw.ts === 'number' && !('runId' in raw))
check('pack snapshot holds the model task', raw.tasks.length === 1 && raw.tasks[0].subject === 'survives run end')

// Run ends — the host must not touch the file (source lock below). A later
// subscribe for a NEW runId / idle session rehydrates it.
const replayForRun2 = sessionStateReplayable(raw, 'run-2')
check('pack todo survives run end (replayable for the next run)', replayForRun2 === true)
const rehydratedEvent = replayForRun2
  ? { kind: 'todo', runId: raw.runId ?? 'run-2', tasks: raw.tasks, nextId: raw.nextId }
  : null
check(
  'rehydrated event carries the tasks (nothing wiped)',
  rehydratedEvent?.tasks?.length === 1 && rehydratedEvent.tasks[0].subject === 'survives run end',
)

// Session switch: a fresh pack store instance + a fresh host view over the same
// dir sees the same todo (no runId gate).
const storeAfterSwitch = createTodoStore()
const switched = await storeAfterSwitch.readState(sessionId, api)
check('session switch: pack store re-reads the file', switched.tasks.some((t) => t.subject === 'survives run end'))
check('session switch: host rehydrate predicate still replays', sessionStateReplayable(JSON.parse(readFileSync(filePath, 'utf8')), undefined) === true)

// A legacy host-written empty snapshot (with runId) still cannot replay for a
// different run — the pack content is never masked by a leftover host file.
const legacy = { tasks: [], nextId: 0, ts: Date.now(), runId: 'run-1' }
check('legacy host snapshot only replays for its own run', sessionStateReplayable(legacy, 'run-1') === true && sessionStateReplayable(legacy, 'run-2') === false)

rmSync(root, { recursive: true, force: true })

// ── 3. source lock: no terminal wipe, read path intact ──
const ipcSrc = readFileSync(join(HERE, '..', 'agentIpc.ts'), 'utf8')
check(
  'agentIpc has NO host todo write (terminal wipe deleted)',
  !ipcSrc.includes('writeSessionState(sessionId, TODO_STATE_FILE') && !ipcSrc.includes('writeFileSync'),
)
check('agentIpc keeps the read-for-rehydrate path', /readSessionState<[^>]*>\(\s*sessionId,\s*TODO_STATE_FILE/.test(ipcSrc))
check(
  'both session snapshots go through sessionStateReplayable',
  ipcSrc.includes('sessionStateReplayable(subState, run?.runId)') &&
    ipcSrc.includes('sessionStateReplayable(todoState, run?.runId)'),
)

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
