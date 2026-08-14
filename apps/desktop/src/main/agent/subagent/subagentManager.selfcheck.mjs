/**
 * Pure selfcheck (no TS loader): helpers + concurrent queue semantics.
 * Run: node apps/desktop/src/main/agent/subagent/subagentManager.selfcheck.mjs
 */
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function assert(cond, label) {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

const MAX_CONCURRENT = 10
const TEXT_CAP = 8000

function appendCapped(prev, delta, cap = TEXT_CAP) {
  const next = prev + delta
  if (next.length <= cap) return next
  return next.slice(next.length - cap)
}

function friendlySubagentError(error, localeHint) {
  if (!error) return undefined
  const raw = error.trim()
  if (!raw) return undefined
  const key = raw.toLowerCase()
  const zh = localeHint !== 'en'
  if (
    key === 'parent_abort' ||
    key === 'cancelled' ||
    key === 'parent_end' ||
    key === 'session_delete' ||
    key === 'superseded'
  ) {
    if (key === 'session_delete') return zh ? '会话已删除' : 'Session deleted'
    if (key === 'superseded') return zh ? '已被新任务取代' : 'Replaced by a newer run'
    return zh ? '已停止' : 'Stopped'
  }
  return raw
}

/** Minimal per-session pool: mirrors SubagentManager pump/cancelAll semantics. */
class Pool {
  constructor() {
    this.agents = new Map()
    this.queue = []
    this.running = 0
    this.closed = false
  }
  spawn(id) {
    if (this.closed) throw new Error('closed')
    this.agents.set(id, { id, status: 'queued', error: undefined })
    this.queue.push(id)
    this.pump()
  }
  pump() {
    while (this.running < MAX_CONCURRENT && this.queue.length > 0 && !this.closed) {
      const id = this.queue.shift()
      const a = this.agents.get(id)
      if (!a || a.status !== 'queued') continue
      this.running++
      a.status = 'running'
      // synthetic work — resolves via cancel or complete
      a._done = new Promise((resolve) => {
        a._resolve = resolve
      }).finally(() => {
        this.running--
        this.pump()
      })
    }
  }
  cancelAll(reason) {
    this.closed = true
    for (const id of this.queue) {
      const a = this.agents.get(id)
      if (a && a.status === 'queued') {
        a.status = 'cancelled'
        a.error = reason
        a._resolve?.()
      }
    }
    this.queue = []
    for (const a of this.agents.values()) {
      if (a.status === 'running') {
        a.status = 'cancelled'
        a.error = reason
        a._resolve?.()
      }
    }
  }
  snapshot() {
    return [...this.agents.values()].map(({ id, status, error }) => ({ id, status, error }))
  }
  hasActive() {
    return [...this.agents.values()].some((a) => a.status === 'queued' || a.status === 'running')
  }
}

// helpers
assert(MAX_CONCURRENT === 10, 'MAX_CONCURRENT is 10 per session')
assert(appendCapped('ab', 'cdef', 5) === 'bcdef', 'appendCapped trims head')
assert(friendlySubagentError('parent_abort') === '已停止', 'parent_abort → 已停止')
assert(friendlySubagentError('parent_abort', 'en') === 'Stopped', 'parent_abort → Stopped')
assert(friendlySubagentError('session_delete', 'en') === 'Session deleted', 'session_delete en')
assert(friendlySubagentError('superseded') === '已被新任务取代', 'superseded zh')
assert(friendlySubagentError('boom') === 'boom', 'passthrough')

// pool cap
const p = new Pool()
for (let i = 0; i < MAX_CONCURRENT + 3; i++) p.spawn(`a${i}`)
const snap = p.snapshot()
assert(snap.filter((a) => a.status === 'running').length === MAX_CONCURRENT, 'running cap')
assert(snap.filter((a) => a.status === 'queued').length === 3, 'queued extras')
assert(p.hasActive(), 'hasActive')

// cancel marks all
p.cancelAll('parent_abort')
const after = p.snapshot()
assert(after.every((a) => a.status === 'cancelled'), 'all cancelled')
assert(after.every((a) => a.error === 'parent_abort'), 'raw reason kept')
assert(!p.hasActive(), 'no active')

// two sessions independent caps
const s1 = new Pool()
const s2 = new Pool()
for (let i = 0; i < MAX_CONCURRENT; i++) {
  s1.spawn(`s1-${i}`)
  s2.spawn(`s2-${i}`)
}
assert(s1.snapshot().filter((a) => a.status === 'running').length === 10, 'session1 10')
assert(s2.snapshot().filter((a) => a.status === 'running').length === 10, 'session2 10 independent')

// ── persistence shape: subagent + todo state files write → read → parse ──
const SUBAGENT_STATE_FILE = 'pi-subagents-state.json'
const TODO_STATE_FILE = 'todo-state.json'

function writeStateFile(dir, file, data) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), JSON.stringify(data))
}
function readStateFile(dir, file) {
  return JSON.parse(readFileSync(join(dir, file), 'utf8'))
}

const stateDir = join(tmpdir(), `ft-subagent-persist-${process.pid}`)
const sub = {
  agents: [
    { id: 'sub_x', name: 'n', description: 'd', status: 'cancelled', text: '', error: 'parent_abort', startedAt: 1, endedAt: 2 },
  ],
  ts: 123,
  runId: 'r1',
}
writeStateFile(stateDir, SUBAGENT_STATE_FILE, sub)
const subBack = readStateFile(stateDir, SUBAGENT_STATE_FILE)
assert(subBack.agents.length === 1, 'subagent state roundtrip length')
assert(subBack.agents[0].status === 'cancelled', 'subagent state roundtrip status')
assert(subBack.runId === 'r1', 'subagent state roundtrip runId')

const todo = {
  tasks: [{ id: 1, subject: 's', status: 'in_progress', activeForm: 'writing' }],
  nextId: 2,
  ts: 456,
  runId: 'r1',
}
writeStateFile(stateDir, TODO_STATE_FILE, todo)
const todoBack = readStateFile(stateDir, TODO_STATE_FILE)
assert(todoBack.tasks.length === 1, 'todo state roundtrip length')
assert(todoBack.tasks[0].activeForm === 'writing', 'todo state roundtrip activeForm')
assert(todoBack.nextId === 2, 'todo state roundtrip nextId')

console.log('\nAll subagent pure checks PASS')
