#!/usr/bin/env node
/**
 * Self-check for the composer's attach lock (issue #21).
 * Run: node apps/desktop/src/renderer/src/chat/attachSingleFlight.selfcheck.mjs
 *
 * The bug this guards: two attach clicks in flight → two stacked pickers and two
 * `session:uploadFiles` calls for the same draft session, whose copies raced the
 * first one's materialisation. Main resolves the target at copy time now; the
 * renderer must simply not start a second picker.
 */
import { isAttachInFlight, withAttachLock, DRAFT_ATTACH_KEY } from './attachSingleFlight.ts'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}
async function checkAsync(name, fn) {
  checks++
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

await checkAsync('a second attach while one is running is swallowed (picker opens once)', async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = withAttachLock('sess-a', async () => {
    calls++
    await gate
    return 'first'
  })
  const second = withAttachLock('sess-a', async () => {
    calls++
    return 'second'
  })
  if (isAttachInFlight('sess-a') !== true) throw new Error('lock not reported as in-flight while pending')
  release()
  const [a, b] = await Promise.all([first, second])
  if (calls !== 1) throw new Error(`inner ran ${calls} times, expected 1`)
  if (a !== 'first') throw new Error(`first returned ${a}`)
  if (b !== undefined) throw new Error(`swallowed call returned ${b}`)
  if (isAttachInFlight('sess-a')) throw new Error('lock not released after the first attach resolved')
})

await checkAsync('once the first attach resolved, the paperclip works again', async () => {
  let calls = 0
  const r1 = await withAttachLock('sess-b', async () => {
    calls++
    return 'one'
  })
  const r2 = await withAttachLock('sess-b', async () => {
    calls++
    return 'two'
  })
  if (r1 !== 'one' || r2 !== 'two') throw new Error(`second call was swallowed: ${r1}/${r2}`)
  if (calls !== 2) throw new Error(`inner ran ${calls} times, expected 2`)
})

await checkAsync('a throwing attach still releases the lock (paperclip is not bricked)', async () => {
  await withAttachLock('sess-c', async () => {
    throw new Error('upload exploded')
  }).catch(() => {})
  if (isAttachInFlight('sess-c')) throw new Error('lock leaked after a failed attach')
  let ran = false
  await withAttachLock('sess-c', async () => {
    ran = true
  })
  if (!ran) throw new Error('lock was not released, the next attach was swallowed')
})

await checkAsync('a pending attach in one session does not block another session', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const pending = withAttachLock('sess-d', async () => {
    await gate
    return 'd'
  })
  let otherRan = false
  const other = await withAttachLock('sess-e', async () => {
    otherRan = true
    return 'e'
  })
  if (!otherRan || other !== 'e') throw new Error('a different session was blocked')
  release()
  await pending
})

await checkAsync('the New Task draft key is shared by every click on that page', async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = withAttachLock(DRAFT_ATTACH_KEY, async () => {
    calls++
    await gate
    return 'draft'
  })
  const second = withAttachLock(DRAFT_ATTACH_KEY, async () => {
    calls++
    return 'draft-2'
  })
  release()
  const [a, b] = await Promise.all([first, second])
  if (calls !== 1 || a !== 'draft' || b !== undefined) {
    throw new Error(`draft page allowed ${calls} concurrent pickers (${a}/${b})`)
  }
  await tick()
})

console.log(failed === 0 ? `ALL PASS (${checks})` : `${failed}/${checks} FAILED`)
process.exit(failed === 0 ? 0 : 1)
