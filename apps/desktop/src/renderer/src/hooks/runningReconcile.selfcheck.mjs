// Run: node --import tsx apps/desktop/src/renderer/src/hooks/runningReconcile.selfcheck.mjs
//
// H28a — the session row stuck in `running` after Stop. Measured on-device
// (x64-win packaged, CDP-instrumented): after Stop NO terminal event
// (`done|error|cancelled`) ever reached the renderer while `agentSubscribe`
// already answered `{status:'done', busy:false, queueLength:0}`; the row kept
// `running` + the composer kept Stop for minutes, and only a fresh send cleared
// it. Root cause #1 (renderer side): the `running` flag had NO reconciliation
// path. This guard pins the fix:
//
//   A. pure verdict + knobs (`runningReconcile.ts`) — the four-cell
//      busy×localBusy matrix and the two constants.
//   B. source shape of the reconcile effect + the extracted `probeSessionBusy`
//      read in `useAgentBridge.ts` (path overridable via FATIAO_BRIDGE_SRC).
//   C. negative control: mutated temp copies (focus listener removed, tick bound
//      removed, …) MUST go red, each reported by its assertion name.
//
// B/C are source-shape rules on purpose: the effect runs inside React with
// `window` + the preload `agentSubscribe`, neither of which exists under plain
// node. Each rule is written so its own load-bearing part can be deleted and
// caught (see group C — seven independent mutants).

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// Overridable so the guard itself can be falsified against a mutated copy
// (a guard that can only ever read one path cannot be shown to catch anything).
const SRC_PATH = process.env['FATIAO_BRIDGE_SRC'] || join(here, 'useAgentBridge.ts')
const EFFECT_MARKER = 'H28a: running-flag reconciliation'
const DEPS_LINE = '\n  }, [running, store.activeSessionId, dispatch])'

// ---------------------------------------------------------------------------
// A. Pure module: knobs + the idle verdict.
// ---------------------------------------------------------------------------
const rec = await import(new URL('./runningReconcile.ts', import.meta.url).href)

console.log('[A] pure shouldClearRunning matrix + knobs')
assert.equal(rec.RECONCILE_INTERVAL_MS, 2000, '[A0] RECONCILE_INTERVAL_MS must stay 2000')
assert.equal(rec.RECONCILE_MAX_TICKS, 150, '[A0] RECONCILE_MAX_TICKS must stay 150 (150 x 2s = 5min bound)')
assert.equal(typeof rec.shouldClearRunning, 'function', '[A0] shouldClearRunning must be exported')

const clears = (busy, localBusy) => rec.shouldClearRunning({ busy, localBusy })
// Only main-idle AND locally-idle clears. A local kickoff (optimistic send whose
// run is not registered on main yet) must never be wiped by a lagging read.
assert.equal(clears(false, false), true, '[A1] busy=false localBusy=false -> clear')
assert.equal(clears(false, true), false, '[A2] busy=false localBusy=true -> KEEP running (kickoff wins)')
assert.equal(clears(true, false), false, '[A3] busy=true localBusy=false -> keep (main is authoritative)')
assert.equal(clears(true, true), false, '[A4] busy=true localBusy=true -> keep')
console.log('  PASS A: 4-cell matrix (only !localBusy && !busy clears) + knobs 2000ms / 150 ticks')

// ---------------------------------------------------------------------------
// B. Source shape of useAgentBridge.ts.
// ---------------------------------------------------------------------------

/** Slice the reconcile effect out of the source: its `useEffect(` .. pinned deps. */
export function extractReconcileEffect(src) {
  const marker = src.indexOf(EFFECT_MARKER)
  assert.ok(
    marker >= 0,
    `[B0] reconcile effect marker \`${EFFECT_MARKER}\` missing from useAgentBridge.ts`,
  )
  const open = src.indexOf('useEffect(', marker)
  assert.ok(open >= 0, '[B0] reconcile effect must be a useEffect() declared after its marker')
  const tail = src.slice(open)
  const end = tail.indexOf(DEPS_LINE)
  assert.ok(
    end >= 0,
    '[B0] reconcile effect deps must be exactly `[running, store.activeSessionId, dispatch]`',
  )
  return tail.slice(0, end + DEPS_LINE.length)
}

