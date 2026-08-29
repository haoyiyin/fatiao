// streamIdentity.selfcheck.mjs
//
// Sandbox cwd-poller artifact.create turn-identity contract (Goal: fix synthetic
// artifact card turn identity in sandbox worker host).
//
// Proves THREE invariants without importing the heavy Electron module:
//   1) markerless when no worker turn marker has arrived (fail-open, never misbind)
//   2) exact carry: the card carries the turn marker CURRENT AT DETECTION time
//   3) no cross-turn misbind: a turn that advances AFTER detection (but before the
//      async import completes) does NOT change the card's turn (snapshot, not a
//      mutable re-read at completion time)
//
// The `makePoller` closure mirrors workerHost.ts's cwd poller EXACTLY: it snapshots
// `currentTurn` into a const `srcTurn` synchronously at detection, then carries
// `srcTurn` into the `.then`. The static section greps workerHost.ts to confirm the
// real source matches this contract (capture-before-async, carry-not-reread).
//
// Run:  node apps/desktop/src/main/agent/sandbox/streamIdentity.selfcheck.mjs
// Exit: 0 = pass, 1 = fail.

let failures = 0
function check(cond, label) {
  if (cond) {
    console.log(`  ok  - ${label}`)
  } else {
    failures++
    console.error(`  FAIL- ${label}`)
  }
}

// ── Behavioral mirror of workerHost.ts cwd poller ──────────────────────────────
function makePoller() {
  // mirrors ctx.currentTurn (per-run, null until a marked frame arrives)
  let currentTurn = null
  const events = []
  const onEvent = (e) => events.push(e)
  return {
    setTurn(t) { currentTurn = t },
    // detection + async import completion (mirrors the setInterval body)
    detectAndEmit(meta) {
      // SOURCE-TIME snapshot: const captured synchronously, before async work.
      const srcTurn = currentTurn ? { turnId: currentTurn.turnId, turnSeq: currentTurn.turnSeq } : null
      return Promise.resolve(meta)
        .then((m) => {
          if (!m) return
          onEvent({
            kind: 'tool_end',
            call: { name: 'artifact.create' },
            ok: true,
            result: m,
            ...(srcTurn ? { turnId: srcTurn.turnId, turnSeq: srcTurn.turnSeq } : {}),
          })
        })
    },
    events,
  }
}

async function run() {
  console.log('streamIdentity.selfcheck: sandbox cwd-poller artifact.create turn identity')

  // 1) markerless when no turn seen
  {
    const p = makePoller()
    await p.detectAndEmit({ id: 'a', format: 'md', title: 'T', status: 'ready' })
    const e = p.events[0]
    check(e && e.turnId === undefined && e.turnSeq === undefined,
      'markerless when no worker turn marker has arrived (fail-open)')
  }

  // 2) exact carry of the turn current at detection
  {
    const p = makePoller()
    p.setTurn({ turnId: 's:r#3', turnSeq: 3 })
    await p.detectAndEmit({ id: 'b', format: 'md', title: 'T', status: 'ready' })
    const e = p.events[0]
    check(e && e.turnId === 's:r#3' && e.turnSeq === 3,
      'exact carry: card carries the turn marker current at detection')
  }

  // 3) no cross-turn misbind: advance turn AFTER detection, before completion
  {
    const p = makePoller()
    p.setTurn({ turnId: 's:r#3', turnSeq: 3 })
    const pending = p.detectAndEmit({ id: 'c', format: 'md', title: 'T', status: 'ready' })
    p.setTurn({ turnId: 's:r#4', turnSeq: 4 }) // next turn advances while import is in flight
    await pending
    const e = p.events[0]
    check(e && e.turnId === 's:r#3' && e.turnSeq === 3,
      'no cross-turn misbind: later turn advance does NOT rebind the card')
    check(e && e.turnId !== 's:r#4',
      'card does NOT derive the mutable current marker at completion time')
  }

  // 4) static contract: real workerHost.ts matches (capture-before-async, carry-not-reread)
  {
    const fs = await import('node:fs')
    const url = new URL('./workerHost.ts', import.meta.url)
    const src = fs.readFileSync(url, 'utf8')

    // a) poller snapshots at detection
    const hasSnapshot = /const srcTurn = ctx\.currentTurn/.test(src)
    check(hasSnapshot, 'workerHost.ts: cwd poller snapshots srcTurn at detection time')

    // b) the .then carries the snapshot, not a re-read of ctx.currentTurn
    const thenUsesSnapshot = /turnId: srcTurn\.turnId,[\s\S]{0,40}?turnSeq: srcTurn\.turnSeq/.test(src)
    check(thenUsesSnapshot, 'workerHost.ts: async .then carries srcTurn, not c.currentTurn')

    // c) markerless fallback preserved
    const markerlessFallback = /\.\.\.\(srcTurn \? \{ turnId: srcTurn\.turnId, turnSeq: srcTurn\.turnSeq \} : \{\}\)/.test(src)
    check(markerlessFallback, 'workerHost.ts: markerless fallback when srcTurn is null')

    // d) source-time snapshot sits BEFORE the async import (not inside .then)
    const idxSnapshot = src.indexOf('const srcTurn = ctx.currentTurn')
    const idxThen = src.indexOf('.then((meta) => {')
    const idxImport = src.indexOf('importSessionCwdFile({')
    check(idxSnapshot > -1 && idxSnapshot < idxImport && idxImport < idxThen,
      'workerHost.ts: snapshot happens before importSessionCwdFile() and its .then')
  }

  console.log(failures === 0
    ? '\nPASS: sandbox artifact.create turn identity is source-time safe (carry or markerless).'
    : `\nFAIL: ${failures} invariant(s) broken.`)
  process.exit(failures === 0 ? 0 : 1)
}

run().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
