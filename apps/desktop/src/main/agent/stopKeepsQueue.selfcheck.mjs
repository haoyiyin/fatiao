// Run: node apps/desktop/src/main/agent/stopKeepsQueue.selfcheck.mjs
//
// Stop must leave the queued follow-ups alone: nothing sent, nothing cleared.
//
// Why: pi's AgentSession auto-continues after a run —
//   _runAgentPrompt:  await agent.prompt(m); while (await _handlePostAgentRun()) await agent.continue()
//   _handlePostAgentRun -> ... -> this.agent.hasQueuedMessages()
//   Agent.continue() drains steering/followUp into a FRESH run (fresh abort
//   controller → not aborted → the model really answers it).
// The loop config cannot stop that (the trigger sits outside the loop), so
// `abortKeepingQueue` lifts the Agent queues out for the abort window: the
// session mirror (UI source) stays untouched and `hasQueuedMessages()` is false
// for the whole post-run decision. Nothing is lost — items go back in order.
//
// The fake stream mirrors the real loop contract: async iterator of start/done
// events + `result()`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '@earendil-works/pi-agent-core'
import { abortKeepingQueue } from './queueOps.ts'

const dir = dirname(fileURLToPath(import.meta.url))
const MODEL = { id: 'fake', name: 'fake', api: 'openai-completions', provider: 'fake', baseUrl: '', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }
const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assistant = (text, stopReason) => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'fake', provider: 'fake', model: 'fake', usage: USAGE, stopReason, timestamp: Date.now() })
const user = (t) => ({ role: 'user', content: [{ type: 'text', text: t }], timestamp: Date.now() })

/** 1st call waits for the abort (mid-stream Stop), later calls finish at once. */
function makeStreamFn(onCall, hangFirst = true) {
  let calls = 0
  return async (_model, _ctx, opts) => {
    calls++
    const n = calls
    onCall?.(n)
    const signal = opts?.signal
    let resolveResult
    const resultP = new Promise((r) => { resolveResult = r })
    const partial = { ...assistant('', undefined), content: [{ type: 'text', text: '' }] }
    const gen = (async function* () {
      yield { type: 'start', partial }
      if (hangFirst && n === 1 && !signal.aborted) {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }))
      }
      resolveResult(signal?.aborted ? assistant('', 'aborted') : assistant('done', 'stop'))
      yield { type: 'done' }
    })()
    return { [Symbol.asyncIterator]: () => gen, result: () => resultP }
  }
}

