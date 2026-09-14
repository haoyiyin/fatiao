// Run: node apps/desktop/src/main/agent/stopKeepsQueue.selfcheck.mjs
//
// Stop must leave the queued follow-ups alone: nothing sent, nothing cleared.
//
// Why this file exists: pi drains the followUp queue at a turn boundary and
// `abort()` does NOT gate that drain — a queued message is injected as a fresh
// (already-aborting) turn, so it vanishes from the queue and shows up as a stray
// user turn. `installStopKeepsQueue` bails in `shouldStopAfterTurn` (public Agent
// field, read per run) so the run ends BEFORE the drain.
//
// The fake stream mirrors the real loop contract: async iterator of
// start/text_* events + `result()`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '@earendil-works/pi-agent-core'
import { installStopKeepsQueue } from './queueOps.ts'

const dir = dirname(fileURLToPath(import.meta.url))
const MODEL = { id: 'fake', name: 'fake', api: 'openai-completions', provider: 'fake', baseUrl: '', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }
const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assistant = (text, stopReason) => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'fake', provider: 'fake', model: 'fake', usage: USAGE, stopReason, timestamp: Date.now() })
const user = (t) => ({ role: 'user', content: [{ type: 'text', text: t }], timestamp: Date.now() })

/** mode 'hang' = waits for abort (mid-stream stop); 'fast' = finishes a turn at once. */
function makeStreamFn(mode, onCall) {
  return async (_model, _ctx, opts) => {
    onCall?.()
    const signal = opts?.signal
    let resolveResult
    const resultP = new Promise((r) => { resolveResult = r })
    const partial = { ...assistant('', undefined), content: [{ type: 'text', text: '' }] }
    const gen = (async function* () {
      yield { type: 'start', partial }
      if (mode === 'hang' && !signal.aborted) {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }))
      }
      const final = signal?.aborted ? assistant('', 'aborted') : assistant('done', 'stop')
      resolveResult(final)
      yield { type: 'done' }
    })()
    return { [Symbol.asyncIterator]: () => gen, result: () => resultP }
  }
}

const delivered = (agent, needle) =>
  agent.state.messages.some((m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(needle))

// ── 0. the guard must actually reach the loop config on THIS pi version ──
// (pi 0.80.x does not wire agent.shouldStopAfterTurn into the config; a
//  version bump that drops the wiring would otherwise silently disable us.)
{
  const agent = new Agent({ streamFn: makeStreamFn('fast'), initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] } })
  installStopKeepsQueue(agent)
  const cfg = agent.createLoopConfig?.({})
  assert.ok(cfg && typeof cfg.shouldStopAfterTurn === 'function', 'loop config carries the stop guard')
  // A pi AgentSession wrapper has no createLoopConfig — passing one by mistake must
  // resolve to `.agent`, not silently no-op (shipped bug 2026-09-14: queue got sent).
  const inner = new Agent({ streamFn: makeStreamFn('fast'), initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] } })
  installStopKeepsQueue({ agent: inner })
  const cfg2 = inner.createLoopConfig?.({})
  assert.ok(cfg2 && typeof cfg2.shouldStopAfterTurn === 'function', 'session wrapper resolves to the real Agent')
  installStopKeepsQueue({}) // hostile shape: warn, never throw
  console.log('PASS loop config carries the guard')
}

// ── 1. mid-stream Stop (the common path) ────────────────────────────────
{
  const agent = new Agent({ streamFn: makeStreamFn('hang'), initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] } })
  installStopKeepsQueue(agent)
  const run = agent.prompt('go').catch(() => {})
  await sleep(20)
  await agent.followUp(user('Q1'))
  agent.abort()
  await run
  assert.equal(agent.followUpQueue.hasItems(), true, 'mid-stream stop keeps the queue')
  assert.equal(delivered(agent, 'Q1'), false, 'mid-stream stop sends nothing')
  console.log('PASS mid-stream Stop: queue kept, nothing sent')
}

// ── 2. Stop landing in the turn-end window (the drain race) ─────────────
{
  let injected = false
  let calls = 0
  const agent = new Agent({ streamFn: makeStreamFn('fast', () => calls++), initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] } })
  installStopKeepsQueue(agent)
  const guard = agent.shouldStopAfterTurn
  // Queue + abort exactly where the hazard lives: after the turn, before the drain.
  agent.shouldStopAfterTurn = async (ctx, signal) => {
    if (!injected) {
      injected = true
      await agent.followUp(user('Q1'))
      agent.abort()
    }
    return guard(ctx, signal)
  }
  await agent.prompt('go').catch(() => {})
  assert.equal(agent.followUpQueue.hasItems(), true, 'turn-end stop keeps the queue')
  assert.equal(delivered(agent, 'Q1'), false, 'turn-end stop sends nothing')
  assert.equal(calls, 1, 'turn-end stop starts no new turn')
  console.log('PASS turn-end Stop race: queue kept, nothing sent, no new turn')
}

// ── 3. the guard must not disturb normal runs ───────────────────────────
{
  let calls = 0
  const agent = new Agent({
    streamFn: makeStreamFn('fast', () => calls++),
    shouldStopAfterTurn: () => false,
    initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] },
  })
  installStopKeepsQueue(agent)
  await agent.prompt('go').catch(() => {})
  assert.equal(calls, 1, 'normal run untouched by the guard')
  assert.equal(agent.shouldStopAfterTurn !== undefined, true, 'previous hook survives (chained, not clobbered)')
  console.log('PASS normal run untouched')
}

// ── 4. production wiring: both session factories install it ─────────────
{
  const inproc = readFileSync(join(dir, 'piSession.ts'), 'utf8')
  const worker = readFileSync(join(dir, 'sandbox/agentWorker.ts'), 'utf8')
  const after = (src, marker) => {
    const at = src.indexOf('installStopKeepsQueue(session.agent)')
    return at > 0 && src.indexOf(marker) < at
  }
  assert.ok(after(inproc, 'createAgentSession'), 'inproc session installs the guard after createAgentSession')
  assert.ok(after(worker, 'createAgentSession'), 'sandbox worker session installs the guard after createAgentSession')
  assert.ok(inproc.includes('installStopKeepsQueue(session.agent)'), 'inproc installs it on the pi Agent (session.agent), not the wrapper')
  assert.ok(worker.includes('installStopKeepsQueue(session.agent)'), 'worker installs it on the pi Agent (session.agent), not the wrapper')
  assert.ok(!inproc.includes('clearQueue()') && !worker.includes('abortKeepQueue'), 'no clear/restore dance left (that flickered the UI)')
  console.log('PASS production wiring')
}

console.log('\nAll stop-keeps-queue checks passed')
