// worldbook.selfcheck.mjs — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/worldbook.selfcheck.mjs
//
// Covers the frozen World Info contract: normalizeBook (ST uid-object AND
// CCv2/V3 array shapes, unknown-field preservation), bookToStJson round trips,
// and every activation rule of activateWorldInfo: constant/disable, key
// matching (case/whole-word/regex), the four selective logics, probability,
// inclusion groups (weight/override/scoring), recursion (two hops, cap,
// excludeRecursion, preventRecursion, delayUntilRecursion), trigger filtering,
// characterFilter, scanDepth, tokenBudget, and position dispatch
// (before/after/atDepth/outlet + ordering).
import assert from 'node:assert/strict'

import { WI_POSITION, activateWorldInfo, bookToStJson, normalizeBook } from './core/worldbook.js'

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

// Deterministic rng. `activate` defaults to a constant 0 (always "first" pick).
const rngConst = (v) => () => v

// Build a '\\x01Name: line' history the way the pipeline does.
const hist = (lines) => lines.map((line, i) => '\x01U' + i + ': ' + line).join('\n')

// One book, one source. Entries are passed raw so normalization is exercised
// on every call. `over` overrides the other activateWorldInfo options.
const activate = (entries, over = {}) =>
  activateWorldInfo({
    sources: [{ kind: 'chat', book: { name: 'test', entries } }],
    rng: rngConst(0),
    historyText: '',
    cardText: '',
    ...over,
  })

// ── constant / disable ──────────────────────────────────────────────────────

check('WI_POSITION: frozen numeric contract', () => {
  assert.deepEqual(WI_POSITION, {
    BEFORE_CHAR: 0,
    AFTER_CHAR: 1,
    BEFORE_AN: 2,
    AFTER_AN: 3,
    AT_DEPTH: 4,
    BEFORE_EM: 5,
    AFTER_EM: 6,
    OUTLET: 7,
  })
})

check('constant: activates with no keyword and reports the reason', () => {
  const r = activate([{ constant: true, content: 'always here', key: [] }])
  assert.deepEqual(r.before, ['always here'])
  assert.equal(r.matched.length, 1)
  assert.match(r.matched[0].reason, /constant/)
  assert.match(r.matched[0].reason, /position=before_char/)
})

check('disable: never activates, even a constant', () => {
  const r = activate([{ disable: true, constant: true, content: 'off' }, { key: ['hi'], content: 'on' }], {
    historyText: hist(['hi']),
  })
  assert.deepEqual(r.before, ['on'])
  assert.equal(r.matched.length, 1)
  assert.equal(r.matched[0].content, 'on')
})

check('disabled entry reported absent from matched', () => {
  const r = activate([{ disable: true, key: ['hi'], content: 'nope' }], { historyText: hist(['hi']) })
  assert.deepEqual(r.matched, [])
})

// ── key matching ────────────────────────────────────────────────────────────

check('key: case-insensitive by default', () => {
  const r = activate([{ key: ['Aria'], content: 'found' }], { historyText: hist(['the ARIA speaks']) })
  assert.deepEqual(r.before, ['found'])
})

check('key: caseSensitive:true requires exact case', () => {
  const miss = activate([{ key: ['Aria'], caseSensitive: true, content: 'found' }], { historyText: hist(['aria']) })
  assert.deepEqual(miss.before, [])
  const hit = activate([{ key: ['Aria'], caseSensitive: true, content: 'found' }], { historyText: hist(['Aria']) })
  assert.deepEqual(hit.before, ['found'])
})

check('key: matchWholeWords rejects substrings', () => {
  const miss = activate([{ key: ['cat'], matchWholeWords: true, content: 'x' }], { historyText: hist(['concatenate']) })
  assert.deepEqual(miss.before, [])
  const hit = activate([{ key: ['cat'], matchWholeWords: true, content: 'x' }], { historyText: hist(['the cat sat']) })
  assert.deepEqual(hit.before, ['x'])
})

check('key: /pattern/flags shape is a regex even without useRegex', () => {
  const r = activate([{ key: ['/\\d{3,}/'], content: 'num' }], { historyText: hist(['code 1234']) })
  assert.deepEqual(r.before, ['num'])
})

