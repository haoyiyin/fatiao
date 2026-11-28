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
import { join } from 'node:path'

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
  check('[8] readA2aTraces returns newest-last and filters by bot', () => {
    const all = a2a.readA2aTraces(root)
    assert.ok(all.length >= 5, `expected the guard traces too, got ${all.length}`)
    const forB = a2a.readA2aTraces(root, { botId: 'bot-b' })
    assert.ok(forB.length > 0)
    assert.ok(forB.every((t) => t.callerBotId === 'bot-b' || t.targetBotId === 'bot-b'))
    const limited = a2a.readA2aTraces(root, { limit: 2 })
    assert.equal(limited.length, 2)
    assert.equal(limited[1].createdAt >= limited[0].createdAt, true)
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

  // ── 11. #256 — participant mentions (`@user` next to `@bot` / `@cli`) ─────
  const participants = [
    { id: 'user:local', kind: 'user', displayName: 'You' },
    { id: 'bot-a', kind: 'bot', displayName: 'Alpha' },
    { id: 'bot-b', kind: 'bot', displayName: 'Alpha Bot' },
    { id: 'cli:claude-code:1a2b3c4d', kind: 'cli', displayName: 'Claude Code' },
  ]

  check('[11] parseParticipantMentions resolves users, bots and CLIs in textual order', () => {
    assert.deepEqual(
      a2a.parseParticipantMentions('@Claude Code, summarise — then @You decide', participants).map((m) => m.id),
      ['cli:claude-code:1a2b3c4d', 'user:local'],
    )
    assert.deepEqual(
      a2a
        .parseParticipantMentions('@You @Alpha @Alpha Bot @Alpha', participants)
        .map((m) => m.id),
      ['user:local', 'bot-a', 'bot-b'],
      'textual order, de-duplicated',
    )
  })

  check('[11b] the LONGEST name wins at a position (Alpha Bot ≠ Alpha + Bot)', () => {
    const hits = a2a.parseParticipantMentions('@Alpha Bot please review', participants)
    assert.deepEqual(
      hits.map((m) => m.id),
      ['bot-b'],
      `@Alpha Bot must resolve to Alpha Bot, got ${JSON.stringify(hits.map((m) => m.id))}`,
    )
    assert.deepEqual(
      a2a.parseParticipantMentions('@Alpha Bot and @Alpha', participants).map((m) => m.id),
      ['bot-b', 'bot-a'],
    )
  })

  check('[11c] participant mentions are case-insensitive, bounded and self-excluded', () => {
    assert.deepEqual(
      a2a.parseParticipantMentions('@you! ping', participants).map((m) => m.id),
      ['user:local'],
    )
    assert.deepEqual(a2a.parseParticipantMentions('@YouX here', participants), [], 'a longer word is not a mention')
    assert.deepEqual(
      a2a.parseParticipantMentions('@You and @Alpha', participants, 'bot-a').map((m) => m.id),
      ['user:local'],
      'a participant never mentions itself',
    )
    assert.deepEqual(
      a2a.parseParticipantMentions('@You, @Alpha and @Alpha Bot', participants, 'bot-b').map((m) => m.id),
      ['user:local', 'bot-a'],
      'excluding one participant keeps every other mention',
    )
    assert.deepEqual(a2a.parseParticipantMentions(undefined, participants), [])
  })

  // ── 12. #256 — external CLI participants ride the SAME bus ────────────────
  const cliId = 'cli:claude-code:1a2b3c4d'
  const GROUP_USER = a2a.GROUP_USER_CALLER

  await checkAsync('[12] a CLI target runs with targetKind="cli" — no bot registry row needed', async () => {
    const seen = []
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-d',
      targetBotId: cliId,
      targetKind: 'cli',
      targetDisplayName: 'Claude Code',
      message: 'refactor the parser',
      runTargetFn: async (req) => {
        seen.push(req)
        return { ok: true, text: 'refactored' }
      },
    })
    assert.equal(res.ok, true, res.ok ? '' : `${res.code}: ${res.message}`)
    assert.equal(res.reply, 'refactored')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].botId, cliId)
    assert.equal(seen[0].callerBotId, 'bot-d')
    assert.equal(res.trace.targetBotId, cliId)
    assert.equal(res.trace.status, 'ok')
    assert.ok(existsSync(a2a.a2aTracesPath(root)), 'a CLI turn must still be traced')
  })

  await checkAsync('[12b] a bot target with no registry row is STILL not-found (the skip is CLI-only)', async () => {
    let called = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: cliId,
      targetBotId: 'ghost-bot',
      targetKind: 'bot',
      message: 'x',
      runTargetFn: async () => {
        called = true
        return { ok: true, text: 'should not run' }
      },
    })
    assert.equal(called, false, 'a bot-kind target must never run without a registry row')
    assert.equal(res.code, a2a.E_A2A_TARGET_NOT_FOUND)
  })

  await checkAsync('[12c] CLI targets keep the cycle guard', async () => {
    let called = false
    const res = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: cliId,
      targetBotId: cliId,
      targetKind: 'cli',
      message: 'talk to yourself',
      runTargetFn: async () => {
        called = true
        return { ok: true, text: 'x' }
      },
    })
    assert.equal(res.code, a2a.E_A2A_CYCLE)
    assert.equal(called, false)
    assert.equal(res.trace.status, 'cycle')
  })

  await checkAsync('[12d] a chain spanning bots and a CLI keeps ONE hop budget and ONE cycle guard', async () => {
    const runs = []
    const refused = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-c',
      targetBotId: cliId,
      targetKind: 'cli',
      hopChain: ['bot-a', 'bot-b', cliId],
      runTargetFn: async (req) => {
        runs.push(req.botId)
        return { ok: true, text: 'should not run' }
      },
    })
    assert.equal(refused.code, a2a.E_A2A_CYCLE, `a CLI already in the chain is a cycle: got ${refused.code}`)
    assert.deepEqual(runs, [])

    const tooDeep = await a2a.invokeA2a({
      dataRoot: root,
      callerBotId: 'bot-d',
      targetBotId: cliId,
      targetKind: 'cli',
      hopChain: ['bot-a', 'bot-b', 'bot-c', 'bot-e'],
      runTargetFn: async (req) => {
        runs.push(req.botId)
        return { ok: true, text: 'should not run' }
      },
    })
    assert.equal(tooDeep.code, a2a.E_A2A_MAX_HOPS, `a chain spanning bots and a CLI must still be bounded: got ${tooDeep.code}`)
    assert.deepEqual(runs, [])
    assert.equal(tooDeep.trace.hopDepth, 4)
  })

  await checkAsync('[12e] an id that is unsafe for a bot is also refused as a CLI id', async () => {
    let called = false
    for (const bad of ['cli:../escape', 'cli:claude code', 'cli:%2e%2e']) {
      const res = await a2a.invokeA2a({
        dataRoot: root,
        callerBotId: GROUP_USER,
        targetBotId: bad,
        targetKind: 'cli',
        message: 'x',
        runTargetFn: async () => {
          called = true
          return { ok: true, text: '' }
        },
      })
      assert.equal(res.code, a2a.E_A2A_INVALID, `expected invalid for ${JSON.stringify(bad)}`)
    }
    assert.equal(called, false)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
