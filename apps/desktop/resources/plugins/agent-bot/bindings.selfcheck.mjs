// bindings.selfcheck.mjs — v2: one agent → one channel, one bot → one agent.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bind,
  bindingForAgent,
  bindingForBot,
  bindingsForAgent,
  listBindings,
  readBindings,
  unbind,
  unbindAgent,
} from './bindings.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-bindings-'))

check('bind + lookups', () => {
  bind(dir, { agentId: 'a1', channel: 'telegram', botId: 'b1' })
  // wechat is a normal multi-account channel now (bot ids are ordinary records,
  // not the legacy `account` synthetic id).
  bind(dir, { agentId: 'a2', channel: 'wechat', botId: 'w1' })
  assert.equal(bindingForBot(dir, 'telegram', 'b1').agentId, 'a1')
  assert.equal(bindingForAgent(dir, 'a1').channel, 'telegram')
  assert.equal(bindingForAgent(dir, 'a1').botId, 'b1')
  assert.equal(bindingsForAgent(dir, 'a1').length, 1, 'one channel per agent')
  assert.equal(bindingForBot(dir, 'telegram', 'nope'), null)
  assert.equal(bindingForAgent(dir, 'nope'), null)
})

check('binding the same agent again REPLACES its channel (v2 invariant)', () => {
  bind(dir, { agentId: 'a1', channel: 'qq', botId: 'ba1' })
  assert.equal(bindingForAgent(dir, 'a1').channel, 'qq')
  assert.equal(bindingForBot(dir, 'telegram', 'b1'), null, 'the old channel is unbound')
  assert.equal(listBindings(dir).filter((b) => b.agentId === 'a1').length, 1)
  assert.equal(listBindings(dir).length, 2)
})

check('rebinding a bot MOVES it (never two agents for one bot)', () => {
  bind(dir, { agentId: 'a2', channel: 'qq', botId: 'ba1' })
  assert.equal(bindingForBot(dir, 'qq', 'ba1').agentId, 'a2')
  assert.equal(listBindings(dir).filter((b) => b.botId === 'ba1').length, 1)
  // a1 lost its channel to the move: an agent without a channel is unbound
  assert.equal(bindingForAgent(dir, 'a1'), null)
  // and a2's previous channel was replaced, not appended
  assert.equal(listBindings(dir).length, 1)
})

check('unbind removes exactly one pair (and only for the named agent)', () => {
  bind(dir, { agentId: 'a1', channel: 'telegram', botId: 'b1' })
  bind(dir, { agentId: 'a2', channel: 'qq', botId: 'ba1' })
  unbind(dir, { agentId: 'a1', channel: 'qq', botId: 'ba1' })
  assert.equal(bindingForBot(dir, 'qq', 'ba1').agentId, 'a2', 'the agent id in the unbind call must match')
  unbind(dir, { agentId: 'a2', channel: 'qq', botId: 'ba1' })
  assert.equal(bindingForBot(dir, 'qq', 'ba1'), null)
})

check('unbindAgent drops the row of one agent', () => {
  unbindAgent(dir, 'a1')
  assert.equal(bindingForAgent(dir, 'a1'), null)
  assert.equal(bindingForBot(dir, 'telegram', 'b1'), null)
})

check('invalid rows are rejected', () => {
  assert.throws(() => bind(dir, { agentId: 'A1', channel: 'telegram', botId: 'b1' }), /不合法/)
  assert.throws(() => bind(dir, { agentId: 'a1', channel: 'telegram', botId: '' }), /不合法/)
})

