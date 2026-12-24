#!/usr/bin/env node
/**
 * bots/a2a selfcheck — run:
 *   node --import tsx apps/desktop/src/main/bots/a2a.selfcheck.mjs
 *
 * WHY (issue #253): once one bot can call another, the only thing standing
 * between the product and an infinite (and infinitely billed) bot conversation is
 * this module. Every assertion below is one of those guards, driven through the
 * REAL `invokeA2a` / `parseBotMentions` / `singleChatDelegation` — the target run
 * itself is the only injected piece (`runTargetFn`), so a guard can never be
 * "proved" by a stub that re-implements it.
 *
 * Negative controls (mutation, run by the parent from a copy):
 *   · delete the `targetBotId === callerBotId || chain.includes(targetBotId)` line
 *     → "A->A is E_A2A_CYCLE" / "A->B->A is E_A2A_CYCLE" go RED;
 *   · change `chain.length >= maxHops` to `>` → "5th hop is E_A2A_MAX_HOPS" RED;
 *   · drop `excludeBotId` from the mention candidate filter
 *     → "self-mention is excluded" RED;
 *   · stop appending the trace (comment out appendA2aTrace)
 *     → "trace is on disk" RED.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const a2a = await import('./a2a.ts')
const store = await import('./store.ts')
const allowlist = await import('../agent/routineAllowlist.ts')

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    const out = fn()
    if (out && typeof out.then === 'function') {
      throw new Error('async assertion must use checkAsync')
    }
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-a2a-'))

/** A run target that records every request and answers with a fixed text. */
function recorder(reply = 'ok from the other bot') {
  const calls = []
  const fn = async (req) => {
    calls.push(req)
    return { ok: true, text: reply }
  }
  return { fn, calls }
}

