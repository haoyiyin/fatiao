// preset.selfcheck.mjs — plain node, no framework.
// Covers: default preset completeness, normalize (fill missing / dedupe order /
// preserve unknown blocks & fields), blocksInOrder (genType filter + depth order).
import assert from 'node:assert/strict'
import { DEFAULT_BLOCK_ORDER, defaultPreset, normalizePreset, blocksInOrder } from './core/preset.js'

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

check('DEFAULT_BLOCK_ORDER is the frozen 11-id contract', () => {
  assert.deepEqual(DEFAULT_BLOCK_ORDER, [
    'main',
    'worldInfoBefore',
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'enhanceDefinitions',
    'worldInfoAfter',
    'chatExamples',
    'chatHistory',
    'postHistoryInstructions',
  ])
})

check('defaultPreset: every contract block exists with sane shape', () => {
  const p = defaultPreset()
  assert.equal(p.name, 'Default')
  assert.deepEqual(p.order, DEFAULT_BLOCK_ORDER)
  for (const id of DEFAULT_BLOCK_ORDER) {
    const b = p.blocks[id]
    assert.ok(b, `missing block ${id}`)
    assert.equal(b.id, id)
    assert.equal(typeof b.name, 'string')
    assert.equal(typeof b.content, 'string')
    assert.ok(['system', 'user', 'assistant'].includes(b.role))
    assert.ok(b.position === 'relative' || b.position === 'depth')
    assert.equal(typeof b.depth, 'number')
    assert.equal(typeof b.order, 'number')
    assert.ok(Array.isArray(b.triggers))
  }
})

check('defaultPreset: ST-flavoured defaults', () => {
  const p = defaultPreset()
  assert.equal(
    p.blocks.main.content,
    "Write {{char}}'s next reply in a fictional chat between {{char}} and {{user}}.",
  )
  assert.equal(p.blocks.enhanceDefinitions.enabled, false)
  assert.equal(p.blocks.chatExamples.enabled, true)
  assert.equal(p.blocks.chatExamples.content, '')
  assert.equal(p.blocks.chatHistory.enabled, true)
  assert.equal(p.blocks.chatHistory.content, '')
  assert.deepEqual(p.params, {
    temperature: 1,
    maxTokens: 0,
    topP: 1,
    topK: 0,
    minP: 0,
    presencePenalty: 0,
    frequencyPenalty: 0,
    repetitionPenalty: 0,
    stop: [],
  })
  assert.deepEqual(p.additional, [])
})

check('normalizePreset: missing blocks are filled from defaults', () => {
  const p = normalizePreset({ name: 'X', blocks: { main: { content: 'hi' } } })
  assert.equal(p.name, 'X')
  for (const id of DEFAULT_BLOCK_ORDER) assert.ok(p.blocks[id], `missing ${id}`)
  assert.equal(p.blocks.main.content, 'hi')
  assert.equal(p.blocks.charDescription.content, '')
  assert.deepEqual(p.order, DEFAULT_BLOCK_ORDER)
})

check('normalizePreset: order is de-duplicated', () => {
  const p = normalizePreset({ order: ['main', 'main', 'scenario', 'main'] })
  const seen = new Set(p.order)
  assert.equal(seen.size, p.order.length)
  assert.deepEqual(p.order.slice(0, 2), ['main', 'scenario'])
  assert.equal(p.order.length, DEFAULT_BLOCK_ORDER.length)
})

check('normalizePreset: order is completed with missing ids', () => {
  const p = normalizePreset({ order: ['chatHistory', 'main'] })
  assert.deepEqual(p.order.slice(0, 2), ['chatHistory', 'main'])
  for (const id of DEFAULT_BLOCK_ORDER) assert.ok(p.order.includes(id), `order missing ${id}`)
  assert.equal(p.order.length, DEFAULT_BLOCK_ORDER.length)
})

check('normalizePreset: unknown/custom blocks are preserved', () => {
  const p = normalizePreset({
    blocks: { myCustom: { name: 'Custom', content: 'yo', role: 'user' } },
    order: ['main', 'myCustom'],
  })
  assert.ok(p.blocks.myCustom, 'custom block dropped')
  assert.equal(p.blocks.myCustom.name, 'Custom')
  assert.equal(p.blocks.myCustom.content, 'yo')
  assert.equal(p.blocks.myCustom.role, 'user')
  assert.deepEqual(p.order.slice(0, 2), ['main', 'myCustom'])
  assert.equal(p.additional.length, 1)
  assert.equal(p.additional[0].id, 'myCustom')
})