export function assertReconcileShape(src) {
  // B1 — the knobs come from the pure module, not from re-inlined literals.
  const imp = /import \{([^}]*)\} from '\.\/runningReconcile'/.exec(src)
  assert.ok(imp, "[B1] useAgentBridge must import the reconcile helpers from './runningReconcile'")
  for (const name of ['RECONCILE_INTERVAL_MS', 'RECONCILE_MAX_TICKS', 'shouldClearRunning']) {
    assert.ok(imp[1].includes(name), `[B1] reconcile import must include \`${name}\``)
  }

  const effect = extractReconcileEffect(src)

  // B2 — polling is armed ONLY while the ACTIVE session shows running.
  assert.ok(
    /const sid = store\.activeSessionId/.test(effect) && /if \(!sid \|\| !running\) return/.test(effect),
    '[B2] reconcile effect must bail out unless store.activeSessionId is set and running is true',
  )

  // B3 — the interval uses the shared constant (no re-inlined number).
  assert.ok(
    /setInterval\(\s*tick\s*,\s*RECONCILE_INTERVAL_MS\s*\)/.test(effect),
    '[B3] reconcile interval must be setInterval(tick, RECONCILE_INTERVAL_MS)',
  )
  assert.equal(
    /setInterval\([^)]*\d[^)]*\)/.test(effect),
    false,
    '[B3] reconcile interval must not hardcode a millisecond literal',
  )

  // B4 — the verdict comes from the pure helper, and the clear path dispatches
  // `agent/setRunning running:false` for THIS session inside that branch.
  assert.ok(
    /shouldClearRunning\(\{/.test(effect),
    '[B4] reconcile tick must decide via shouldClearRunning({...})',
  )
  assert.ok(
    /if \(shouldClearRunning\(\{[^)]*\}\)\) \{\s*\n\s*dispatch\(\{\s*type:\s*'agent\/setRunning',\s*running:\s*false,\s*sessionId:\s*sid\s*\}\)/.test(
      effect,
    ),
    "[B4] the shouldClearRunning branch must dispatch { type: 'agent/setRunning', running: false, sessionId: sid }",
  )
  assert.ok(
    /probeSessionBusy\(\s*sid,\s*dispatch,\s*\w+\s*\)/.test(effect),
    '[B4] reconcile tick must read main through probeSessionBusy(sid, dispatch, localBusy)',
  )

  // B5 — bounded: the tick counter is compared against RECONCILE_MAX_TICKS. The
  // loop must stop ITSELF at the cap; hitting the cap may not dispatch, and the
  // effect may never set running:true (a long run is real, a stuck flag is not).
  assert.ok(
    /ticks\s*>=\s*RECONCILE_MAX_TICKS/.test(effect),
    '[B5] reconcile loop must hard-stop on `ticks >= RECONCILE_MAX_TICKS`',
  )
  assert.equal(
    /running:\s*true/.test(effect),
    false,
    '[B5] reconcile effect may only clear the flag; it must never dispatch running:true',
  )

  // B6 — read-only by construction: the loop must never send / cancel / drain.
  // (KEEP 2026-09-14 「停止 保留队列：不发，等下次发送」 — reconciliation may not
  // become a second drain path, so it may not touch any mutating agent IPC.)
  for (const forbidden of ['agentRun', 'agentCancel', 'agentSubmit', 'agentQueue', 'submitGoal', 'tryDrain']) {
    assert.equal(
      effect.includes(forbidden),
      false,
      `[B6] reconcile effect must not call the mutating IPC \`${forbidden}\` (reconciliation is read-only)`,
    )
  }

  // B7 — a focus re-check is wired (listener added, bound to the same tick).
  assert.ok(
    /window\.addEventListener\(\s*'focus'\s*,\s*tick\s*\)/.test(effect),
    "[B7] reconcile effect must add a window 'focus' listener bound to tick (window.addEventListener('focus', tick))",
  )

  // B8 — and unwired (listener removed on cleanup) — no listener leak per re-arm.
  assert.ok(
    /window\.removeEventListener\(\s*'focus'\s*,\s*tick\s*\)/.test(effect),
    "[B8] reconcile cleanup must remove the window 'focus' listener (window.removeEventListener('focus', tick))",
  )

  // B9 — cleanup: the interval is cleared and the loop torn down on unmount /
  // deps change, and one immediate tick runs on mount (not after the first 2s).
  assert.ok(
    /return \(\) => \{\s*\n\s*stop\(\)/.test(effect),
    '[B9] reconcile effect must return a cleanup that tears the loop down (stop())',
  )
  assert.ok(
    /window\.clearInterval\(\s*timer\s*\)/.test(effect),
    '[B9] reconcile cleanup must window.clearInterval(timer)',
  )
  assert.ok(
    effect.indexOf('window.setInterval(') < effect.indexOf('tick()'),
    '[B9] the effect must arm the interval and then run one immediate tick on mount',
  )

  // B10 — the probe extraction kept the read + the isBusy formula, and
  // syncSessionBusy became probe + dispatch (behavior unchanged).
  const probe = /async function probeSessionBusy\([\s\S]*?\n\}\n/.exec(src)
  assert.ok(probe, '[B10] `async function probeSessionBusy(...)` must exist (busy READ extracted from syncSessionBusy)')
  const body = probe[0]
  assert.ok(/Promise<boolean>/.test(body), '[B10] probeSessionBusy must return Promise<boolean>')
  assert.ok(
    /window\.api\.agentSubscribe\(\{ sessionId: sid \}\)/.test(body),
    '[B10] probeSessionBusy must perform the identical agentSubscribe({ sessionId: sid }) read',
  )
  assert.ok(
    /localBusy \|\|\s*\n\s*\(typeof busy === 'boolean'/.test(body) &&
      /status === 'running' \|\| queueLength > 0/.test(body),
    "[B10] probeSessionBusy must keep the identical isBusy formula (localBusy || busy ?? status==='running' || queueLength>0)",
  )
  const codeOnly = body
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n')
    .replace(/void dispatch/, '')
  assert.equal(
    /dispatch\(/.test(codeOnly.replace(/dispatch: \(/g, '')),
    false,
    '[B10] probeSessionBusy must be a pure read (no agent/setRunning dispatch inside it)',
  )

  const sync = /async function syncSessionBusy\([\s\S]*?\n\}\n/.exec(src)
  assert.ok(sync, '[B10] syncSessionBusy must still exist')
  assert.ok(
    /await probeSessionBusy\(sid, dispatch, localBusy\)/.test(sync[0]) &&
      /dispatch\(\{ type: 'agent\/setRunning', running: isBusy, sessionId: sid \}\)/.test(sync[0]),
    "[B10] syncSessionBusy must become probe + dispatch({ type: 'agent/setRunning', running: isBusy, ... })",
  )
  assert.equal(
    sync[0].includes('agentSubscribe'),
    false,
    '[B10] the agentSubscribe read must live in probeSessionBusy, not in syncSessionBusy',
  )
}

console.log(`[B] source guard: ${SRC_PATH}`)
assertReconcileShape(readFileSync(SRC_PATH, 'utf8'))
console.log('  PASS B: reconcile effect + probe extraction have the required shape')

// ---------------------------------------------------------------------------
// C. Negative control: every mutated temp copy must go red, by assertion name.
// ---------------------------------------------------------------------------
const realSrc = readFileSync(SRC_PATH, 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'running-reconcile-mutant-'))
console.log('[C] mutant leg: neutered temp copies must be rejected')
try {
  // Mutations are applied INSIDE the reconcile effect slice and spliced back, so
  // a mutant can never be a no-op by accidentally hitting an identical line that
  // lives elsewhere in the 3 000-line bridge (e.g. `running: false` is dispatched
  // by the reattach effect too).
  const effectText = extractReconcileEffect(realSrc)
  // The whole reconcile block = its doc comment through the pinned deps line.
  const markerAt = realSrc.indexOf(EFFECT_MARKER)
  const blockStart = realSrc.lastIndexOf('\n', markerAt) + 1
  const blockEnd = realSrc.indexOf(effectText) + effectText.length
  const reconcileBlock = realSrc.slice(blockStart, blockEnd)

  const mutants = [
    {
      name: 'focus listener never added',
      from: "    window.addEventListener('focus', tick)\n",
      to: '',
      all: false,
      red: /\[B7\] reconcile effect must add a window 'focus' listener/,
    },
    {
      name: "focus listener added but never removed (leak)",
      from: "      window.removeEventListener('focus', tick)\n",
      to: '',
      all: false,
      red: /\[B8\] reconcile cleanup must remove the window 'focus' listener/,
    },
    {
      name: 'tick bound neutered (unbounded polling)',
      from: 'ticks >= RECONCILE_MAX_TICKS',
      to: 'ticks >= 1_000_000_000',
      all: true,
      red: /\[B5\] reconcile loop must hard-stop on `ticks >= RECONCILE_MAX_TICKS`/,
    },
    {
      name: 'interval hardcoded (knob re-inlined)',
      from: 'window.setInterval(tick, RECONCILE_INTERVAL_MS)',
      to: 'window.setInterval(tick, 4000)',
      all: false,
      red: /\[B3\] reconcile interval must be setInterval\(tick, RECONCILE_INTERVAL_MS\)/,
    },
    {
      name: 'cleanup stops tearing the loop down',
      from: '    return () => {\n      stop()\n    }',
      to: '    return undefined',
      all: false,
      red: /\[B9\] reconcile effect must return a cleanup that tears the loop down/,
    },
    {
      name: 'idle verdict no longer dispatches the clear',
      from: "            dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })\n",
      to: '            void 0\n',
      all: false,
      red: /\[B4\] the shouldClearRunning branch must dispatch/,
    },
    {
      name: 'probe swapped for a hardcoded idle guess (read dropped)',
      from: 'void probeSessionBusy(sid, dispatch, lb)',
      to: 'void Promise.resolve(false)',
      all: false,
      red: /\[B4\] reconcile tick must read main through probeSessionBusy/,
    },
    {
      name: 'reconcile effect deleted wholesale (the original bug shape)',
      custom: realSrc.replace(reconcileBlock, ''),
      red: /\[B0\] reconcile effect marker .* missing from useAgentBridge\.ts/,
    },
  ]

  mutants.forEach((m, idx) => {
    const i = idx + 1
    let mutated
    if (m.custom !== undefined) {
      mutated = m.custom
      assert.notEqual(mutated, realSrc, `[C${i}] custom mutant is a no-op copy`)
    } else {
      assert.ok(effectText.includes(m.from), `[C${i}] mutant source text not found in the reconcile effect: ${m.name}`)
      const mutatedEffect = m.all
        ? effectText.split(m.from).join(m.to)
        : effectText.replace(m.from, m.to)
      assert.notEqual(mutatedEffect, effectText, `[C${i}] mutant is a no-op: ${m.name}`)
      mutated = realSrc.replace(effectText, mutatedEffect)
      assert.notEqual(mutated, realSrc, `[C${i}] splice did not change the source: ${m.name}`)
    }
    const file = join(tmp, `mutant-${i}.ts`)
    writeFileSync(file, mutated, 'utf8')

    let err = null
    try {
      assertReconcileShape(readFileSync(file, 'utf8'))
    } catch (e) {
      err = e
    }
    assert.ok(err, `[C${i}] mutant must go RED (${m.name}) — guard stayed green`)
    const label = `${err.name}: ${err.message}`.split('\n')[0]
    assert.match(label, m.red, `[C${i}] ${m.name} must fail by assertion name, got: ${label}`)
    console.log(`  PASS C${i} red as required — ${m.name}\n         ${label.slice(0, 110)}`)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log('runningReconcile.selfcheck: ALL PASS')