try {
  // ── Fixtures: three bots, one of them with a secret-shaped soul ────────────
  const LONG_SOUL = `sk-livesecret1234567890 You are the research bot. ${'context '.repeat(60)} end.`
  store.createBot(root, { id: 'bot-a', name: 'Alpha', soul: 'Research and summarise.' })
  store.createBot(root, { id: 'bot-b', name: 'Beta', soul: LONG_SOUL })
  store.createBot(root, { id: 'bot-c', name: 'Gamma', soul: 'Writes the slides.' })
  store.createBot(root, { id: 'bot-d', name: 'Delta' })
  store.createBot(root, { id: 'bot-e', name: 'Epsilon' })
  // Never a member of any chain below — the hop-budget tests need a target that
  // is NOT already in the chain (that would be a cycle, a different guard).
  store.createBot(root, { id: 'bot-f', name: 'Zeta' })
  const bots = store.listBots(root)

  // ── 1. Peer discovery ─────────────────────────────────────────────────────
  check('[1] peers exclude the caller and list exactly id/name/avatar/soulSummary', () => {
    const peers = a2a.listPeerBots(root, 'bot-a')
    assert.deepEqual(
      peers.map((p) => p.id).sort(),
      ['bot-b', 'bot-c', 'bot-d', 'bot-e', 'bot-f', 'default'],
    )
    for (const peer of peers) {
      const extra = Object.keys(peer).filter((k) => !['id', 'name', 'avatar', 'soulSummary'].includes(k))
      assert.equal(extra.length, 0, `peer leaked extra keys: ${extra.join(',')}`)
      assert.equal(typeof peer.soulSummary, 'string')
    }
  })

  check('[1b] peer cards never carry the raw soul or a secret-shaped token', () => {
    const peers = a2a.listPeerBots(root, 'bot-a')
    const beta = peers.find((p) => p.id === 'bot-b')
    assert.ok(beta, 'bot-b must be listed')
    assert.equal(beta.rawSoul, undefined)
    assert.equal(beta.soul, undefined, 'the full soul must not be on the card')
    const json = JSON.stringify(peers)
    assert.ok(!json.includes('sk-livesecret'), 'a secret-shaped token must be redacted')
    assert.ok(beta.soulSummary.endsWith('…'), 'an over-long soul must be cut, not silently kept')
    assert.ok(beta.soulSummary.includes('[redacted]'), 'the secret-shaped token must be replaced, not dropped')
    assert.ok(beta.soulSummary.length <= a2a.A2A_SOUL_SUMMARY_MAX_CHARS)
    assert.ok(beta.soulSummary.length < LONG_SOUL.length, 'the card must be shorter than the soul')
    assert.ok(!json.includes(LONG_SOUL), 'the full soul must never be on a card')
  })

  check('[1c] peers respect the caller exclusion and never include the caller', () => {
    assert.ok(!a2a.listPeerBots(root, 'bot-b').some((p) => p.id === 'bot-b'))
    assert.ok(a2a.listPeerBots(root).some((p) => p.id === 'bot-b'), 'no caller ⇒ everyone is a peer')
  })

  // ── 2. A → B: the target really runs as B, and the trace lands on disk ────
  await checkAsync('[2] A→B runs the target with botId=bot-b and records an ok trace', async () => {
    const rec = recorder('beta says hello')
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'summarise the doc',
      parentSessionId: 'main',
      runTargetFn: rec.fn,
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.code}: ${res.message}`)
    assert.equal(res.reply, 'beta says hello')
    assert.equal(rec.calls.length, 1)
    assert.equal(rec.calls[0].botId, 'bot-b', 'the run must execute AS the target bot')
    assert.equal(rec.calls[0].callerBotId, 'bot-a')
    assert.equal(rec.calls[0].sessionId, a2a.a2aSessionId('bot-b'))
    assert.deepEqual(rec.calls[0].hopChain, ['bot-a'])
    assert.equal(rec.calls[0].message, 'summarise the doc')
    assert.equal(res.trace.status, 'ok')
    assert.equal(res.trace.hopDepth, 0)
    assert.equal(res.trace.parentSessionId, 'main')

    const file = a2a.a2aTracesPath(root)
    assert.ok(existsSync(file), 'a2a-traces.jsonl must exist')
    const rows = readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    const row = rows[rows.length - 1]
    assert.equal(row.id, res.trace.id)
    assert.equal(row.callerBotId, 'bot-a')
    assert.equal(row.targetBotId, 'bot-b')
    assert.equal(row.status, 'ok')
    assert.equal(typeof row.durationMs, 'number')
    assert.equal(typeof row.createdAt, 'number')
    assert.equal(row.summary, 'beta says hello')
    assert.equal(row.requestSummary, 'summarise the doc')
    assert.equal(res.trace.requestSummary, 'summarise the doc')
  })

  await checkAsync('[2b] requestSummary persists on success and redacts secret-shaped tokens', async () => {
    const rec = recorder('ok')
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: '  Please ask sk-livesecret1234567890 and Bearer abcdefghijkl about\n reports  ',
      parentSessionId: 'summary-success',
      runTargetFn: rec.fn,
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.code}: ${res.message}`)
    const expected = 'Please ask [redacted] and [redacted] about reports'
    assert.equal(res.trace.requestSummary, expected)
    assert.ok(!res.trace.requestSummary.includes('sk-livesecret'), 'secret token leaked')
    assert.ok(!res.trace.requestSummary.includes('abcdefghijkl'), 'bearer token leaked')
    const rows = a2a.readA2aTraces(root, { parentSessionId: 'summary-success' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].requestSummary, expected)
  })

  await checkAsync('[2c] refused A2A calls still persist requestSummary', async () => {
    const rec = recorder()
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-a',
      message: '  nested   loop request  ',
      parentSessionId: 'summary-refused',
      runTargetFn: rec.fn,
    })
    assert.equal(res.ok, false)
    assert.equal(res.trace.status, 'cycle')
    assert.equal(res.trace.requestSummary, 'nested loop request')
    const rows = a2a.readA2aTraces(root, { parentSessionId: 'summary-refused' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].requestSummary, 'nested loop request')
  })

  await checkAsync('[2d] whitespace-only or empty messages omit requestSummary', async () => {
    for (const [i, message] of ['   \n\t ', ''].entries()) {
      const rec = recorder('ok')
      const res = await a2a.invokeA2a({
        dataRoot: root,
        callerBotId: 'bot-a',
        targetBotId: 'bot-b',
        message,
        parentSessionId: `summary-empty-${i}`,
        runTargetFn: rec.fn,
      })
      assert.equal(res.ok, true, res.ok ? '' : `${res.code}: ${res.message}`)
      assert.equal('requestSummary' in res.trace, false, 'empty message must omit requestSummary')
      const rows = a2a.readA2aTraces(root, { parentSessionId: `summary-empty-${i}` })
      assert.equal(rows.length, 1)
      assert.equal('requestSummary' in rows[0], false)
    }
    assert.equal(a2a.summarizeRequest('  \n\t '), undefined)
    assert.equal(a2a.summarizeRequest(''), undefined)
    const long = a2a.summarizeRequest('x'.repeat(a2a.A2A_TRACE_SUMMARY_MAX_CHARS + 50))
    assert.equal(long.length, a2a.A2A_TRACE_SUMMARY_MAX_CHARS)
    assert.ok(long.endsWith('…'))
  })

  // ── 3. Mentions (single-chat `@bot`) ──────────────────────────────────────
  check('[3] @id and @Name both resolve, in textual order, de-duplicated', () => {
    assert.deepEqual(a2a.parseBotMentions('hey @Alpha and @bot-c — go', bots), ['bot-a', 'bot-c'])
    assert.deepEqual(a2a.parseBotMentions('@Beta first, @Alpha second', bots), ['bot-b', 'bot-a'])
    assert.deepEqual(a2a.parseBotMentions('@Alpha @alpha @BOT-A', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('no mention here', bots), [])
    assert.deepEqual(a2a.parseBotMentions(undefined, bots), [])
  })

  check('[3b] mentions are case-insensitive and bounded on both sides', () => {
    assert.deepEqual(a2a.parseBotMentions('@alpha', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('@Alpha!', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('@AlphaX', bots), [], 'a longer word is not a mention')
    assert.deepEqual(a2a.parseBotMentions('@bot-b2', bots), [], 'a longer id is not a mention')
  })

  check('[3c] self-mention is excluded (no self-delegation)', () => {
    assert.deepEqual(a2a.parseBotMentions('@Alpha and @Beta', bots, 'bot-a'), ['bot-b'])
    assert.deepEqual(a2a.parseBotMentions('@Alpha only', bots, 'bot-a'), [])
  })

  // A real address is not a mention. `user@Alpha.com` used to delegate to Alpha,
  // spending a live run on an email address that was never meant for a bot.
  check('[3c1] an email address is NOT a mention (left boundary is an email local part)', () => {
    const no = (text) => assert.deepEqual(a2a.parseBotMentions(text, bots), [], text)
    no('Please email user@Alpha.com about invoices')
    no('user@Alpha.com')
    no('foo.bar@Alpha')
    no('a_1@Alpha')
    no('foo-bar@Alpha')
    no('foo+tag@Alpha')
    no('mail me: USER@BOT-C.example')
    // …while the same address with a space or punctuation before it is a mention.
    assert.deepEqual(a2a.parseBotMentions('write to user @Alpha', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('mail sent (see user@Alpha.com), cc @Alpha', bots), ['bot-a'])
  })

  // CJK text runs straight into `@Bot` with no space, and must still delegate:
  // only ASCII local-part characters count as "part of a word" on the left.
  check('[3c2] CJK text immediately before @Bot still resolves', () => {
    assert.deepEqual(a2a.parseBotMentions('请问@Alpha', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('帮我问@Alpha，谢谢', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('问一下@Alpha 吧', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('確認してください@bot-c。', bots), ['bot-c'])
    assert.deepEqual(a2a.parseBotMentions('「@Alpha」', bots), ['bot-a'])
    assert.deepEqual(a2a.parseBotMentions('(@Alpha)', bots), ['bot-a'])
  })

  await checkAsync('[3c3] an email address never reaches the peer bot (no live run)', async () => {
    const rec = recorder()
    const delegation = await a2a.singleChatDelegation({
      dataRoot: root,
      callerBotId: 'bot-a',
      text: 'Please email user@Beta.com about the invoices',
      parentSessionId: 'main',
      runTargetFn: rec.fn,
    })
    assert.equal(delegation, null, 'an address must not start a delegation')
    assert.equal(rec.calls.length, 0, 'no peer run may be spent on an address')
  })

  await checkAsync('[3d] single-chat @BotB delegation asks B and returns a host note', async () => {
    const rec = recorder('B was asked')
    const delegation = await a2a.singleChatDelegation({
      dataRoot: root,
      callerBotId: 'bot-a',
      text: '@Beta please review this',
      parentSessionId: 'main',
      runTargetFn: rec.fn,
    })
    assert.ok(delegation, 'a mention of another bot must produce a delegation')
    assert.deepEqual(delegation.addressedBotIds, ['bot-b'])
    assert.equal(delegation.traces.length, 1)
    assert.equal(delegation.traces[0].targetBotId, 'bot-b')
    assert.ok(delegation.note.includes('B was asked'), 'the peer reply must be in the note')
    assert.ok(delegation.note.includes('Beta'), 'the note must name the peer bot')
    assert.ok(/not the user/i.test(delegation.note), 'the note must say these words are not the user')
    assert.equal(rec.calls[0].botId, 'bot-b')

    const none = await a2a.singleChatDelegation({
      dataRoot: root,
      callerBotId: 'bot-a',
      text: 'just my own question',
      runTargetFn: rec.fn,
    })
    assert.equal(none, null, 'no mention ⇒ no delegation, no extra run')

    // The note is host annotation persisted into the transcript, so its header and
    // reply-line shape are also what `attachmentContext` strips for display. Both
    // gates carry this literal: change the wording here and THIS goes red.
    assert.ok(
      delegation.note.startsWith('--- host: A2A replies from other bots (not the user) ---\n[A2A · '),
      `unexpected A2A note shape: ${delegation.note}`,
    )
  })

  // ── 4. Cycles ─────────────────────────────────────────────────────────────
  await checkAsync('[4] A→A is refused with E_A2A_CYCLE, before any run', async () => {
    const rec = recorder()
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-a',
      message: 'talk to yourself',
      runTargetFn: rec.fn,
    })
    assert.equal(res.ok, false)
    assert.equal(res.code, a2a.E_A2A_CYCLE)
    assert.equal(rec.calls.length, 0, 'a cycle must be refused BEFORE the target runs')
    assert.equal(res.trace.status, 'cycle')
  })

  await checkAsync('[4b] A→B→A is refused with E_A2A_CYCLE', async () => {
    const rec = recorder()
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-b',
      targetBotId: 'bot-a',
      message: 'reply to A',
      hopChain: ['bot-a'],
      runTargetFn: rec.fn,
    })
    assert.equal(res.ok, false)
    assert.equal(res.code, a2a.E_A2A_CYCLE)
    assert.equal(rec.calls.length, 0)
  })

  await checkAsync('[4c] a nested a2a_send inside the target run inherits the chain', async () => {
    let nested = null
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'ask C for me',
      runTargetFn: async (req) => {
        // Exactly what `a2a_send` does: pass the run's chain on, then try to call
        // the bot that just called us.
        nested = await a2a.invokeA2a({
          dataRoot: root,
          callerBotId: 'bot-b',
          targetBotId: 'bot-a',
          message: 'back to A',
          hopChain: req.hopChain,
          runTargetFn: async () => ({ ok: true, text: 'never' }),
        })
        return { ok: true, text: 'done' }
      },
    })
    assert.equal(res.ok, true)
    assert.ok(nested, 'the nested call must have happened')
    assert.equal(nested.code, a2a.E_A2A_CYCLE, 'A→B→A must be a cycle even from inside a run')
  })

  await checkAsync('[4d] error chains never duplicate the caller bot', async () => {
    assert.equal(
      a2a.formatA2aErrorChain(['bot-a', 'bot-b'], 'bot-b', 'bot-a'),
      'bot-a -> bot-b -> bot-a',
    )
    assert.equal(
      a2a.formatA2aErrorChain(['bot-a'], 'bot-b', 'bot-c'),
      'bot-a -> bot-b -> bot-c',
    )
    const rec = recorder()
    const cycle = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-b',
      targetBotId: 'bot-a',
      message: 'loop',
      hopChain: ['bot-a', 'bot-b'],
      runTargetFn: rec.fn,
    })
    assert.equal(cycle.code, a2a.E_A2A_CYCLE)
    assert.equal(cycle.message, 'A2A cycle refused: bot-a -> bot-b -> bot-a')
    assert.ok(!cycle.message.includes('bot-b -> bot-b'), cycle.message)
    assert.equal(rec.calls.length, 0)

    const tooDeep = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-b',
      targetBotId: 'bot-c',
      message: 'deep',
      hopChain: ['bot-a', 'bot-b'],
      maxHops: 2,
      runTargetFn: rec.fn,
    })
    assert.equal(tooDeep.code, a2a.E_A2A_MAX_HOPS)
    assert.equal(tooDeep.message, 'A2A depth limit reached (2 hops): bot-a -> bot-b -> bot-c')
    assert.ok(!tooDeep.message.includes('bot-b -> bot-b'), tooDeep.message)
    assert.equal(rec.calls.length, 0)
  })

  await checkAsync('[4e] an A -> B -> C relay carries the root chat parentSessionId on every hop', async () => {
    const rootParent = 'chat-relay-root'
    const hopParents = []
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'relay to C',
      parentSessionId: rootParent,
      runTargetFn: async (req) => {
        assert.equal(req.parentSessionId, rootParent)
        // What a2a.send inside B's A2A session resolves: root chat parent, not a2a_bot-b.
        assert.equal(a2a.resolveA2aParentSessionId(req.sessionId), rootParent)
        const nested = await a2a.invokeA2a({
          dataRoot: root,
          callerBotId: 'bot-b',
          targetBotId: 'bot-c',
          message: 'C, please help',
          parentSessionId: a2a.resolveA2aParentSessionId(req.sessionId),
          hopChain: a2a.a2aHopChainForSession(req.sessionId),
          runTargetFn: async (childReq) => {
            hopParents.push(childReq.parentSessionId)
            return { ok: true, text: 'C replied' }
          },
        })
        assert.equal(nested.ok, true, nested.ok ? '' : `${nested.code}: ${nested.message}`)
        assert.equal(nested.trace.hopDepth, 1)
        assert.equal(nested.trace.parentSessionId, rootParent)
        return { ok: true, text: nested.reply }
      },
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.code}: ${res.message}`)
    assert.equal(res.trace.parentSessionId, rootParent)
    assert.equal(res.trace.hopDepth, 0)
    assert.equal(hopParents.length, 1)
    assert.equal(hopParents[0], rootParent)
    const relayed = a2a.readA2aTraces(root, { parentSessionId: rootParent })
    assert.equal(relayed.length, 2, `expected both relay hops, got ${relayed.length}`)
    assert.ok(relayed.every((t) => t.parentSessionId === rootParent))
    assert.deepEqual(
      relayed.map((t) => `${t.callerBotId}->${t.targetBotId}@${t.hopDepth}`).sort(),
      ['bot-a->bot-b@0', 'bot-b->bot-c@1'],
    )
    assert.equal(a2a.resolveA2aParentSessionId('a2a_bot-a'), 'a2a_bot-a')
  })

  // ── 5. Hop budget ─────────────────────────────────────────────────────────
  await checkAsync('[5] A→B→C→D is allowed, the 5th hop is E_A2A_MAX_HOPS', async () => {
    const rec = recorder('ok')
    // Depth = bots that already had a turn, so the 4th delegation (chain 3) runs.
    const ok = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-d',
      targetBotId: 'bot-e',
      message: 'last hop',
      hopChain: ['bot-a', 'bot-b', 'bot-c'],
      runTargetFn: rec.fn,
    })
    assert.equal(ok.ok, true, ok.ok ? '' : `${ok.code}: ${ok.message}`)
    assert.equal(ok.trace.hopDepth, 3)
    assert.equal(rec.calls.length, 1)

    const tooDeep = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-e',
      targetBotId: 'bot-f',
      message: 'one too many',
      hopChain: ['bot-a', 'bot-b', 'bot-c', 'bot-d'],
      runTargetFn: rec.fn,
    })
    assert.equal(tooDeep.ok, false)
    assert.equal(tooDeep.code, a2a.E_A2A_MAX_HOPS, `got ${tooDeep.code}`)
    assert.equal(rec.calls.length, 1, 'the 5th hop must not run')
    assert.equal(tooDeep.trace.status, 'max-hops')
  })

  await checkAsync('[5b] maxHops is configurable but capped', async () => {
    const rec = recorder()
    const two = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-c',
      targetBotId: 'bot-d',
      message: 'x',
      hopChain: ['bot-a', 'bot-b'],
      maxHops: 2,
      runTargetFn: rec.fn,
    })
    assert.equal(two.code, a2a.E_A2A_MAX_HOPS, 'maxHops=2 with a 2-bot chain must refuse')

    // A chain of 8 (the cap) with maxHops=99: only a clamp to 8 can refuse it.
    const chainOfEight = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']
    const overCap = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-e',
      targetBotId: 'bot-f',
      message: 'x',
      hopChain: chainOfEight,
      maxHops: 99,
      runTargetFn: rec.fn,
    })
    assert.equal(overCap.code, a2a.E_A2A_MAX_HOPS, 'a maxHops above the cap is clamped, not honored')
    assert.equal(rec.calls.length, 0)
  })

  // ── 6. Timeout + cancellation ─────────────────────────────────────────────
  await checkAsync('[6] a hung target is cut at timeoutMs with E_A2A_TIMEOUT', async () => {
    let signalled = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'never answers',
      timeoutMs: 1_000,
      runTargetFn: (req) =>
        new Promise((resolve) => {
          req.signal.addEventListener('abort', () => {
            signalled = true
            resolve({ ok: false, message: 'cancelled' })
          })
        }),
    })
    assert.equal(res.ok, false)
    assert.equal(res.code, a2a.E_A2A_TIMEOUT, `got ${res.code}`)
    assert.equal(res.trace.status, 'timeout')
    assert.equal(signalled, true, 'the target run must be told to stop (no leaked runs)')
  })

  await checkAsync('[6b] the caller abort signal becomes E_A2A_CANCELLED', async () => {
    const ac = new AbortController()
    let signalled = false
    const pending = a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-c',
      message: 'long job',
      signal: ac.signal,
      runTargetFn: (req) =>
        new Promise((resolve) => {
          req.signal.addEventListener('abort', () => {
            signalled = true
            resolve({ ok: false, message: 'cancelled' })
          })
        }),
    })
    setTimeout(() => ac.abort(), 30)
    const res = await pending
    assert.equal(res.ok, false)
    assert.equal(res.code, a2a.E_A2A_CANCELLED, `got ${res.code}`)
    assert.equal(res.trace.status, 'cancelled')
    assert.equal(signalled, true)
  })

  await checkAsync('[6c] an already-aborted caller never starts the target', async () => {
    const ac = new AbortController()
    ac.abort()
    let called = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-c',
      message: 'x',
      signal: ac.signal,
      runTargetFn: async () => {
        called = true
        return { ok: true, text: 'should not happen' }
      },
    })
    assert.equal(res.code, a2a.E_A2A_CANCELLED)
    assert.equal(called, false)
  })

  await checkAsync('[6d] a failing target reports E_A2A_TARGET_FAILED, not a false ok', async () => {
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-d',
      message: 'x',
      runTargetFn: async () => ({ ok: false, message: 'model exploded' }),
    })
    assert.equal(res.ok, false)
    assert.equal(res.code, a2a.E_A2A_TARGET_FAILED)
    assert.equal(res.trace.status, 'failed')
    assert.match(res.message, /model exploded/)
  })

  // ── 7. Validation ─────────────────────────────────────────────────────────
  await checkAsync('[7] an unknown target is E_A2A_TARGET_NOT_FOUND and never runs', async () => {
    let called = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'ghost',
      message: 'x',
      runTargetFn: async () => {
        called = true
        return { ok: true, text: '' }
      },
    })
    assert.equal(res.code, a2a.E_A2A_TARGET_NOT_FOUND)
    assert.equal(called, false)
    assert.equal(res.trace.status, 'not-found')
  })

  await checkAsync('[7b] an unsafe id is E_A2A_INVALID (no path can reach the bus)', async () => {
    for (const bad of ['../evil', 'a/b', '', 'a'.repeat(65)]) {
      const res = await a2a.invokeA2a({
        dataRoot: root,
        callerBotId: 'bot-a',
        targetBotId: bad,
        message: 'x',
        runTargetFn: async () => ({ ok: true, text: '' }),
      })
      assert.equal(res.code, a2a.E_A2A_INVALID, `expected invalid for ${JSON.stringify(bad)}`)
    }
  })

  // ── 8. Trace reading (the Activity / chat trace query) ────────────────────
  check('[8] readA2aTraces returns newest-last and filters by bot / parentSessionId', () => {
    const all = a2a.readA2aTraces(root)
    assert.ok(all.length >= 5, `expected the guard traces too, got ${all.length}`)
    const forB = a2a.readA2aTraces(root, { botId: 'bot-b' })
    assert.ok(forB.length > 0)
    assert.ok(forB.every((t) => t.callerBotId === 'bot-b' || t.targetBotId === 'bot-b'))
    const limited = a2a.readA2aTraces(root, { limit: 2 })
    assert.equal(limited.length, 2)
    assert.equal(limited[1].createdAt >= limited[0].createdAt, true)
    const forMain = a2a.readA2aTraces(root, { parentSessionId: 'main' })
    assert.ok(forMain.length > 0)
    assert.ok(forMain.every((t) => t.parentSessionId === 'main'))
    const forRelay = a2a.readA2aTraces(root, { parentSessionId: 'chat-relay-root' })
    assert.equal(forRelay.length, 2)
    assert.ok(forRelay.every((t) => t.parentSessionId === 'chat-relay-root'))
    assert.equal(a2a.readA2aTraces(root, { parentSessionId: 'missing' }).length, 0)
  })

  // ── 9. Tools + the approval gate that must not deny them ─────────────────
  check('[9] both A2A tools are exported under their model-facing names', () => {
    assert.deepEqual(a2a.A2A_TOOL_NAMES.sort(), ['a2a.list_bots', 'a2a.send'])
    const tools = a2a.createA2aTools()
    assert.equal(tools.length, 2)
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string')
      assert.ok(tool.description.length > 20, `${tool.name} needs a real description for the model`)
      assert.ok(tool.schema, `${tool.name} needs a zod schema`)
    }
  })

  check('[9b] the approval allowlist knows both A2A tools (auto mode must not deny them)', () => {
    const rule = allowlist.ROUTINE_ALLOWLIST.find((r) => r.id === 'a2a-host-tool')
    assert.ok(rule, 'ROUTINE_ALLOWLIST must carry the a2a-host-tool rule')
    const req = (toolName) => ({ toolName })
    assert.equal(rule.match(req('a2a.send'), {}), true)
    assert.equal(rule.match(req('a2a_list_bots'), {}), true)
    assert.equal(rule.match(req('a2a.list_bots'), {}), true)
    assert.equal(rule.match(req('bash'), {}), false)
    assert.equal(rule.match(req('a2a_send_evil'), {}), false)
    for (const name of ['a2a.send', 'a2a_list_bots']) {
      assert.ok(allowlist.A2A_TOOL_API_NAMES.has(name), `${name} missing from A2A_TOOL_API_NAMES`)
    }
  })

  check('[10] summarizeSoul collapses whitespace and bounds the card', () => {
    assert.equal(a2a.summarizeSoul('  a\n\n b  '), 'a b')
    assert.equal(a2a.summarizeSoul(undefined), '')
    const long = a2a.summarizeSoul('x'.repeat(1000))
    assert.equal(long.length, a2a.A2A_SOUL_SUMMARY_MAX_CHARS)
    assert.ok(long.endsWith('…'))
  })

  // ── 11. #276 — the group-only half of this module is gone ─────────────────
  // Group chat trained `parseParticipantMentions` on `@user` / `@cli` seats, and
  // the CLI adapters rode `invokeA2a` through `targetKind: "cli"`. #276 removed
  // both; single-chat `@bot` delegation does not depend on either.
  const selfSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'a2a.ts'), 'utf8')

  check('[11] the participant-mention surface is deleted, not merely unused', () => {
    assert.equal(a2a.parseParticipantMentions, undefined, 'parseParticipantMentions must be gone')
    assert.equal(a2a.GROUP_USER_CALLER, undefined, 'GROUP_USER_CALLER only ever named a group turn')
    for (const dead of ['MentionParticipantRef', 'GroupMentionRef']) {
      assert.ok(!new RegExp(`export (interface|type) ${dead}\\b`).test(selfSrc), `${dead} must be gone`)
    }
    // …and the single-chat mention parser is untouched.
    assert.equal(typeof a2a.parseBotMentions, 'function')
  })

  await checkAsync('[11b] invokeA2a has no CLI target kind any more (a colon id is not a target)', async () => {
    let called = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-d',
      targetBotId: 'cli:claude-code:1a2b3c4d',
      message: 'refactor the parser',
      runTargetFn: async () => {
        called = true
        return { ok: true, text: 'should not run' }
      },
    })
    assert.equal(called, false, 'a CLI participant id must never start a run')
    assert.equal(res.code, a2a.E_A2A_INVALID, `a CLI id is refused by the bot-id validator: got ${res.code}`)
    assert.equal(res.trace, undefined, 'an invalid target writes no trace')
    assert.ok(!/targetKind|targetDisplayName/.test(selfSrc), 'the CLI options must stay deleted from the request shape')
  })

  check('[11c] the id validator is still fail-closed on hostile ids', () => {
    for (const bad of ['', '.', '..', 'a/../escape', 'a:b'.padEnd(90, 'x')]) {
      assert.throws(() => a2a.assertSafeA2aId(bad), undefined, `expected a throw for ${JSON.stringify(bad)}`)
    }
    assert.equal(a2a.assertSafeA2aId('bot-a'), 'bot-a')
  })
  // ── 12. #286 — concurrent invokeA2a calls serialize strictly in order ──────
  await checkAsync('[12] three concurrent callers targeting same bot run sequentially without clobbering', async () => {
    const results = []
    const hopChainLog = []
    const lock = { current: '' }
    let callOrder = 0
    let completionOrder = 0
    const runTargetFn = async (req) => {
      const myCall = ++callOrder
      // Record hop chain at entry
      hopChainLog.push([...req.hopChain])
      // Simulate work with random delay
      await new Promise((r) => setTimeout(r, Math.random() * 50 + 10))
      // Verify no other caller is using this hop chain
      assert.equal(lock.current, '', `caller ${myCall} started while another was active`)
      lock.current = String(myCall)
      // Complete and verify order
      completionOrder++
      results.push(String(completionOrder))
      assert.equal(completionOrder, myCall, `completion order ${completionOrder} != call order ${myCall}`)
      lock.current = ''
      return { ok: true, text: `done-${myCall}` }
    }
    // Fire three concurrent calls
    const promises = [
      a2a.invokeA2a({ dataRoot: root, callerBotId: 'bot-a', targetBotId: 'bot-b', message: 'm1', runTargetFn }),
      a2a.invokeA2a({ dataRoot: root, callerBotId: 'bot-a', targetBotId: 'bot-b', message: 'm2', runTargetFn }),
      a2a.invokeA2a({ dataRoot: root, callerBotId: 'bot-a', targetBotId: 'bot-b', message: 'm3', runTargetFn }),
    ]
    await Promise.all(promises)
    // Verify sequential execution
    assert.equal(results.length, 3, 'all three should complete')
    assert.equal(results.join(','), '1,2,3', `results were ${results.join(',')} instead of 1,2,3`)
    // Verify hop chains were not clobbered
    for (let i = 0; i < hopChainLog.length; i++) {
      const expectedChain = ['bot-a']
      assert.deepEqual(hopChainLog[i], expectedChain, `hop chain ${i} was clobbered`)
    }
  })

  // ── 13. A caller that cancels WHILE QUEUED must never start a target run ────
  await checkAsync('[13] a caller aborted behind prevTail never starts the target run', async () => {
    const ac = new AbortController()
    let firstStarted = false
    let releaseFirst
    let secondRan = 0
    const first = a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'holds the queue',
      runTargetFn: async () => {
        firstStarted = true
        await new Promise((resolve) => { releaseFirst = resolve })
        return { ok: true, text: 'first done' }
      },
    })
    for (let i = 0; i < 100 && !firstStarted; i++) await new Promise((r) => setTimeout(r, 2))
    assert.equal(firstStarted, true, 'the first target never started')

    const second = a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-b',
      message: 'cancelled while queued',
      signal: ac.signal,
      runTargetFn: async () => {
        secondRan += 1
        return { ok: true, text: 'must not run' }
      },
    })
    // The second call is now waiting on the first call's tail.
    await new Promise((r) => setTimeout(r, 30))
    ac.abort()
    const secondRes = await second
    releaseFirst()
    const firstRes = await first
    assert.equal(secondRes.code, a2a.E_A2A_CANCELLED, `got ${secondRes.code}`)
    assert.equal(secondRan, 0, 'a cancelled queued caller started a run nobody could observe')
    assert.equal(firstRes.ok, true, 'cancelling the waiter must not disturb the in-flight turn: ' + JSON.stringify(firstRes))
  })

  // ── 13b. An aborted runner is cooperative: the queue slot waits for it ─────
  await checkAsync('[13b] an aborted run holds the target queue until it settles, with no overlap', async () => {
    const ac = new AbortController()
    const events = []
    const pending = a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-c',
      message: 'ignores abort for a while',
      signal: ac.signal,
      runTargetFn: async () => {
        events.push('start')
        await new Promise((r) => setTimeout(r, 120))
        events.push('end')
        return { ok: true, text: 'late reply' }
      },
    })
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    const abortedAt = Date.now()
    const res = await pending
    const elapsed = Date.now() - abortedAt
    assert.equal(res.code, a2a.E_A2A_CANCELLED, `got ${res.code}`)
    assert.deepEqual(events, ['start', 'end'], 'invokeA2a returned before the aborted run settled')
    assert.ok(elapsed >= 60, `settle wait too short (${elapsed}ms); the next caller could overlap`)

    events.length = 0
    const next = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-a',
      targetBotId: 'bot-c',
      message: 'next turn',
      runTargetFn: async () => {
        events.push('start2')
        return { ok: true, text: 'next' }
      },
    })
    assert.equal(next.ok, true)
    assert.deepEqual(events, ['start2'], 'the next turn started before the aborted one released the queue')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