const delivered = (agent, needle) =>
  agent.state.messages.some((m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(needle))

const newAgent = (onCall, hangFirst = true) =>
  new Agent({ streamFn: makeStreamFn(onCall, hangFirst), initialState: { model: MODEL, systemPrompt: 's', tools: [], messages: [] } })

/** Emulates AgentSession._runAgentPrompt + AgentSession.abort() (idle = whole loop done). */
function makeSession(agent) {
  let finish
  const finished = new Promise((r) => { finish = r })
  const session = {
    agent,
    finished,
    async prompt(text) {
      try {
        await agent.prompt(text)
        while (agent.hasQueuedMessages()) await agent.continue() // _handlePostAgentRun
      } finally {
        finish()
      }
    },
    async abort() {
      agent.abort()
      await finished // AgentSession.abort() waits for isIdle = after the post-run decision
    },
  }
  return session
}

// ── 1. the hazard we exist for: plain abort gets the queue eaten ─────────
{
  const agent = newAgent()
  const session = makeSession(agent)
  const run = session.prompt('go').catch(() => {})
  await sleep(20)
  agent.followUp(user('Q1'))
  agent.abort() // bare abort — what pi offers
  await run
  assert.equal(agent.followUpQueue.hasItems(), false, 'pi itself drains the queue after a bare abort')
  assert.equal(delivered(agent, 'Q1'), true, 'pi itself sends the queued message after a bare abort')
  console.log('PASS (hazard pinned) bare abort sends the queue — that is what abortKeepingQueue prevents')
}

// ── 2. mid-stream Stop with the hold: queue kept, nothing sent ───────────
{
  let calls = 0
  const agent = newAgent((n) => { calls = n })
  const session = makeSession(agent)
  const run = session.prompt('go').catch(() => {})
  await sleep(20)
  agent.followUp(user('Q1'))
  let queuedWhileHeld = null
  const held = abortKeepingQueue({
    agent,
    abort: async () => {
      queuedWhileHeld = agent.hasQueuedMessages() // read exactly where pi decides
      await session.abort()
    },
  })
  await held
  await run
  assert.equal(queuedWhileHeld, false, 'hasQueuedMessages() is false while the abort settles → no auto-continue')
  assert.equal(agent.followUpQueue.hasItems(), true, 'queue is put back after the stop')
  assert.equal(delivered(agent, 'Q1'), false, 'stop sends nothing')
  assert.equal(calls, 1, 'stop starts no new turn')
  console.log('PASS mid-stream Stop: held during, restored after, nothing sent')
}

// ── 3. Stop at the turn-end window (the drain race) ─────────────────────
{
  let calls = 0
  const agent = newAgent((n) => { calls = n })
  const session = makeSession(agent)
  // Park the loop where the hazard lives: after the turn, right before pi reads
  // the follow-up queue (the steering poll is the last await in between), and let
  // the Stop land from outside — exactly like the real IPC does.
  const origSteerDrain = agent.steeringQueue.drain.bind(agent.steeringQueue)
  let parked
  const parked$ = new Promise((r) => { parked = r })
  let openGate
  const gate = new Promise((r) => { openGate = r })
  let returnOut = null
  agent.steeringQueue.drain = async () => {
    const out = origSteerDrain()
    if (!returnOut) {
      returnOut = out
      agent.followUp(user('Q1')) // queued in the drain window
      parked()
      await gate
    }
    return out
  }
  let heldObserved = null
  const stop = parked$.then(() => {
    const p = abortKeepingQueue({
      agent,
      abort: async () => {
        heldObserved = agent.hasQueuedMessages() // read exactly where pi decides
        await session.abort()
      },
    })
    openGate()
    return p
  })
  await session.prompt('go')
  await stop
  assert.equal(heldObserved, false, 'queue is held while pi decides → no auto-continue')
  assert.equal(agent.followUpQueue.hasItems(), true, 'turn-end stop keeps the queue')
  assert.equal(delivered(agent, 'Q1'), false, 'turn-end stop sends nothing')
  assert.equal(calls, 1, 'turn-end stop starts no new turn')
  console.log('PASS turn-end Stop race: queue kept, nothing sent, no new turn')
}

// ── 4. normal runs keep pi's delivery semantics ─────────────────────────
{
  let calls = 0
  const agent = newAgent((n) => { calls = n }, false)
  const session = makeSession(agent)
  agent.followUp(user('Q1'))
  await session.prompt('go')
  assert.equal(agent.followUpQueue.hasItems(), false, 'queue is consumed at the end of a normal run')
  assert.equal(delivered(agent, 'Q1'), true, 'queued message still fires when nothing was stopped')
  assert.equal(calls, 2, 'queued message runs as its own turn')
  console.log('PASS normal run keeps pi semantics (queued message fires at run end)')
}

// ── 5. hostile shapes must warn, never throw ────────────────────────────
{
  await abortKeepingQueue({ abort: async () => {} }) // no agent
  console.log('PASS unexpected shape warns instead of throwing')
}

// ── 6. production wiring ────────────────────────────────────────────────
{
  const inproc = readFileSync(join(dir, 'piSession.ts'), 'utf8')
  const worker = readFileSync(join(dir, 'sandbox/agentWorker.ts'), 'utf8')
  const ops = readFileSync(join(dir, 'queueOps.ts'), 'utf8')
  assert.ok(ops.includes('export async function abortKeepingQueue'), 'queueOps exports abortKeepingQueue')
  assert.ok(!ops.includes('installStopKeepsQueue'), 'loop-config hook is gone (it cannot stop the session-level continue)')
  assert.ok(inproc.includes('abortKeepingQueue(session)') && !inproc.includes('void session.abort()'), 'inproc stop goes through abortKeepingQueue')
  assert.ok(worker.includes('abortKeepingQueue(activeSession)') && !worker.includes('void activeSession?.abort()'), 'worker stop goes through abortKeepingQueue')
  console.log('PASS production wiring')
}

console.log('\nAll stop-keeps-queue checks passed')
