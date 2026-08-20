#!/usr/bin/env node
/**
 * runContext ALS selfcheck — run:
 *   node apps/desktop/src/main/agent/runContext.selfcheck.mjs
 * (imports sibling runContext.ts via Node typeless ESM, same as harnessTools.selfcheck.mjs)
 *
 * Covers: nested session/run scopes, overlapping runs isolation, and no
 * fallback leakage from set* inside ALS.
 */
import { ok as assert } from 'node:assert/strict'
import {
  withAgentSessionId,
  withAgentRunId,
  getCurrentAgentSessionId,
  getCurrentAgentRunId,
  setCurrentAgentSessionId,
} from './runContext.ts'

let failed = 0
function check(cond, label) {
  if (!cond) {
    failed++
    console.error('FAIL:', label)
  } else {
    console.log('PASS:', label)
  }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 1. Nested sessions: inner sees B, outer sees A after inner resolves.
{
  const r = await withAgentSessionId('A', async () => {
    const inner = await withAgentSessionId('B', async () => getCurrentAgentSessionId())
    return { inner, outer: getCurrentAgentSessionId() }
  })
  check(r.inner === 'B', 'nested session: inner sees B')
  check(r.outer === 'A', 'nested session: outer sees A after inner resolves')
}

// 2. Nested runs: inner sees R2, outer sees R1; sessionId preserved.
{
  const r = await withAgentSessionId('S', () =>
    withAgentRunId('R1', async () => {
      const inner = await withAgentRunId('R2', async () => ({
        runId: getCurrentAgentRunId(),
        sessionId: getCurrentAgentSessionId(),
      }))
      return {
        inner,
        outerRunId: getCurrentAgentRunId(),
        outerSessionId: getCurrentAgentSessionId(),
      }
    }),
  )
  check(r.inner.runId === 'R2', 'nested run: inner sees R2')
  check(r.inner.sessionId === 'S', 'nested run: inner preserves sessionId')
  check(r.outerRunId === 'R1', 'nested run: outer sees R1 after inner resolves')
  check(r.outerSessionId === 'S', 'nested run: outer preserves sessionId')
}

// 3. Two overlapping sessions: each async work sees its own id throughout.
{
  const [a, b] = await Promise.all([
    withAgentSessionId('A', async () => {
      await delay(10)
      const before = getCurrentAgentSessionId()
      await delay(30)
      return { before, after: getCurrentAgentSessionId() }
    }),
    withAgentSessionId('B', async () => {
      await delay(20)
      const before = getCurrentAgentSessionId()
      await delay(20)
      return { before, after: getCurrentAgentSessionId() }
    }),
  ])
  check(a.before === 'A' && a.after === 'A', 'overlap: A sees A across awaits')
  check(b.before === 'B' && b.after === 'B', 'overlap: B sees B across awaits')
}

// 4. set* inside ALS writes only the current store; fallback stays null.
{
  const r = await withAgentSessionId('A', async () => {
    setCurrentAgentSessionId('LEAK')
    return getCurrentAgentSessionId()
  })
  check(r === 'LEAK', 'setCurrentAgentSessionId writes current ALS store')
  check(getCurrentAgentSessionId() === null, 'fallback sessionId null after run ends')
  check(getCurrentAgentRunId() === null, 'fallback runId null after run ends')
}

if (failed) {
  console.error(`\nrunContext.selfcheck: ${failed} failed`)
  process.exit(1)
}
console.log('\nrunContext.selfcheck: all passed')
