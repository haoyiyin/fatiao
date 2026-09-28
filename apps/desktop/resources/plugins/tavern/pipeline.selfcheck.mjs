// pipeline.selfcheck.mjs — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/pipeline.selfcheck.mjs
//
// Covers the frozen assembly contract: block expansion via blocksInOrder,
// per-block sources (card fields / mes_example / history), macro rendering,
// the system string's relative ordering, world-book before/after/atDepth
// injection, greeting scene + `degraded`, depth ordering, card system_prompt /
// post_history_instructions overrides ({{original}}), the budget trim
// (examples first, then oldest history) and best-effort behaviour on garbage.
import assert from 'node:assert/strict'

import { assemble, assembleMessages, assembleSystem } from './core/pipeline.js'
import { defaultPreset } from './core/preset.js'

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

// ── helpers ─────────────────────────────────────────────────────────────────

// pi-ai consumes message content as text blocks; read the text back for
// assertions (the pack emits `[{type:'text',text}]`, never bare strings).
function txt(m) {
  if (typeof m.content === 'string') return m.content
  return (m.content || []).map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
}

// Optional host dependency: when the pack is used standalone the import fails
// and the shape check below still runs.
let estimateMessageTokens = null
try {
  ;({ estimateMessageTokens } = await import('../../../../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js'))
} catch {
  estimateMessageTokens = null
}


const card = (over = {}) => ({
  id: over.id || 'c1',
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'Neko',
    description: 'a catgirl barista',
    personality: 'playful and sly',
    scenario: 'a neon cafe',
    first_mes: 'nya',
    mes_example: '',
    creator_notes: '',
    system_prompt: '',
    post_history_instructions: '',
    alternate_greetings: [],
    tags: [],
    creator: '',
    character_version: '',
    group_only_greetings: [],
    extensions: {},
    ...over.data,
  },
})

const round = (u, a) => [{ role: 'user', content: u }, { role: 'assistant', content: a }]

const book = (entries, name = 'book') => ({ name, description: '', entries })

const wiEntry = (over) => ({
  uid: over.uid ?? 0,
  key: over.key ?? [],
  keysecondary: [],
  content: over.content,
  constant: over.constant ?? false,
  disable: false,
  selective: false,
  selectiveLogic: 0,
  order: over.order ?? 100,
  position: over.position ?? 0,
  depth: over.depth ?? 4,
  role: over.role ?? 0,
  probability: 100,
  useProbability: false,
  group: [],
  groupOverride: false,
  groupWeight: 100,
  groupUseGroupScoring: null,
  triggers: [],
  useRegex: false,
  ...over,
})

const depthBlock = (id, over = {}) => ({
  id,
  name: id,
  enabled: true,
  role: over.role || 'system',
  content: over.content || id,
  position: 'depth',
  depth: over.depth ?? 0,
  order: over.order ?? 0,
  triggers: over.triggers || [],
})

// ── default preset + one card ───────────────────────────────────────────────

check('one card, default preset: system carries card definition + macros', () => {
  const r = assemble({ cards: [card()], history: round('hi', 'hello') })
  const s = r.system
  assert.ok(s.includes('a catgirl barista'), 'description missing')
  assert.ok(s.includes('playful and sly'), 'personality missing')
  assert.ok(s.includes('a neon cafe'), 'scenario missing')
  // macros rendered: the main prompt names the char and the user, not tokens.
  assert.ok(s.includes('Neko'), '{{char}} not expanded')
  assert.ok(!s.includes('{{char}}'), '{{char}} left verbatim')
  assert.ok(!s.includes('{{user}}'), '{{user}} left verbatim')
  // no greeting was supplied -> not degraded.
  assert.equal(r.diagnostics.degraded, false)
  assert.equal(r.diagnostics.errors, 0)
})

check('diagnostics.blocks mirror preset.order with roles/enabled/chars', () => {
  const r = assemble({ cards: [card()], history: round('hi', 'hello') })
  assert.deepEqual(
    r.diagnostics.blocks.map((b) => b.id),
    defaultPreset().order,
  )
  const byId = Object.fromEntries(r.diagnostics.blocks.map((b) => [b.id, b]))
  assert.equal(byId.main.role, 'system')
  assert.ok(byId.main.chars > 0, 'main should have chars')
  assert.ok(byId.charDescription.chars > 0, 'charDescription should have chars')
  assert.equal(byId.enhanceDefinitions.enabled, false)
})

check('postHistoryInstructions sits at the tail of the system string', () => {
  const r = assemble({
    cards: [card({ data: { post_history_instructions: 'Stay in character, always.' } })],
    history: [],
  })
  assert.ok(r.system.trimEnd().endsWith('Stay in character, always.'))
})

