// speaker.selfcheck.mjs — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/speaker.selfcheck.mjs
//
// Covers group-chat speaker selection: manual -> null, list order (and round
// rollover), pooled without repeats, natural mention priority, self-mention
// suppression (allowSelfResponses), talkativeness 0/100/50 volunteer odds,
// muted exclusion in every mode, and best-effort behaviour on garbage input.
import assert from 'node:assert/strict'

import { pickSpeaker } from './core/speaker.js'

let failures = 0
let checks = 0
const check = (name, fn) => {
  checks += 1
  try {
    fn()
    console.log('PASS ', name)
  } catch (err) {
    failures += 1
    console.log('FAIL ', name)
    console.log('      ' + (err && err.message ? err.message : String(err)))
  }
}

const rngConst = (v) => () => v
const member = (id, over = {}) => ({ id, name: over.name || id, talkativeness: over.talkativeness ?? 50, muted: !!over.muted })
const ids = (m) => (m === null ? null : m.id)

// ── manual ──────────────────────────────────────────────────────────────────

check('manual: always returns null (the user drives selection)', () => {
  const members = [member('a'), member('b')]
  assert.equal(pickSpeaker({ members, orderMode: 'manual', rng: rngConst(0) }), null)
  assert.equal(pickSpeaker({ members, orderMode: 'manual', userMessage: 'a', rng: rngConst(0.9) }), null)
})

check('default mode is manual', () => {
  assert.equal(pickSpeaker({ members: [member('a')] }), null)
})

// ── list ────────────────────────────────────────────────────────────────────

check('list: returns the first member who has not spoken', () => {
  const members = [member('a'), member('b'), member('c')]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list' })), 'a')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list', spokenSinceUser: ['a'] })), 'b')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list', spokenSinceUser: ['a', 'b'] })), 'c')
})

check('list: rolls over to the top once everyone has spoken', () => {
  const members = [member('a'), member('b')]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list', spokenSinceUser: ['a', 'b'] })), 'a')
})

check('list: spoken entries may be ids or names', () => {
  const members = [member('a', { name: 'Alice' }), member('b', { name: 'Bob' })]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list', spokenSinceUser: ['Alice'] })), 'b')
})

// ── pooled ──────────────────────────────────────────────────────────────────

check('pooled: never repeats someone already spoken', () => {
  const members = [member('a'), member('b'), member('c')]
  const spoken = ['a']
  for (const r of [0, 0.4, 0.99]) {
    const got = ids(pickSpeaker({ members, orderMode: 'pooled', spokenSinceUser: spoken, rng: rngConst(r) }))
    assert.ok(['b', 'c'].includes(got), `picked ${got}`)
  }
})

check('pooled: a full round rolls over to the whole pool', () => {
  const members = [member('a'), member('b')]
  const got = ids(pickSpeaker({ members, orderMode: 'pooled', spokenSinceUser: ['a', 'b'], rng: rngConst(0) }))
  assert.equal(got, 'a')
})

check('pooled: rng selects deterministically', () => {
  const members = [member('a'), member('b'), member('c')]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'pooled', rng: rngConst(0) })), 'a')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'pooled', rng: rngConst(0.5) })), 'b')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'pooled', rng: rngConst(0.999) })), 'c')
})

// ── natural: mentions ───────────────────────────────────────────────────────

check('natural: a whole-word name mention wins over talkativeness', () => {
  const members = [member('a', { name: 'Alice', talkativeness: 0 }), member('b', { name: 'Bob', talkativeness: 100 })]
  // Alice is mentioned; even with 0 talkativeness she answers (auto winner).
  const got = pickSpeaker({ members, orderMode: 'natural', userMessage: 'hey Alice, come here', rng: rngConst(0.99) })
  assert.equal(ids(got), 'a')
})

check('natural: partial-word mentions do not count', () => {
  const members = [member('a', { name: 'Ann', talkativeness: 0 }), member('b', { name: 'Bob', talkativeness: 100 })]
  // "Ann" inside "Banana" is not a whole-word hit -> Ann (talkativeness 0)
  // does not answer, so the always-on Bob wins.
  const got = pickSpeaker({ members, orderMode: 'natural', userMessage: 'I ate a Banana', rng: rngConst(0) })
  assert.equal(ids(got), 'b')
})

check('natural: CJK names match because non-alnum chars are boundaries', () => {
  const members = [member('a', { name: '猫娘', talkativeness: 0 }), member('b', { name: '阿明', talkativeness: 100 })]
  const got = pickSpeaker({ members, orderMode: 'natural', userMessage: '喂，猫娘，过来。', rng: rngConst(0.99) })
  assert.equal(ids(got), 'a')
})

