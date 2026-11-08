/**
 * search/searchModel.selfcheck.mjs — pure-model gate for the sidebar search UI.
 *
 * Why: the search panel does envelope unwrapping, hit validation, grouping and
 * keyboard math in plain functions precisely so they can be driven here without
 * React or a DOM. Negative control: make `unwrapSearchResult` trust `res.value`
 * blindly or drop the id check in `normalizeHit`, and the corresponding
 * assertion below goes red.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/search/searchModel.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  normalizeHit,
  unwrapSearchResult,
  groupHits,
  hitKey,
  isSearchableQuery,
  sessionTitleMatches,
  nextResultIndex,
  flattenHits,
  clampSnippet,
  SEARCH_KINDS,
} from './searchModel.ts'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
  } catch (err) {
    fail += 1
    console.error('FAIL', name, '—', err && err.message)
  }
}

check('SEARCH_KINDS is the three hit kinds', () => {
  assert.deepEqual([...SEARCH_KINDS], ['session', 'message', 'artifact'])
})

// ── normalizeHit ─────────────────────────────────────────────────────────────
check('normalizeHit keeps a message hit and its snippet', () => {
  const h = normalizeHit({
    kind: 'message',
    sessionId: 's1',
    messageId: 'm1',
    role: 'user',
    ts: 123,
    snippet: 'hello',
  })
  assert.equal(h.kind, 'message')
  assert.equal(h.sessionId, 's1')
  assert.equal(h.messageId, 'm1')
  assert.equal(h.ts, 123)
})
check('normalizeHit drops a message hit missing messageId (negative control)', () => {
  assert.equal(normalizeHit({ kind: 'message', sessionId: 's1' }), null)
})
check('normalizeHit drops an artifact hit missing artifactId', () => {
  assert.equal(normalizeHit({ kind: 'artifact', sessionId: 's1', title: 'x' }), null)
})
check('normalizeHit drops a session hit missing sessionId', () => {
  assert.equal(normalizeHit({ kind: 'session', title: 'x' }), null)
})
check('normalizeHit rejects an unknown kind', () => {
  assert.equal(normalizeHit({ kind: 'user', sessionId: 's' }), null)
})
check('normalizeHit coerces a non-finite ts to 0', () => {
  const h = normalizeHit({ kind: 'message', sessionId: 's', messageId: 'm', ts: NaN })
  assert.equal(h.ts, 0)
})
check('normalizeHit omits an empty sessionTitle', () => {
  const h = normalizeHit({ kind: 'message', sessionId: 's', messageId: 'm', sessionTitle: '' })
  assert.equal('sessionTitle' in h, false)
})
check('normalizeHit keeps a present sessionTitle', () => {
  const h = normalizeHit({ kind: 'message', sessionId: 's', messageId: 'm', sessionTitle: 'T' })
  assert.equal(h.sessionTitle, 'T')
})

// ── unwrapSearchResult ───────────────────────────────────────────────────────
check('unwrap reads the ok envelope', () => {
  const r = unwrapSearchResult({ ok: true, value: { items: [{ kind: 'session', sessionId: 's', title: 'x' }], truncated: true } })
  assert.equal(r.ok, true)
  assert.equal(r.value.items.length, 1)
  assert.equal(r.value.truncated, true)
})
check('unwrap reads a bare items payload', () => {
  const r = unwrapSearchResult({ items: [{ kind: 'session', sessionId: 's', title: 'x' }] })
  assert.equal(r.ok, true)
  assert.equal(r.value.items.length, 1)
  assert.equal(r.value.truncated, false)
})
check('unwrap reads a bare array', () => {
  const r = unwrapSearchResult([{ kind: 'session', sessionId: 's', title: 'x' }])
  assert.equal(r.ok, true)
  assert.equal(r.value.items.length, 1)
})
check('unwrap surfaces the error message', () => {
  const r = unwrapSearchResult({ ok: false, message: 'boom' })
  assert.equal(r.ok, false)
  assert.equal(r.message, 'boom')
})
check('unwrap falls back to a stable error string', () => {
  const r = unwrapSearchResult({ ok: false })
  assert.equal(r.ok, false)
  assert.equal(r.message, 'failed')
})
check('unwrap rejects garbage (negative control: blind trust goes red here)', () => {
  const r = unwrapSearchResult({ ok: true, value: { nope: 1 } })
  assert.equal(r.ok, false)
  assert.equal(r.message, 'bad payload')
})
check('unwrap rejects a non-object', () => {
  assert.equal(unwrapSearchResult(null).ok, false)
  assert.equal(unwrapSearchResult(42).ok, false)
})
check('unwrap filters invalid hits out of the list', () => {
  const r = unwrapSearchResult({ ok: true, value: { items: [{ kind: 'session', sessionId: 's' }, { kind: 'bogus' }, null] } })
  assert.equal(r.ok, true)
  assert.equal(r.value.items.length, 1)
})

// ── grouping / keys / flatten ────────────────────────────────────────────────
const g = groupHits([
  { kind: 'artifact', artifactId: 'a', sessionId: 's', title: 'A', format: 'document', snippet: '' },
  { kind: 'session', sessionId: 's', title: 'S', snippet: '' },
  { kind: 'message', sessionId: 's', messageId: 'm', role: 'user', ts: 1, snippet: '' },
])
check('groupHits buckets the three kinds', () => {
  assert.equal(g.sessions.length, 1)
  assert.equal(g.messages.length, 1)
  assert.equal(g.artifacts.length, 1)
})
check('flattenHits orders sessions, messages, artifacts', () => {
  assert.deepEqual(flattenHits(g).map((h) => h.kind), ['session', 'message', 'artifact'])
})
check('hitKey is unique per kind', () => {
  const keys = flattenHits(g).map(hitKey)
  assert.equal(new Set(keys).size, 3)
  assert.equal(hitKey(g.messages[0]), 'message:s:m')
})

// ── query matcher / keyboard ─────────────────────────────────────────────────
check('isSearchableQuery trims', () => {
  assert.equal(isSearchableQuery('   '), false)
  assert.equal(isSearchableQuery('a'), true)
  assert.equal(isSearchableQuery('搜'), true)
})
check('sessionTitleMatches is case-insensitive substring', () => {
  assert.equal(sessionTitleMatches('Add Search Feature', 'search'), true)
  assert.equal(sessionTitleMatches('Add Search Feature', 'z'), false)
})
check('sessionTitleMatches NFKC-folds', () => {
  assert.equal(sessionTitleMatches('ｆｕｌｌｗｉｄｔｈ', 'fullwidth'), true)
})
check('sessionTitleMatches empty query matches everything', () => {
  assert.equal(sessionTitleMatches('anything', '   '), true)
})
check('nextResultIndex clamps at both ends', () => {
  assert.equal(nextResultIndex(0, 'ArrowDown', 3), 1)
  assert.equal(nextResultIndex(2, 'ArrowDown', 3), 2)
  assert.equal(nextResultIndex(0, 'ArrowUp', 3), 0)
  assert.equal(nextResultIndex(1, 'ArrowUp', 3), 0)
  assert.equal(nextResultIndex(1, 'Enter', 3), 1)
  assert.equal(nextResultIndex(0, 'ArrowDown', 0), 0)
})
check('clampSnippet collapses whitespace and ellipsizes', () => {
  assert.equal(clampSnippet('a\n b'), 'a b')
  assert.equal(clampSnippet('x'.repeat(200)).length, 161)
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