check('normalizePreset: unknown fields on blocks and params survive', () => {
  const p = normalizePreset({
    params: { temperature: 0.7, weirdParam: 42 },
    blocks: { main: { content: 'x', weirdBlockField: { a: 1 } } },
  })
  assert.equal(p.params.temperature, 0.7)
  assert.equal(p.params.weirdParam, 42)
  assert.deepEqual(p.blocks.main.weirdBlockField, { a: 1 })
})

check('normalizePreset: additional blocks are folded into blocks/order', () => {
  const p = normalizePreset({
    additional: [{ id: 'extra', name: 'Extra', content: 'E', role: 'assistant' }],
  })
  assert.ok(p.blocks.extra)
  assert.equal(p.blocks.extra.content, 'E')
  assert.ok(p.order.includes('extra'))
  assert.deepEqual(p.additional.map((b) => b.id), ['extra'])
})

check('normalizePreset: accepts a blocks array input', () => {
  const p = normalizePreset({ blocks: [{ id: 'main', content: 'arr' }] })
  assert.equal(p.blocks.main.content, 'arr')
})

check('normalizePreset: garbage input yields a valid default', () => {
  const p = normalizePreset(null)
  assert.deepEqual(p.order, DEFAULT_BLOCK_ORDER)
  assert.equal(p.blocks.main.content, defaultPreset().blocks.main.content)
})

check('blocksInOrder: drops disabled blocks', () => {
  const p = defaultPreset()
  p.blocks.scenario.enabled = false
  const ids = blocksInOrder(p).map((e) => e.id)
  assert.ok(!ids.includes('scenario'))
  assert.ok(ids.includes('main'))
})

check('blocksInOrder: follows preset.order', () => {
  const p = defaultPreset()
  p.order = ['chatHistory', 'main', 'scenario']
  p.blocks.chatHistory.enabled = true
  p.blocks.main.enabled = true
  p.blocks.scenario.enabled = true
  assert.deepEqual(blocksInOrder(p).map((e) => e.id), ['chatHistory', 'main', 'scenario'])
})

check('blocksInOrder: genType filters trigger-scoped blocks', () => {
  const p = defaultPreset()
  p.blocks.scenario.triggers = ['continue', 'impersonate']
  assert.ok(!blocksInOrder(p, 'normal').map((e) => e.id).includes('scenario'))
  assert.ok(blocksInOrder(p, 'continue').map((e) => e.id).includes('scenario'))
  assert.ok(blocksInOrder(p, 'impersonate').map((e) => e.id).includes('scenario'))
})

check('blocksInOrder: empty triggers = always active, even with no genType', () => {
  const p = defaultPreset()
  const ids = blocksInOrder(p).map((e) => e.id)
  assert.ok(ids.includes('main'))
  assert.ok(ids.includes('chatHistory'))
})

check('blocksInOrder: depth blocks are ordered by numeric `order`', () => {
  const p = defaultPreset()
  p.order = ['main', 'dA', 'dB']
  p.blocks.main = { ...p.blocks.main, enabled: true }
  p.blocks.dA = {
    id: 'dA', name: 'A', enabled: true, role: 'system', content: 'a',
    position: 'depth', depth: 2, order: 20, triggers: [],
  }
  p.blocks.dB = {
    id: 'dB', name: 'B', enabled: true, role: 'system', content: 'b',
    position: 'depth', depth: 1, order: 10, triggers: [],
  }
  const got = blocksInOrder(p)
  assert.deepEqual(got.map((e) => e.id), ['main', 'dB', 'dA'])
  assert.equal(got[1].position, 'depth')
  assert.equal(got[1].depth, 1)
  assert.equal(got[2].depth, 2)
})

check('blocksInOrder: returned entries carry role/position/depth/order/triggers', () => {
  const p = defaultPreset()
  const e = blocksInOrder(p).find((x) => x.id === 'main')
  assert.equal(e.role, 'system')
  assert.equal(e.position, 'relative')
  assert.equal(typeof e.depth, 'number')
  assert.equal(typeof e.order, 'number')
  assert.ok(Array.isArray(e.triggers))
  assert.equal(e.block.id, 'main')
})

if (failures > 0) {
  console.log('FAILED: ' + failures + ' of ' + checks + ' checks')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