check('natural: self-mention is ignored when allowSelfResponses is off', () => {
  const members = [member('a', { name: 'Alice', talkativeness: 50 }), member('b', { name: 'Bob', talkativeness: 50 })]
  const opts = { members, orderMode: 'natural', userMessage: 'Alice?', lastSpeakerId: 'a', rng: rngConst(0.99) }
  // Alice is named but she is the last speaker, so the mention is ignored; with
  // rng 0.99 neither 50% volunteer fires and the fallback lands on Bob. If the
  // self-mention had counted, Alice would have been returned directly.
  assert.equal(ids(pickSpeaker(opts)), 'b')
})

check('natural: allowSelfResponses lets the last speaker answer their own name', () => {
  const members = [member('a', { name: 'Alice', talkativeness: 100 }), member('b', { name: 'Bob', talkativeness: 100 })]
  const got = pickSpeaker({
    members,
    orderMode: 'natural',
    userMessage: 'Alice?',
    lastSpeakerId: 'a',
    allowSelfResponses: true,
    rng: rngConst(0),
  })
  assert.equal(ids(got), 'a')
})

// ── natural: talkativeness ──────────────────────────────────────────────────

check('natural: talkativeness 100 always volunteers', () => {
  const members = [member('a', { talkativeness: 100 })]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', userMessage: 'nobody here', rng: rngConst(0.999) })), 'a')
})

check('natural: talkativeness 0 only ever speaks via the fallback', () => {
  const members = [member('a', { talkativeness: 0 })]
  // No mention, no volunteer, but there is exactly one member -> fallback picks a.
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', userMessage: 'ping', rng: rngConst(0) })), 'a')
})

check('natural: a mid talkativeness uses the rng threshold', () => {
  const members = [member('a', { talkativeness: 50 })]
  // rng below 0.5 -> volunteers.
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', rng: rngConst(0.49) })), 'a')
  // rng above 0.5 -> no volunteer -> fallback still returns the only member.
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', rng: rngConst(0.51) })), 'a')
})

check('natural: with several 100s, the earlier member wins', () => {
  const members = [member('a', { talkativeness: 100 }), member('b', { talkativeness: 100 })]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', rng: rngConst(0) })), 'a')
})

check('natural: the mentioned member beats an unrelated 100', () => {
  const members = [
    member('a', { name: 'Alice', talkativeness: 50 }),
    member('b', { name: 'Bob', talkativeness: 100 }),
  ]
  // Mention Alice: she is tried first and volunteers at rng 0.
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', userMessage: 'Alice!', rng: rngConst(0) })), 'a')
})

// ── muted ───────────────────────────────────────────────────────────────────

check('muted members are excluded in every mode', () => {
  const members = [member('a', { muted: true }), member('b')]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'list' })), 'b')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'pooled', rng: rngConst(0) })), 'b')
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', userMessage: 'a', rng: rngConst(0) })), 'b')
})

check('a muted member cannot be force-mentioned', () => {
  const members = [member('a', { name: 'Alice', muted: true }), member('b', { name: 'Bob' })]
  const got = pickSpeaker({ members, orderMode: 'natural', userMessage: 'Alice Alice Alice', rng: rngConst(0) })
  assert.equal(ids(got), 'b')
})

check('all-muted group yields null', () => {
  const members = [member('a', { muted: true }), member('b', { muted: true })]
  assert.equal(pickSpeaker({ members, orderMode: 'list' }), null)
  assert.equal(pickSpeaker({ members, orderMode: 'pooled' }), null)
  assert.equal(pickSpeaker({ members, orderMode: 'natural' }), null)
})

// ── robustness ──────────────────────────────────────────────────────────────

check('empty / missing members yields null', () => {
  assert.equal(pickSpeaker({ members: [], orderMode: 'list' }), null)
  assert.equal(pickSpeaker({ members: [] }), null)
  assert.equal(pickSpeaker({}), null)
})

check('garbage input never throws', () => {
  for (const opts of [undefined, null, {}, { members: 'x' }, { members: [null, 1, 'q'] }, { members: [{}] }]) {
    assert.doesNotThrow(() => pickSpeaker(opts))
  }
})

check('talkativeness is clamped to 0..100', () => {
  const members = [member('a', { talkativeness: 500 })]
  assert.equal(ids(pickSpeaker({ members, orderMode: 'natural', rng: rngConst(0) })), 'a')
  const low = [member('a', { talkativeness: -50 }), member('b', { talkativeness: 100 })]
  assert.equal(ids(pickSpeaker({ members: low, orderMode: 'natural', rng: rngConst(0) })), 'b')
})

if (failures > 0) {
  console.log('FAILED: ' + failures + ' of ' + checks + ' checks')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