check('a corrupt file collapses to the v2 invariant (first row wins twice)', () => {
  const bad = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-badbind-'))
  try {
    writeFileSync(
      join(bad, 'bindings.json'),
      JSON.stringify({
        version: 1,
        bindings: [
          { agentId: 'a1', channel: 'telegram', botId: 'b1' },
          { agentId: 'a1', channel: 'wechat', botId: 'w1' }, // second channel for a1: dropped
          { agentId: 'a2', channel: 'telegram', botId: 'b1' }, // second agent for b1: dropped
          { agentId: 'a2', channel: 'qq', botId: 'bq1' },
          { agentId: 'a3', channel: 'signal', botId: 's1' },
        ],
      }),
    )
    const rows = readBindings(bad)
    assert.equal(rows.length, 3)
    assert.equal(bindingForAgent(bad, 'a1').channel, 'telegram')
    assert.equal(bindingForBot(bad, 'telegram', 'b1').agentId, 'a1')
    // writing back keeps the collapsed shape
    assert.equal(listBindings(bad).filter((b) => b.agentId === 'a1').length, 1)
    assert.equal(listBindings(bad).filter((b) => b.channel === 'qq').length, 1)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

check('a missing / corrupt file reads as empty', () => {
  const bad = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-badbind2-'))
  try {
    writeFileSync(join(bad, 'bindings.json'), '{not json')
    assert.deepEqual(listBindings(bad), [])
    assert.equal(bindingForAgent(bad, 'a1'), null)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

check('multi-account: one channel holds N accounts, one per agent (no channel exclusivity)', () => {
  const ma = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-bindings-ma-'))
  try {
    bind(ma, { agentId: 'a1', channel: 'wechat', botId: 'w1' })
    bind(ma, { agentId: 'a2', channel: 'wechat', botId: 'w2' })
    assert.equal(bindingForBot(ma, 'wechat', 'w1').agentId, 'a1')
    assert.equal(bindingForBot(ma, 'wechat', 'w2').agentId, 'a2')
    assert.equal(listBindings(ma).filter((b) => b.channel === 'wechat').length, 2, 'two accounts on one channel')
    // The legacy account id still binds and routes (D2: existing rooms stay valid).
    bind(ma, { agentId: 'a3', channel: 'wechat', botId: 'account' })
    assert.equal(bindingForBot(ma, 'wechat', 'account').agentId, 'a3')
    // Stale / unknown / wrong-channel ids fail closed.
    assert.equal(bindingForBot(ma, 'wechat', 'w9'), null)
    assert.equal(bindingForBot(ma, 'wechat', ''), null)
    assert.equal(bindingForBot(ma, 'signal', 'w1'), null, 'the channel is part of the key')
    assert.equal(bindingForBot(ma, 'wechat', 'W1'), null, 'ids are case-sensitive')
    // Removing ONE account never touches the others.
    unbind(ma, { agentId: 'a1', channel: 'wechat', botId: 'w1' })
    assert.equal(bindingForBot(ma, 'wechat', 'w1'), null)
    assert.equal(bindingForBot(ma, 'wechat', 'w2').agentId, 'a2', "the other agent's account is untouched")
    assert.equal(bindingForBot(ma, 'wechat', 'account').agentId, 'a3')
    // One bot still belongs to one agent: adopting a bot MOVES it off its owner.
    bind(ma, { agentId: 'a2', channel: 'wechat', botId: 'account' })
    assert.equal(bindingForBot(ma, 'wechat', 'account').agentId, 'a2')
    assert.equal(bindingForBot(ma, 'wechat', 'w2'), null, "the agent's previous account was replaced, not appended")
    assert.equal(bindingForAgent(ma, 'a3'), null, 'the previous owner was unbound, never duplicated')
    assert.equal(listBindings(ma).filter((b) => b.botId === 'account').length, 1)
  } finally {
    rmSync(ma, { recursive: true, force: true })
  }
})

check('transfer: re-pairing an existing account to a new agent leaves exactly one owner', () => {
  const tr = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-bindings-takeover-'))
  try {
    // A paired first; B re-pairs the SAME account (same identity → same botId).
    bind(tr, { agentId: 'a1', channel: 'wechat', botId: 'w1' })
    bind(tr, { agentId: 'a2', channel: 'wechat', botId: 'w1' })
    assert.equal(bindingForBot(tr, 'wechat', 'w1').agentId, 'a2', 'the existing record now belongs to the new agent')
    assert.equal(
      listBindings(tr).filter((b) => b.channel === 'wechat' && b.botId === 'w1').length,
      1,
      'exactly one owner for the account',
    )
    assert.equal(bindingForAgent(tr, 'a1'), null, 'the old agent holds no binding (reads offline)')
    assert.equal(bindingForAgent(tr, 'a2').botId, 'w1', 'the new agent owns the EXISTING id, never a fresh one')
  } finally {
    rmSync(tr, { recursive: true, force: true })
  }
})

rmSync(dir, { recursive: true, force: true })
console.log(`\nbindings.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