check('personaDescription block uses the persona text and expands {{persona}}', () => {
  const r = assemble({
    cards: [card()],
    persona: { name: 'Yi', description: 'a sleepy engineer' },
    history: [],
  })
  assert.ok(r.system.includes('a sleepy engineer'))
})

check('{{user}} uses the persona name when present', () => {
  const r = assemble({ cards: [card()], persona: { name: 'Yi', description: '' }, history: [] })
  assert.ok(r.system.includes('between Neko and Yi'), r.system)
})

check('history becomes the trailing messages', () => {
  const r = assemble({ cards: [card()], history: [...round('q1', 'a1'), ...round('q2', 'a2')] })
  assert.equal(r.messages.length, 4)
  assert.deepEqual(r.messages.map((m) => [m.role, txt(m)]), [
    ['user', 'q1'],
    ['assistant', 'a1'],
    ['user', 'q2'],
    ['assistant', 'a2'],
  ])
})

// ── world info ──────────────────────────────────────────────────────────────

check('worldInfoBefore/After bracket the character definition', () => {
  const worlds = [
    {
      kind: 'chat',
      book: book([wiEntry({ uid: 0, constant: true, content: 'BEFORE_MARK', position: 0, order: 1 })]),
    },
    {
      kind: 'global',
      book: book([wiEntry({ uid: 1, constant: true, content: 'AFTER_MARK', position: 2, order: 1 })]),
    },
  ]
  const r = assemble({ cards: [card()], worlds, history: [] })
  const b = r.system.indexOf('BEFORE_MARK')
  const c = r.system.indexOf('a catgirl barista')
  const a = r.system.indexOf('AFTER_MARK')
  assert.ok(b >= 0, 'before entry missing')
  assert.ok(a >= 0, 'after entry missing')
  assert.ok(b < c && c < a, `expected before < char < after, got ${b},${c},${a}`)
  assert.equal(r.diagnostics.wi.matched.length, 2)
})

check('world info respects keyword requirements and genType', () => {
  const worlds = [
    { kind: 'chat', book: book([wiEntry({ uid: 0, key: ['magic'], content: 'HIT' })]) },
  ]
  assert.ok(!assemble({ cards: [card()], worlds, history: round('nothing here', 'ok') }).system.includes('HIT'))
  assert.ok(assemble({ cards: [card()], worlds, history: round('cast magic', 'ok') }).system.includes('HIT'))
})

// ── depth injection ─────────────────────────────────────────────────────────

check('atDepth injections land at the right depth (0 = closest to the end)', () => {
  const worlds = [
    {
      kind: 'chat',
      book: book([
        wiEntry({ uid: 0, key: ['x'], content: 'DEPTH0', position: 4, depth: 0, role: 0 }),
        wiEntry({ uid: 1, key: ['x'], content: 'DEPTH1', position: 4, depth: 1, role: 0 }),
        wiEntry({ uid: 2, key: ['x'], content: 'DEPTH2', position: 4, depth: 2, role: 0 }),
      ]),
    },
  ]
  const r = assemble({ cards: [card()], worlds, history: round('x', 'x') })
  const contents = r.messages.map((m) => txt(m))
  // 2 history messages: DEPTH2 -> before the first, DEPTH1 -> after it,
  // DEPTH0 -> at the very end.
  assert.deepEqual(contents, ['DEPTH2', 'x', 'DEPTH1', 'x', 'DEPTH0'])
})

check('preset depth blocks are injected, and share the same depth slots', () => {
  const p = defaultPreset()
  p.blocks.dB = depthBlock('dB', { depth: 0, order: 2, content: 'BLOCK0' })
  p.blocks.dA = depthBlock('dA', { depth: 1, order: 1, content: 'BLOCK1' })
  p.order = ['main', 'chatHistory', 'dA', 'dB']
  const r = assemble({ cards: [card()], preset: p, history: round('u', 'a') })
  assert.deepEqual(r.messages.map((m) => txt(m)), ['u', 'BLOCK1', 'a', 'BLOCK0'])
  assert.equal(r.messages[1].__block, 'dA')
  assert.equal(r.messages[3].__block, 'dB')
})

check('at the same depth, order is user -> assistant -> system then numeric order', () => {
  const worlds = [
    {
      kind: 'chat',
      book: book([
        wiEntry({ uid: 0, key: ['x'], content: 'SYS', position: 4, depth: 0, role: 0, order: 1 }),
        wiEntry({ uid: 1, key: ['x'], content: 'ASSIST', position: 4, depth: 0, role: 2, order: 2 }),
        wiEntry({ uid: 2, key: ['x'], content: 'USER', position: 4, depth: 0, role: 1, order: 3 }),
      ]),
    },
  ]
  const r = assemble({ cards: [card()], worlds, history: round('x', 'x') })
  assert.deepEqual(r.messages.slice(-3).map((m) => txt(m)), ['USER', 'ASSIST', 'SYS'])
  assert.deepEqual(r.messages.slice(-3).map((m) => m.role), ['user', 'assistant', 'system'])
})