check('key: useRegex treats a bare key as a pattern', () => {
  const r = activate([{ key: ['dr\\w+on'], useRegex: true, content: 'dragon' }], { historyText: hist(['a dragon appeared']) })
  assert.deepEqual(r.before, ['dragon'])
})

check('key: invalid regex never matches and never throws', () => {
  const r = activate([{ key: ['('], useRegex: true, content: 'bad' }], { historyText: hist(['anything']) })
  assert.deepEqual(r.before, [])
})

check('key: any one of several primary keys is enough', () => {
  const r = activate([{ key: ['alpha', 'beta'], content: 'hit' }], { historyText: hist(['beta only']) })
  assert.deepEqual(r.before, ['hit'])
})

// ── selective logic ─────────────────────────────────────────────────────────

const selective = (logic, secondary, text) =>
  activate(
    [{ key: ['p'], keysecondary: secondary, selective: true, selectiveLogic: logic, content: 'sel' }],
    { historyText: hist([text]) },
  ).before

check('selective 0 AND ANY: needs at least one secondary', () => {
  assert.deepEqual(selective(0, ['s1', 's2'], 'p s1'), ['sel'])
  assert.deepEqual(selective(0, ['s1', 's2'], 'p s2'), ['sel'])
  assert.deepEqual(selective(0, ['s1', 's2'], 'p neither'), [])
})

check('selective 1 NOT ALL: true unless every secondary hits', () => {
  assert.deepEqual(selective(1, ['s1', 's2'], 'p s1 s2'), [])
  assert.deepEqual(selective(1, ['s1', 's2'], 'p s1'), ['sel'])
  assert.deepEqual(selective(1, ['s1', 's2'], 'p none'), ['sel'])
})

check('selective 2 NOT ANY: false if any secondary hits', () => {
  assert.deepEqual(selective(2, ['s1', 's2'], 'p s1'), [])
  assert.deepEqual(selective(2, ['s1', 's2'], 'p s1 s2'), [])
  assert.deepEqual(selective(2, ['s1', 's2'], 'p none'), ['sel'])
})

check('selective 3 AND ALL: needs every secondary', () => {
  assert.deepEqual(selective(3, ['s1', 's2'], 'p s1 s2'), ['sel'])
  assert.deepEqual(selective(3, ['s1', 's2'], 'p s1'), [])
})

check('selective: ignored when there are no keysecondary', () => {
  const r = activate([{ key: ['p'], selective: true, selectiveLogic: 3, content: 'sel' }], {
    historyText: hist(['p']),
  })
  assert.deepEqual(r.before, ['sel'])
})

check('selective: logic accepts a string name (NOT_ANY)', () => {
  const r = activate([{ key: ['p'], keysecondary: ['s'], selective: true, selectiveLogic: 'NOT_ANY', content: 'sel' }], {
    historyText: hist(['p s']),
  })
  assert.deepEqual(r.before, [])
})

// ── probability ─────────────────────────────────────────────────────────────

check('probability: 100 always activates even with rng at 0.999', () => {
  const r = activate([{ key: ['p'], useProbability: true, probability: 100, content: 'always' }], {
    historyText: hist(['p']),
    rng: rngConst(0.999),
  })
  assert.deepEqual(r.before, ['always'])
})

check('probability: 0 never activates even with rng at 0', () => {
  const r = activate([{ key: ['p'], useProbability: true, probability: 0, content: 'never' }], {
    historyText: hist(['p']),
    rng: rngConst(0),
  })
  assert.deepEqual(r.before, [])
})

check('probability: 50 splits on rng value', () => {
  const hit = activate([{ key: ['p'], useProbability: true, probability: 50, content: 'x' }], {
    historyText: hist(['p']),
    rng: rngConst(0.49),
  })
  const miss = activate([{ key: ['p'], useProbability: true, probability: 50, content: 'x' }], {
    historyText: hist(['p']),
    rng: rngConst(0.51),
  })
  assert.deepEqual(hit.before, ['x'])
  assert.deepEqual(miss.before, [])
})

