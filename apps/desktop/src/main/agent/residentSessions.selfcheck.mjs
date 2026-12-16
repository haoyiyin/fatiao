#!/usr/bin/env node
// Run: node --import tsx apps/desktop/src/main/agent/residentSessions.selfcheck.mjs
//
// WHY: withResidentLock stored prev.then(() => curr) in residentLocks but its
// finally compared the map entry against `curr`, which never matched — leaking
// one permanent Map entry per sessionId. The lock must store/compare the same
// `next` promise and remove its entry after sequential and concurrent calls
// (including a throwing critical section), on every sessionId.
import { readFileSync } from 'node:fs'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const mod = await import('./residentSessions.ts')

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Source contract: map stores `next` and finally compares against `next`.
{
  const src = readFileSync(new URL('./residentSessions.ts', import.meta.url), 'utf8')
  check('withResidentLock computes next = prev.then(() => curr)', src.includes('const next = prev.then(() => curr)'))
  check('residentLocks stores next', src.includes('residentLocks.set(sessionId, next)'))
  check('finally compares map entry against next', src.includes('if (residentLocks.get(sessionId) === next) residentLocks.delete(sessionId)'))
  check('old curr comparison is gone', !src.includes('residentLocks.get(sessionId) === curr'))
}

function makeResident(followUp) {
  const session = {
    isStreaming: true,
    pendingMessageCount: 0,
    isCompacting: false,
    async followUp(text) { return followUp(text) },
    clearQueue() { return { steering: [], followUp: [] } },
  }
  return {
    session,
    manager: {},
    lastUsedAt: Date.now(),
    promptInputsFingerprint: '',
  }
}

// Sequential calls empty the lock map.
{
  const id = 'lock-seq'
  mod.setResident(id, makeResident(async () => {}))
  const r1 = await mod.followUpResident(id, 'one')
  const r2 = await mod.followUpResident(id, 'two')
  check('sequential follow-ups succeed', r1.ok === true && r2.ok === true)
  check('residentLocks empty after sequential calls', mod.getResidentLockCount() === 0, String(mod.getResidentLockCount()))
  mod.deleteResident(id)
}

// Concurrent calls across multiple sessions serialize and leave no entries.
{
  const ids = ['lock-a', 'lock-b', 'lock-c']
  const completed = []
  for (const id of ids) {
    mod.setResident(id, makeResident(async (text) => {
      await sleep(4)
      completed.push(`${id}:${text}`)
    }))
  }
  const calls = []
  for (const id of ids) {
    for (let i = 0; i < 5; i++) calls.push(mod.followUpResident(id, `m${i}`))
  }
  const results = await Promise.all(calls)
  check('all 15 concurrent follow-ups succeed', results.every((r) => r.ok === true), JSON.stringify(results.filter((r) => !r.ok)))
  check('all 15 concurrent follow-ups completed', completed.length === 15, String(completed.length))
  check('residentLocks empty after concurrent calls on 3 sessions', mod.getResidentLockCount() === 0, String(mod.getResidentLockCount()))
  for (const id of ids) mod.deleteResident(id)
}

// Throwing critical section still releases + clears the lock entry.
{
  const id = 'lock-throw'
  const fake = makeResident(async () => {})
  fake.session.clearQueue = () => { throw new Error('boom') }
  mod.setResident(id, fake)
  let threw = false
  try {
    await mod.clearResidentQueue(id)
  } catch (err) {
    threw = err instanceof Error && err.message === 'boom'
  }
  check('throwing critical section propagates the error', threw)
  check('residentLocks empty after throwing critical section', mod.getResidentLockCount() === 0, String(mod.getResidentLockCount()))
  mod.deleteResident(id)
}

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