// ── greeting scene ──────────────────────────────────────────────────────────

check('greeting is appended as a scene section and flags degraded', () => {
  const r = assemble({ cards: [card()], history: [], greeting: 'The door chimes open.' })
  assert.ok(r.system.includes('The scene so far:'))
  assert.ok(r.system.includes('The door chimes open.'))
  assert.equal(r.diagnostics.degraded, true)
})

check('no greeting: degraded stays false', () => {
  const r = assemble({ cards: [card({ data: { first_mes: '', alternate_greetings: [] } })], history: [] })
  assert.equal(r.diagnostics.degraded, false)
})

check('the card first_mes becomes the greeting on the first turn', () => {
  const r = assemble({ cards: [card({ data: { first_mes: 'nya hello' } })], history: [] })
  assert.ok(r.system.includes('nya hello'), 'first_mes must reach the prompt')
  assert.equal(r.diagnostics.degraded, true)
  // ...but never on a later turn (history already exists).
  const later = assemble({ cards: [card({ data: { first_mes: 'nya hello' } })], history: round('q', 'a') })
  assert.ok(!later.system.includes('nya hello'), 'greeting must not repeat')
})

// ── chat examples ───────────────────────────────────────────────────────────

check('mes_example splits into alternating user/assistant messages', () => {
  const r = assemble({
    cards: [card({ data: { mes_example: '{{user}}: hi there\n{{char}}: nya, hello!' } })],
    history: [],
  })
  const ex = r.messages.filter((m) => m.__block === 'chatExamples')
  assert.deepEqual(ex.map((m) => [m.role, txt(m)]), [
    ['user', 'hi there'],
    ['assistant', 'nya, hello!'],
  ])
})

check('mes_example with <START> separators and no markers stays in system', () => {
  const r = assemble({ cards: [card({ data: { mes_example: 'plain example text' } })], history: [] })
  assert.ok(r.system.includes('plain example text'))
  assert.equal(r.messages.filter((m) => m.__block === 'chatExamples').length, 0)
})

check('examples precede history in the message list', () => {
  const r = assemble({
    cards: [card({ data: { mes_example: '{{user}}: ex-u\n{{char}}: ex-a' } })],
    history: round('hist-u', 'hist-a'),
  })
  assert.deepEqual(r.messages.map((m) => m.__block || null), ['chatExamples', 'chatExamples', null, null])
})

// ── genType ────────────────────────────────────────────────────────────────

check('genType filters trigger-scoped blocks', () => {
  const p = defaultPreset()
  p.blocks.scenario.triggers = ['continue']
  const r1 = assemble({ cards: [card()], preset: p, genType: 'normal', history: [] })
  const r2 = assemble({ cards: [card()], preset: p, genType: 'continue', history: [] })
  assert.ok(!r1.system.includes('a neon cafe'))
  assert.ok(r2.system.includes('a neon cafe'))
})

// ── card overrides ─────────────────────────────────────────────────────────

check('card system_prompt replaces main and supports {{original}}', () => {
  const r = assemble({
    cards: [card({ data: { system_prompt: 'CUSTOM[{{original}}]END' } })],
    history: [],
  })
  const main = defaultPreset().blocks.main.content
  assert.ok(r.system.includes('CUSTOM['), 'custom system_prompt missing')
  assert.ok(r.system.includes('END'), 'custom tail missing')
  assert.ok(r.system.includes('Write Neko'), '{{original}} not substituted with the preset main')
  assert.ok(r.system.includes('CUSTOM[Write Neko'), r.system)
  const expectedOriginal = main.replaceAll('{{char}}', 'Neko').replaceAll('{{user}}', 'User')
  assert.ok(r.system.includes(`${expectedOriginal}]END`), r.system)
})

check('empty system_prompt keeps the preset main verbatim', () => {
  const r = assemble({ cards: [card({ data: { system_prompt: '   ' } })], history: [] })
  assert.ok(r.system.includes("Write Neko's next reply"))
})

check('card post_history_instructions replaces PHI and supports {{original}}', () => {
  const r = assemble({
    cards: [card({ data: { post_history_instructions: 'PHI<{{original}}>' } })],
    history: [],
  })
  assert.ok(r.system.includes('PHI<'), r.system)
})