check('probability: ignored unless useProbability is set', () => {
  const r = activate([{ key: ['p'], probability: 0, content: 'x' }], { historyText: hist(['p']), rng: rngConst(0.9) })
  assert.deepEqual(r.before, ['x'])
})

// ── inclusion groups ────────────────────────────────────────────────────────

check('group: only one entry of a group survives', () => {
  const r = activate([
    { key: ['p'], group: ['g'], content: 'a' },
    { key: ['p'], group: ['g'], content: 'b' },
  ], { historyText: hist(['p']), rng: rngConst(0.5) })
  assert.equal(r.before.length, 1)
  assert.ok(['a', 'b'].includes(r.before[0]))
})

check('group: groupOverride keeps the highest order', () => {
  const r = activate([
    { key: ['p'], group: ['g'], groupOverride: true, order: 10, content: 'low' },
    { key: ['p'], group: ['g'], groupOverride: true, order: 30, content: 'high' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.before, ['high'])
})

check('group: groupPrioritize alias behaves like groupOverride', () => {
  const r = activate([
    { key: ['p'], group: ['g'], groupPrioritize: true, order: 10, content: 'low' },
    { key: ['p'], group: ['g'], groupPrioritize: true, order: 30, content: 'high' },
  ], { historyText: hist(['p']), rng: rngConst(0.99) })
  assert.deepEqual(r.before, ['high'])
})

check('group: weighted pick follows groupWeight', () => {
  // weights 100 vs 0 -> the positive-weight entry always wins, whatever rng.
  const r = activate([
    { key: ['p'], group: ['g'], groupWeight: 100, content: 'weighted' },
    { key: ['p'], group: ['g'], groupWeight: 0, content: 'zero' },
  ], { historyText: hist(['p']), rng: rngConst(0.99) })
  assert.deepEqual(r.before, ['weighted'])
})

check('group: rng low picks the first weighted entry', () => {
  const r = activate([
    { key: ['p'], group: ['g'], groupWeight: 100, content: 'first' },
    { key: ['p'], group: ['g'], groupWeight: 100, content: 'second' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.before, ['first'])
})

check('group: useGroupScoring keeps the higher matched-key count', () => {
  const r = activate([
    { key: ['p'], group: ['g'], useGroupScoring: true, content: 'one' },
    { key: ['p', 'q'], group: ['g'], useGroupScoring: true, content: 'two' },
  ], { historyText: hist(['p q']), rng: rngConst(0) })
  assert.deepEqual(r.before, ['two'])
})

check('group: an ungrouped entry is unaffected', () => {
  const r = activate([
    { key: ['p'], group: ['g'], content: 'a' },
    { key: ['p'], content: 'solo' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.equal(r.before.length, 2)
  assert.ok(r.before.includes('solo'))
})

// ── recursion ───────────────────────────────────────────────────────────────

check('recursion: off by default (content does not trigger others)', () => {
  const r = activate([
    { key: ['seed'], content: 'the word KEYWORD appears' },
    { key: ['KEYWORD'], content: 'second' },
  ], { historyText: hist(['seed']) })
  assert.deepEqual(r.before, ['the word KEYWORD appears'])
})

check('recursion: two hops with an explicit cap', () => {
  const r = activate([
    { key: ['seed'], content: 'alpha' },
    { key: ['alpha'], content: 'beta' },
    { key: ['beta'], content: 'gamma' },
  ], { historyText: hist(['seed']), maxRecursionSteps: 5, rng: rngConst(0) })
  assert.deepEqual(r.before.sort(), ['alpha', 'beta', 'gamma'].sort())
})

check('recursion: maxRecursionSteps truncates the chain', () => {
  const r = activate([
    { key: ['seed'], content: 'alpha' },
    { key: ['alpha'], content: 'beta' },
    { key: ['beta'], content: 'gamma' },
  ], { historyText: hist(['seed']), maxRecursionSteps: 1, rng: rngConst(0) })
  assert.deepEqual(r.before.sort(), ['alpha', 'beta'].sort())
  assert.equal(r.matched.some((m) => m.content === 'gamma'), false)
})

check('recursion: excludeRecursion entry is only evaluated in pass 0', () => {
  // 'alpha' is produced by recursion only, so the excluding entry cannot fire.
  const r = activate([
    { key: ['seed'], content: 'alpha' },
    { key: ['alpha'], excludeRecursion: true, content: 'blocked' },
  ], { historyText: hist(['seed']), maxRecursionSteps: 5, rng: rngConst(0) })
  assert.deepEqual(r.before, ['alpha'])
})

check('recursion: preventRecursion content does not trigger others', () => {
  const r = activate([
    { key: ['seed'], content: 'alpha', preventRecursion: true },
    { key: ['alpha'], content: 'beta' },
  ], { historyText: hist(['seed']), maxRecursionSteps: 5, rng: rngConst(0) })
  assert.deepEqual(r.before, ['alpha'])
})

check('recursion: delayUntilRecursion postpones an entry to round N', () => {
  const r = activate([
    { key: ['seed'], content: 'alpha' },
    { key: ['alpha'], delayUntilRecursion: 2, content: 'delayed' },
  ], { historyText: hist(['seed']), maxRecursionSteps: 5, rng: rngConst(0) })
  assert.ok(r.before.includes('delayed'), JSON.stringify(r.before))
  const reason = r.matched.find((m) => m.content === 'delayed').reason
  assert.match(reason, /recursion=2/)
})

check('recursion: delayUntilRecursion:1 does not fire when recursion is off', () => {
  const r = activate([
    { key: ['seed'], content: 'alpha' },
    { key: ['alpha'], delayUntilRecursion: 1, content: 'delayed' },
  ], { historyText: hist(['seed']) })
  assert.deepEqual(r.before, ['alpha'])
})

// ── triggers / genType ──────────────────────────────────────────────────────

check('triggers: non-empty list restricts the entry to that genType', () => {
  const entry = { key: ['p'], triggers: ['continue'], content: 'cont' }
  const off = activate([entry], { historyText: hist(['p']), genType: 'normal' })
  assert.deepEqual(off.before, [])
  const on = activate([entry], { historyText: hist(['p']), genType: 'continue' })
  assert.deepEqual(on.before, ['cont'])
})

check('triggers: empty list means always active', () => {
  const r = activate([{ key: ['p'], triggers: [], content: 'x' }], { historyText: hist(['p']), genType: 'quiet' })
  assert.deepEqual(r.before, ['x'])
})

// ── characterFilter ─────────────────────────────────────────────────────────

check('characterFilter: names match activates (include mode)', () => {
  const entry = { key: ['p'], characterFilter: { names: ['Aria'], isExclude: false }, content: 'x' }
  const hit = activate([entry], { historyText: hist(['p']), characterName: 'Aria' })
  assert.deepEqual(hit.before, ['x'])
  const miss = activate([entry], { historyText: hist(['p']), characterName: 'Bo' })
  assert.deepEqual(miss.before, [])
})

check('characterFilter: exclude mode inverts the match', () => {
  const entry = { key: ['p'], characterFilter: { names: ['Aria'], isExclude: true }, content: 'x' }
  const hit = activate([entry], { historyText: hist(['p']), characterName: 'Bo' })
  assert.deepEqual(hit.before, ['x'])
  const miss = activate([entry], { historyText: hist(['p']), characterName: 'Aria' })
  assert.deepEqual(miss.before, [])
})

check('characterFilter: tag match activates', () => {
  const entry = { key: ['p'], characterFilter: { names: [], tags: ['mage'], isExclude: false }, content: 'x' }
  const hit = activate([entry], { historyText: hist(['p']), characterName: 'Aria', characterTags: ['mage', 'elf'] })
  assert.deepEqual(hit.before, ['x'])
})

check('characterFilter: filtered entry stays off when no character context exists', () => {
  const entry = { key: ['p'], characterFilter: { names: ['Aria'], isExclude: false }, content: 'x' }
  const r = activate([entry], { historyText: hist(['p']) })
  assert.deepEqual(r.before, [])
})

check('characterFilter: no filter at all is always allowed', () => {
  const r = activate([{ key: ['p'], content: 'x' }], { historyText: hist(['p']) })
  assert.deepEqual(r.before, ['x'])
})

// ── scanDepth ───────────────────────────────────────────────────────────────

check('scanDepth: only the N most recent messages are scanned', () => {
  const entry = { key: ['needle'], content: 'found' }
  const history = hist(['needle', 'a', 'b', 'c', 'd'])
  assert.deepEqual(activate([entry], { historyText: history, scanDepth: 2 }).before, [])
  assert.deepEqual(activate([entry], { historyText: history, scanDepth: 5 }).before, ['found'])
})

check('scanDepth: per-entry value overrides the global default', () => {
  const entry = { key: ['needle'], scanDepth: 5, content: 'found' }
  const history = hist(['needle', 'a', 'b', 'c', 'd'])
  assert.deepEqual(activate([entry], { historyText: history, scanDepth: 1 }).before, ['found'])
})

check('scanDepth: default is 4 recent messages', () => {
  const entry = { key: ['needle'], content: 'found' }
  const history = hist(['needle', 'a', 'b', 'c']) // needle is 4 back -> in range
  assert.deepEqual(activate([entry], { historyText: history }).before, ['found'])
  const history2 = hist(['needle', 'a', 'b', 'c', 'd']) // now 5 back -> out
  assert.deepEqual(activate([entry], { historyText: history2 }).before, [])
})

check('scanDepth: card text is always scanned', () => {
  const r = activate([{ key: ['Aria'], content: 'found' }], { cardText: 'Aria is an archivist.' })
  assert.deepEqual(r.before, ['found'])
})

// ── tokenBudget ─────────────────────────────────────────────────────────────

check('tokenBudget: keeps low order, drops high order on overflow', () => {
  // Each content is 40 chars -> 10 estimated tokens. Budget 25 keeps two.
  const big = (n) => n.repeat(40)
  const r = activate([
    { key: ['p'], order: 10, content: big('a') },
    { key: ['p'], order: 20, content: big('b') },
    { key: ['p'], order: 30, content: big('c') },
  ], { historyText: hist(['p']), tokenBudget: 25, rng: rngConst(0) })
  assert.equal(r.before.length, 2)
  assert.ok(r.before.includes(big('a')))
  assert.ok(r.before.includes(big('b')))
  assert.equal(r.before.includes(big('c')), false)
})

check('tokenBudget: 0 or unset means unlimited', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({ key: ['p'], order: i, content: 'x'.repeat(100), uid: i }))
  assert.equal(activate(entries, { historyText: hist(['p']) }).before.length, 5)
  assert.equal(activate(entries, { historyText: hist(['p']), tokenBudget: 0 }).before.length, 5)
})

check('tokenBudget: matched[] mirrors the surviving entries', () => {
  const big = (n) => n.repeat(40)
  const r = activate([
    { key: ['p'], order: 5, uid: 'low', content: big('a') },
    { key: ['p'], order: 90, uid: 'high', content: big('b') },
  ], { historyText: hist(['p']), tokenBudget: 12, rng: rngConst(0) })
  assert.deepEqual(r.matched.map((m) => m.uid), ['low'])
})

// ── positions & dispatch ────────────────────────────────────────────────────

check('position: BEFORE_CHAR / AFTER_CHAR / BEFORE_EM / AFTER_EM -> before', () => {
  const r = activate([
    { key: ['p'], position: 'before_char', content: 'bc' },
    { key: ['p'], position: 'after_char', content: 'ac' },
    { key: ['p'], position: 'before_em', content: 'be' },
    { key: ['p'], position: 'after_em', content: 'ae' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.before.sort(), ['ac', 'ae', 'bc', 'be'].sort())
  assert.deepEqual(r.after, [])
})

check('position: BEFORE_AN / AFTER_AN -> after', () => {
  const r = activate([
    { key: ['p'], position: 'before_an', content: 'ba' },
    { key: ['p'], position: 'after_an', content: 'aa' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.before, [])
  assert.deepEqual(r.after.sort(), ['aa', 'ba'].sort())
})

check('position: each hit reports its own position in reason', () => {
  const r = activate([{ key: ['p'], position: 'after_an', content: 'x' }], { historyText: hist(['p']) })
  assert.match(r.matched[0].reason, /position=after_an/)
})

check('position AT_DEPTH: emits depth/role/content/order', () => {
  const r = activate([
    { key: ['p'], position: 'at_depth', depth: 1, role: 'user', order: 7, content: 'deep' },
  ], { historyText: hist(['p']) })
  assert.deepEqual(r.before, [])
  assert.equal(r.atDepth.length, 1)
  assert.deepEqual(r.atDepth[0], { depth: 1, role: 'user', content: 'deep', order: 7 })
})

check('position AT_DEPTH: role is a name string (default system)', () => {
  const r = activate([{ key: ['p'], position: 'at_depth', depth: 0, content: 'x' }], { historyText: hist(['p']) })
  assert.equal(r.atDepth[0].role, 'system')
  assert.equal(r.atDepth[0].depth, 0)
})

check('position AT_DEPTH: sorted by numeric order ascending', () => {
  const r = activate([
    { key: ['p'], position: 'at_depth', depth: 2, order: 30, content: 'c' },
    { key: ['p'], position: 'at_depth', depth: 2, order: 10, content: 'a' },
    { key: ['p'], position: 'at_depth', depth: 2, order: 20, content: 'b' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.atDepth.map((d) => d.content), ['a', 'b', 'c'])
})

check('position OUTLET: accumulates by outletName, order ascending, joined by newline', () => {
  const r = activate([
    { key: ['p'], position: 'outlet', outletName: 'lore', order: 20, content: 'second' },
    { key: ['p'], position: 'outlet', outletName: 'lore', order: 10, content: 'first' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.outlets, { lore: 'first\nsecond' })
  assert.deepEqual(r.before, [])
})

check('position OUTLET: separate outlets stay separate', () => {
  const r = activate([
    { key: ['p'], position: 'outlet', outletName: 'a', content: 'A' },
    { key: ['p'], position: 'outlet', outletName: 'b', content: 'B' },
  ], { historyText: hist(['p']) })
  assert.deepEqual(r.outlets, { a: 'A', b: 'B' })
})

// ── ordering / strategy ─────────────────────────────────────────────────────

check('order: before[] follows order ascending within one source', () => {
  const r = activate([
    { key: ['p'], order: 30, content: 'c' },
    { key: ['p'], order: 10, content: 'a' },
    { key: ['p'], order: 20, content: 'b' },
  ], { historyText: hist(['p']), rng: rngConst(0) })
  assert.deepEqual(r.before, ['a', 'b', 'c'])
})

check('strategy character-first: character book precedes global on ties', () => {
  const r = activateWorldInfo({
    sources: [
      { kind: 'global', book: { entries: [{ key: ['p'], order: 10, content: 'g' }] } },
      { kind: 'character', book: { entries: [{ key: ['p'], order: 10, content: 'c' }] } },
    ],
    historyText: hist(['p']),
    strategy: 'character-first',
    rng: rngConst(0),
  })
  assert.deepEqual(r.before, ['c', 'g'])
})

check('strategy global-first: global book precedes character on ties', () => {
  const r = activateWorldInfo({
    sources: [
      { kind: 'character', book: { entries: [{ key: ['p'], order: 10, content: 'c' }] } },
      { kind: 'global', book: { entries: [{ key: ['p'], order: 10, content: 'g' }] } },
    ],
    historyText: hist(['p']),
    strategy: 'global-first',
    rng: rngConst(0),
  })
  assert.deepEqual(r.before, ['g', 'c'])
})

check('matched: source kind is reported per hit', () => {
  const r = activateWorldInfo({
    sources: [
      { kind: 'persona', book: { entries: [{ key: ['p'], content: 'per' }] } },
      { kind: 'chat', book: { entries: [{ key: ['p'], content: 'chat' }] } },
    ],
    historyText: hist(['p']),
    rng: rngConst(0),
  })
  const byContent = Object.fromEntries(r.matched.map((m) => [m.content, m.source]))
  assert.deepEqual(byContent, { per: 'persona', chat: 'chat' })
})

// ── normalizeBook / bookToStJson round trips ────────────────────────────────

check('normalizeBook: ST uid-object entries become a normalized array', () => {
  const book = normalizeBook({
    name: 'Lore',
    entries: {
      '7': { uid: 7, keys: ['aria'], content: 'An archivist.', enabled: true, insertion_order: 50, position: 'before_char' },
    },
  })
  assert.equal(book.name, 'Lore')
  assert.ok(Array.isArray(book.entries))
  assert.equal(book.entries.length, 1)
  assert.equal(book.entries[0].uid, 7)
  assert.deepEqual(book.entries[0].key, ['aria'])
  assert.equal(book.entries[0].order, 50)
  assert.equal(book.entries[0].position, WI_POSITION.BEFORE_CHAR)
  assert.equal(book.entries[0].disable, false)
})

check('normalizeBook: CCv2 array entries (keys/secondary_keys/enabled/name)', () => {
  const book = normalizeBook({
    name: 'Lore',
    entries: [{ keys: ['aria'], secondary_keys: ['archivist'], name: 'Aria', enabled: false, content: 'x' }],
  })
  const e = book.entries[0]
  assert.deepEqual(e.key, ['aria'])
  assert.deepEqual(e.keysecondary, ['archivist'])
  assert.equal(e.comment, 'Aria')
  assert.equal(e.disable, true) // enabled:false -> disable:true
})

check('normalizeBook: enabled:true -> disable:false, enabled absent -> false', () => {
  const a = normalizeBook({ entries: [{ keys: ['x'], enabled: true }] }).entries[0]
  assert.equal(a.disable, false)
  const b = normalizeBook({ entries: [{ keys: ['x'] }] }).entries[0]
  assert.equal(b.disable, false)
})

check('normalizeBook: group string -> string[], deduped', () => {
  const e = normalizeBook({ entries: [{ keys: ['x'], group: 'a, b, a' }] }).entries[0]
  assert.deepEqual(e.group, ['a', 'b'])
})

check('normalizeBook: position accepts a name, a number and a CamelCase name', () => {
  assert.equal(normalizeBook({ entries: [{ position: 'at_depth' }] }).entries[0].position, WI_POSITION.AT_DEPTH)
  assert.equal(normalizeBook({ entries: [{ position: 4 }] }).entries[0].position, WI_POSITION.AT_DEPTH)
  assert.equal(normalizeBook({ entries: [{ position: 'beforeAN' }] }).entries[0].position, WI_POSITION.BEFORE_AN)
})

check('normalizeBook: unknown top-level and per-entry fields are preserved', () => {
  const book = normalizeBook({
    name: 'Lore',
    customTop: { keep: [1, 2, 3] },
    extensions: { position: 0 },
    entries: [{ keys: ['x'], content: 'y', myExtra: { deep: true }, name: 'Aria' }],
  })
  assert.deepEqual(book.customTop, { keep: [1, 2, 3] })
  assert.deepEqual(book.extensions, { position: 0 })
  assert.deepEqual(book.entries[0].myExtra, { deep: true })
  assert.equal(book.entries[0].name, 'Aria') // CCv2 `name` survives as an unknown field
})

check('normalizeBook: does not alias the input', () => {
  const src = { name: 'Lore', entries: [{ keys: ['x'], content: 'y' }] }
  const book = normalizeBook(src)
  book.entries[0].key.push('mutated')
  assert.deepEqual(src.entries[0].keys, ['x'])
})

check('normalizeBook: empty / malformed input is tolerated', () => {
  assert.deepEqual(normalizeBook(null).entries, [])
  assert.deepEqual(normalizeBook(undefined).entries, [])
  assert.deepEqual(normalizeBook({}).entries, [])
})

check('bookToStJson: entries serialized back to a uid-keyed object', () => {
  const book = normalizeBook({ name: 'Lore', entries: [{ uid: 3, keys: ['a'], content: 'x' }] })
  const json = JSON.parse(bookToStJson(book))
  assert.equal(typeof json.entries, 'object')
  assert.ok(!Array.isArray(json.entries))
  assert.ok(json.entries['3'], 'uid key present')
  assert.equal(json.entries['3'].uid, 3)
})

check('bookToStJson: group array rejoined to the ST comma string', () => {
  const book = normalizeBook({ entries: [{ keys: ['x'], group: ['a', 'b'] }] })
  const json = JSON.parse(bookToStJson(book))
  assert.equal(json.entries['0'].group, 'a, b')
})

check('bookToStJson: 2-space indented text, no BOM, valid JSON', () => {
  const json = bookToStJson(normalizeBook({ name: 'Lore', entries: [] }))
  assert.equal(json.charAt(0), '{')
  assert.ok(json.includes('\n  "name"'))
  assert.equal(json.charCodeAt(0), 0x7b)
})

check('roundtrip: normalize -> ST json -> normalize preserves unknowns', () => {
  const original = {
    name: 'Lore',
    customTop: 'kept',
    entries: {
      '1': { uid: 1, keys: ['aria'], secondary_keys: ['x'], name: 'Aria', content: 'An archivist.', group: 'g', extraKey: 42 },
    },
  }
  const once = normalizeBook(original)
  const twice = normalizeBook(JSON.parse(bookToStJson(once)))
  assert.equal(twice.name, 'Lore')
  assert.equal(twice.customTop, 'kept')
  const e = twice.entries[0]
  assert.equal(e.uid, 1)
  assert.deepEqual(e.key, ['aria'])
  assert.deepEqual(e.keysecondary, ['x'])
  assert.equal(e.comment, 'Aria')
  assert.equal(e.content, 'An archivist.')
  assert.deepEqual(e.group, ['g'])
  assert.equal(e.extraKey, 42)
  assert.equal(e.name, 'Aria')
})

check('roundtrip: CCv2 array input once -> ST object -> normalized again', () => {
  const once = normalizeBook({ entries: [{ keys: ['a', 'b'], content: 'x', position: 'at_depth', depth: 2, role: 'user' }] })
  const json = JSON.parse(bookToStJson(once))
  assert.ok(!Array.isArray(json.entries))
  const twice = normalizeBook(json)
  assert.deepEqual(twice.entries[0].key, ['a', 'b'])
  assert.equal(twice.entries[0].position, WI_POSITION.AT_DEPTH)
  assert.equal(twice.entries[0].depth, 2)
  assert.equal(twice.entries[0].role, 1)
})

check('roundtrip: disabled flag survives export (disable stays true)', () => {
  const once = normalizeBook({ entries: [{ keys: ['a'], enabled: false }] })
  const twice = normalizeBook(JSON.parse(bookToStJson(once)))
  assert.equal(twice.entries[0].disable, true)
})

// ── ReDoS guard: quantified overlapping alternations (user-simulation H-REDOS)
// The old guard only rejected nested quantifiers, so `/(a|aa)+$/` ran on the
// request thread (3.4 s at 33 chars, >10 s at 35). These must stay fast and
// simply not match.

check('regex guard: quantified overlapping alternation is refused', () => {
  const started = Date.now()
  const r = activate([{ key: ['/(a|aa)+$/'], content: 'X' }], { historyText: hist(['a'.repeat(40)]) })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 500, `guard let the pattern run (${elapsed}ms)`)
  assert.equal(r.matched.length, 0)
})

check('regex guard: safe alternation still matches', () => {
  const r = activate([{ key: ['/(foo|bar)+b/'], content: 'X' }], { historyText: hist(['foobarb']) })
  assert.equal(r.matched.length, 1)
})

check('regex guard: nested quantifier still refused', () => {
  const r = activate([{ key: ['/(a+)+b/'], content: 'X' }], { historyText: hist(['aaab']) })
  assert.equal(r.matched.length, 0)
})

// ── export must not drop entries whose uid collides (H-UID-EXPORT) ──────────

check('bookToStJson: duplicate uids are renumbered, not overwritten', () => {
  const book = normalizeBook({ entries: [
    { uid: 2, key: ['a'], content: 'one' },
    { uid: 2, key: ['b'], content: 'two' },
  ] })
  const json = JSON.parse(bookToStJson(book))
  const keys = Object.keys(json.entries)
  assert.equal(keys.length, 2, 'one entry was silently dropped')
  assert.equal(new Set(keys).size, 2)
  assert.deepEqual(Object.values(json.entries).map((e) => e.content).sort(), ['one', 'two'])
})

// ── footer ──────────────────────────────────────────────────────────────────

if (failures > 0) {
  console.log('FAILED: ' + failures + ' of ' + checks + ' checks')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
