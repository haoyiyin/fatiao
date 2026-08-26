/**
 * Assert-based selfcheck for SubagentManager pure behavior (no LLM).
 * Run: node --experimental-strip-types apps/desktop/src/main/agent/subagent/subagentManager.selfcheck.ts
 * or via tsx if available.
 */
import { SubagentManager } from './SubagentManager'
import {
  MAX_CONCURRENT,
  appendCapped,
  friendlySubagentError,
  type SubagentRunDeps,
} from './types'
import type { ChildSessionHandle, ChildSessionOpts } from './childSession'
import type { AgentEvent } from '../types'

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// ── pure helpers ──
// Isolation lives in runChildSession (fresh ModelRuntime per child), verified by
// childRuntime.selfcheck.mjs. This file keeps the runChild fake — do not call ModelRuntime.create here.
assert(MAX_CONCURRENT === 10, 'MAX_CONCURRENT default is 10 per session')
assert(appendCapped('ab', 'cdef', 5) === 'bcdef', 'appendCapped trims head')
assert(friendlySubagentError('parent_abort') === '已停止', 'parent_abort → 已停止 (zh default)')
assert(friendlySubagentError('parent_abort', 'en') === 'Stopped', 'parent_abort → Stopped (en)')
assert(friendlySubagentError('session_delete', 'en') === 'Session deleted', 'session_delete en')
assert(friendlySubagentError('superseded') === '已被新任务取代', 'superseded zh')
assert(friendlySubagentError('boom') === 'boom', 'unknown error passthrough')

// ── fake child runner ──
function fakeRunChild(opts: ChildSessionOpts): Promise<ChildSessionHandle> {
  return new Promise((resolve) => {
    const onAbort = () => {
      /* signal */
    }
    if (opts.signal.aborted) {
      resolve({
        abort: async () => {},
        dispose: () => {},
        steer: async () => {},
        done: Promise.resolve({ ok: false, text: '', error: 'cancelled' }),
      })
      return
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    // hang until abort or short timer completes
    const done = new Promise<{ ok: boolean; text: string; error?: string }>((res) => {
      const t = setTimeout(() => {
        opts.onTextDelta('hello')
        res({ ok: true, text: 'hello' })
      }, 50)
      opts.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t)
          res({ ok: false, text: '', error: 'cancelled' })
        },
        { once: true },
      )
    })
    resolve({
      abort: async () => {},
      dispose: () => {},
      steer: async () => {
        throw new Error('steer not supported by this session runtime')
      },
      done,
    })
  })
}

const deps = {
  sessionCwd: '/tmp/ft-subagent-sc',
  dataRoot: '/tmp/ft-subagent-sc-data',
  model: {} as SubagentRunDeps['model'],
  modelRuntime: {} as SubagentRunDeps['modelRuntime'],
  permissionMode: 'default' as const,
}

async function main(): Promise<void> {
  const events: AgentEvent[] = []
  const ac = new AbortController()
  const mgr = new SubagentManager({
    parentSessionId: 's1',
    parentRunId: 'r1',
    emit: (e) => events.push(e),
    signal: ac.signal,
    deps,
    runChild: fakeRunChild,
  })

  // spawn more than MAX_CONCURRENT — extras stay queued
  const ids: string[] = []
  for (let i = 0; i < MAX_CONCURRENT + 3; i++) {
    const s = mgr.spawnWithPrompt({
      name: `n${i}`,
      prompt: `p${i}`,
      description: `d${i}`,
      runInBackground: true,
    })
    ids.push(s.agent_id)
  }
  const snap = mgr.snapshot()
  const running = snap.filter((a) => a.status === 'running').length
  const queued = snap.filter((a) => a.status === 'queued').length
  assert(running === MAX_CONCURRENT, `running capped at ${MAX_CONCURRENT} (got ${running})`)
  assert(queued === 3, `queued extras = 3 (got ${queued})`)
  assert(mgr.hasActive(), 'hasActive while running')

  // cancelAll marks cancelled immediately
  await mgr.cancelAndDrain('parent_abort', 2000)
  const after = mgr.snapshot()
  assert(
    after.every((a) => a.status === 'cancelled'),
    'all cancelled after cancelAndDrain',
  )
  assert(
    after.every((a) => a.error === 'parent_abort'),
    'raw error code kept for UI mapping',
  )
  assert(!mgr.hasActive(), 'no active after drain')

  // injected cap — Manager honors opts.maxConcurrent over the bare constant
  const acI = new AbortController()
  const mgrInject = new SubagentManager({
    parentSessionId: 'si',
    parentRunId: 'ri',
    emit: () => {},
    signal: acI.signal,
    deps,
    runChild: fakeRunChild,
    maxConcurrent: 2,
  })
  for (let i = 0; i < 5; i++) {
    mgrInject.spawnWithPrompt({
      name: `ni${i}`,
      prompt: `p${i}`,
      description: `d${i}`,
      runInBackground: true,
    })
  }
  const snapI = mgrInject.snapshot()
  assert(
    snapI.filter((a) => a.status === 'running').length === 2,
    'injected maxConcurrent=2 caps running at 2',
  )
  assert(
    snapI.filter((a) => a.status === 'queued').length === 3,
    'injected maxConcurrent=2 queues the rest (3)',
  )
  await mgrInject.cancelAndDrain('parent_abort', 2000)

  // superseded-style: new manager not tested here; waiters resolve on cancel
  const ac2 = new AbortController()
  const mgr2 = new SubagentManager({
    parentSessionId: 's2',
    parentRunId: 'r2',
    emit: () => {},
    signal: ac2.signal,
    deps,
    runChild: fakeRunChild,
  })
  const fg = mgr2.spawnWithPrompt({
    name: '小研',
    prompt: 'x',
    description: 'research',
    runInBackground: false,
  })
  assert(!!fg.done, 'foreground returns done promise')
  const waitP = mgr2.waitUntilDone(fg.agent_id)
  await mgr2.cancelAndDrain('parent_abort', 2000)
  const view = await waitP
  assert(view.status === 'cancelled', 'waiter resolves cancelled')
  assert(view.error === 'parent_abort', 'waiter sees raw reason')

  console.log('\nAll subagent manager checks PASS')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