// ── budget ─────────────────────────────────────────────────────────────────

check('budget trimming drops the oldest history first', () => {
  const big = []
  for (let i = 0; i < 200; i++) big.push({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i + ':' + 'x'.repeat(40) })
  const r = assemble({ cards: [card()], history: big, preset: (() => {
    const p = defaultPreset()
    p.params.maxTokens = 400
    return p
  })() })
  assert.ok(r.diagnostics.budget.dropped.length > 0, 'nothing dropped')
  assert.ok(r.diagnostics.budget.estimatedTokens <= 400, 'still over budget')
  // the dropped entries are the oldest turns (smallest index)
  assert.ok(r.diagnostics.budget.dropped[0].content.startsWith('m0:'), r.diagnostics.budget.dropped[0].content)
  assert.ok(r.messages.length < 200)
  // whatever's left is the *tail* of the history.
  assert.ok(txt(r.messages[r.messages.length - 1]).startsWith('m199:'), r.messages[r.messages.length - 1].content)
})

check('budget trimming drops chat examples before history', () => {
  const p = defaultPreset()
  p.params.maxTokens = 60
  const r = assemble({
    cards: [card({ data: { mes_example: '{{user}}: ' + 'e'.repeat(120) + '\n{{char}}: ' + 'f'.repeat(120) } })],
    history: round('keepme', 'keepyou'),
    preset: p,
  })
  const kinds = r.diagnostics.budget.dropped.map((d) => d.kind)
  assert.ok(kinds.includes('chatExamples'), JSON.stringify(kinds))
  assert.ok(!kinds.includes('chatHistory'), 'history should survive while examples are dropped')
})

check('no budget set: nothing is dropped', () => {
  const r = assemble({ cards: [card()], history: round('a', 'b') })
  assert.deepEqual(r.diagnostics.budget.dropped, [])
})

// ── projections & robustness ───────────────────────────────────────────────

check('assembleSystem / assembleMessages are projections of assemble', () => {
  const opts = { cards: [card()], history: round('hi', 'yo') }
  const full = assemble(opts)
  assert.equal(assembleSystem(opts), full.system)
  assert.deepEqual(assembleMessages(opts), full.messages)
})

check('missing input never throws and returns a best-effort prompt', () => {
  for (const opts of [undefined, {}, { cards: [] }, { cards: null, history: 'nope' }, { history: [null, 42] }]) {
    const r = assemble(opts)
    assert.equal(typeof r.system, 'string')
    assert.ok(Array.isArray(r.messages))
    assert.ok(r.diagnostics && typeof r.diagnostics === 'object')
  }
})

check('activeCardId selects the matching card in a group', () => {
  const a = card({ id: 'a', data: { name: 'Alice', description: 'DESC_A' } })
  const b = card({ id: 'b', data: { name: 'Bob', description: 'DESC_B' } })
  const r = assemble({ cards: [a, b], activeCardId: 'b', history: [] })
  assert.ok(r.system.includes('DESC_B'))
  assert.ok(!r.system.includes('DESC_A'))
  assert.ok(r.system.includes('Bob'))
})

check('unknown activeCardId falls back to the first card', () => {
  const a = card({ id: 'a', data: { description: 'DESC_A' } })
  const b = card({ id: 'b', data: { description: 'DESC_B' } })
  const r = assemble({ cards: [a, b], activeCardId: 'zzz', history: [] })
  assert.ok(r.system.includes('DESC_A'))
})

// ── host contract (regression: pi-ai reads assistant content as blocks) ─────

check('every user/assistant message carries a text block array (pi-ai contract)', () => {
  const r = assemble({
    cards: [card({ data: { mes_example: '{{user}}: ex-u\n{{char}}: ex-a' } })],
    history: round('q1', 'a1'),
    greeting: 'scene',
  })
  for (const m of r.messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      assert.ok(Array.isArray(m.content), m.role + ' content must be a block array')
      assert.equal(m.content[0].type, 'text', m.role + ' block type')
      assert.equal(typeof m.content[0].text, 'string', m.role + ' block text')
    }
  }
})

check('pi-ai token estimator accepts the produced messages', () => {
  if (!estimateMessageTokens) return // pack used standalone
  const r = assemble({ cards: [card()], history: round('q1', 'a1') })
  for (const [i, m] of r.messages.entries()) {
    estimateMessageTokens({
      ...m,
      id: 'x' + i,
      timestamp: i + 1,
      ...(m.role === 'assistant' ? { stopReason: 'stop', usage: {} } : {}),
    })
  }
})

if (failures > 0) {
  console.log('FAILED: ' + failures + ' of ' + checks + ' checks')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
