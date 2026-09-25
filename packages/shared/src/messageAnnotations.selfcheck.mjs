#!/usr/bin/env node
// messageAnnotations selfcheck — run: node packages/shared/src/messageAnnotations.selfcheck.mjs
// Also auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walk src/**/*.selfcheck.mjs)
import assert from 'node:assert/strict'
import {
  ANNOTATION_MAX_DATA_CHARS,
  ANNOTATION_MAX_DISPLAY_ITEMS,
  ANNOTATION_MAX_ITEMS,
  ANNOTATION_MAX_LABEL,
  ANNOTATION_MAX_PER_MESSAGE,
  flattenAnnotationItems,
  mergeMessageAnnotation,
  normalizeMessageAnnotation,
  pickAnnotationTarget,
  sanitizeAnnotationList,
} from './messageAnnotations.ts'

function eq(a, b, msg) { assert.deepEqual(a, b, msg) }
function ok(v, msg) { assert.ok(v, msg) }

// ── 1. normalize: shape + caps ────────────────────────────────────────────
{
  const a = normalizeMessageAnnotation(
    { kind: 'kb', items: [{ id: 'k1', label: 'Notes', prefix: '@' }], data: { score: 1 } },
    'knowledge',
  )
  eq(a, { plugin: 'knowledge', kind: 'kb', items: [{ id: 'k1', label: 'Notes', prefix: '@' }], data: { score: 1 } })

  eq(normalizeMessageAnnotation({ kind: 'kb', items: [] }, 'knowledge'), null, 'no items → null')
  eq(normalizeMessageAnnotation({ kind: 'kb' }, 'knowledge'), null, 'missing items → null')
  eq(normalizeMessageAnnotation(null, 'knowledge'), null, 'null raw → null')
  eq(normalizeMessageAnnotation({ kind: 'bad kind!', items: [{ id: 'a', label: 'A' }] }, 'knowledge'), null, 'bad kind → null')
  eq(normalizeMessageAnnotation({ kind: 'kb', items: [{ id: 'a', label: 'A' }] }, '../evil'), null, 'bad plugin slug → null')
  eq(normalizeMessageAnnotation({ kind: 'kb', items: [{ id: 'a', label: 'A' }] }, undefined), null, 'missing plugin → null')

  // item filtering: bad shapes, empty, over-long labels, duplicate ids
  const filtered = normalizeMessageAnnotation(
    {
      kind: 'kb',
      items: [
        null,
        42,
        {},
        { id: '', label: 'x' },
        { id: 'a', label: '' },
        { id: 'a', label: 'A' },
        { id: 'a', label: 'A again' }, // dup id → skipped
        { id: 'b', label: 'x'.repeat(81) }, // too long → skipped
        { id: 'c', label: 'C', prefix: '@@@@@' }, // prefix capped
      ],
    },
    'knowledge',
  )
  eq(filtered.items, [{ id: 'a', label: 'A' }, { id: 'c', label: 'C', prefix: '@@@@' }], 'items filtered + prefix capped')

  // item count cap
  const many = normalizeMessageAnnotation(
    { kind: 'kb', items: Array.from({ length: 9 }, (_, i) => ({ id: `i${i}`, label: `L${i}` })) },
    'knowledge',
  )
  eq(many.items.length, ANNOTATION_MAX_ITEMS, 'item cap enforced')

  // data: oversize dropped, size fits kept
  const big = normalizeMessageAnnotation(
    { kind: 'kb', items: [{ id: 'a', label: 'A' }], data: 'x'.repeat(ANNOTATION_MAX_DATA_CHARS + 1) },
    'knowledge',
  )
  ok(big.data === undefined, 'oversize data dropped')
  const circular = {}
  circular.self = circular
  const circ = normalizeMessageAnnotation({ kind: 'kb', items: [{ id: 'a', label: 'A' }], data: circular }, 'knowledge')
  ok(circ.items.length === 1 && circ.data === undefined, 'circular data dropped, chips kept')
}

// ── 2. sanitizeAnnotationList tolerates persisted junk ────────────────────
{
  eq(sanitizeAnnotationList('nope'), [])
  const list = sanitizeAnnotationList([
    null,
    { plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'A' }] },
    { plugin: '', kind: 'kb', items: [{ id: 'b', label: 'B' }] },
    { plugin: 'p', kind: 'k', items: [] },
    { plugin: 'p2', kind: 'k2', items: [{ id: 'c', label: 'C', extra: 1 }], data: [1, 2] },
  ])
  eq(list.length, 2, 'malformed entries dropped')
  eq(list[0].plugin, 'knowledge')
  eq(list[1], { plugin: 'p2', kind: 'k2', items: [{ id: 'c', label: 'C' }], data: [1, 2] }, 'unknown item keys stripped')

  // Hostile / corrupted persisted rows run through the SAME validator as the
  // write path: bad slugs and kinds are dropped, over-long labels vanish (entry
  // then empty → dropped), non-string prefixes are stripped before reaching
  // React, prefixes are capped, oversize data is dropped.
  const hostile = sanitizeAnnotationList([
    { plugin: '../../evil', kind: 'k', items: [{ id: 'a', label: 'A' }] },
    { plugin: 'good', kind: 'bad kind!', items: [{ id: 'a', label: 'A' }] },
    { plugin: 'good', kind: 'k', items: [{ id: 'a', label: 'x'.repeat(ANNOTATION_MAX_LABEL + 1) }] },
    { plugin: 'good', kind: 'k', items: [{ id: 'a', label: 'A', prefix: { evil: true } }] },
    { plugin: 'good', kind: 'k2', items: [{ id: 'a', label: 'A', prefix: 'x'.repeat(100) }] },
    { plugin: 'good', kind: 'k3', items: [{ id: 'a', label: 'A' }], data: 'x'.repeat(ANNOTATION_MAX_DATA_CHARS + 1) },
  ])
  eq(hostile.length, 3, 'invalid slug/kind/over-long-label entries dropped')
  eq(hostile[0].items, [{ id: 'a', label: 'A' }], 'non-string prefix stripped (React-safe)')
  eq(hostile[1].items, [{ id: 'a', label: 'A', prefix: 'xxxx' }], 'prefix capped to 4 chars')
  eq(hostile[2].data, undefined, 'oversize data dropped on read')
}

// ── 3. merge: union by (plugin, kind) + caps ──────────────────────────────
{
  const base = [{ plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'Alpha', prefix: '@' }] }]
  const merged = mergeMessageAnnotation(base, {
    plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'Alpha2', prefix: '@' }, { id: 'b', label: 'Beta' }],
  })
  eq(merged.length, 1, 'same kind merges into one entry')
  eq(merged[0].items, [{ id: 'a', label: 'Alpha2', prefix: '@' }, { id: 'b', label: 'Beta' }], 'incoming wins on id, new id appended')

  const added = mergeMessageAnnotation(base, { plugin: 'task', kind: 'ref', items: [{ id: 't1', label: 'T1' }] })
  eq(added.length, 2, 'new kind appended')

  // per-annotation item cap (incoming overflow trimmed)
  const cap = mergeMessageAnnotation(
    [{ plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'A' }] }],
    { plugin: 'knowledge', kind: 'kb', items: Array.from({ length: 20 }, (_, i) => ({ id: `i${i}`, label: `L${i}` })) },
  )
  eq(cap[0].items.length, ANNOTATION_MAX_ITEMS, 'merged item cap')

  // per-message kind cap: a full list drops the new kind
  const full = Array.from({ length: ANNOTATION_MAX_PER_MESSAGE }, (_, i) => ({ plugin: 'p', kind: `k${i}`, items: [{ id: 'x', label: 'X' }] }))
  eq(mergeMessageAnnotation(full, { plugin: 'p', kind: 'new', items: [{ id: 'y', label: 'Y' }] }).length, ANNOTATION_MAX_PER_MESSAGE, 'cap holds')
  ok(!mergeMessageAnnotation(full, { plugin: 'p', kind: 'new', items: [{ id: 'y', label: 'Y' }] }).some((a) => a.kind === 'new'), 'new kind dropped, existing kept')
}

// ── 4. flatten: display order, dedupe, cap ────────────────────────────────
{
  const flat = flattenAnnotationItems([
    { plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'Alpha', prefix: '@' }] },
    { plugin: 'task', kind: 'ref', items: [{ id: 'a', label: 'A task' }] },
    { plugin: 'knowledge', kind: 'kb', items: [{ id: 'a', label: 'Dup' }] }, // same key → deduped
  ])
  eq(flat.map((i) => i.key), ['knowledge:kb:a', 'task:ref:a'], 'flatten order + dedupe')
  eq(flat[0].prefix, '@', 'prefix preserved')

  const big = flattenAnnotationItems(
    Array.from({ length: 4 }, (_, g) => ({ plugin: 'p', kind: `k${g}`, items: Array.from({ length: 8 }, (_, i) => ({ id: `i${i}`, label: 'L' })) })),
  )
  eq(big.length, ANNOTATION_MAX_DISPLAY_ITEMS, 'display cap')
}

// ── 5. pickAnnotationTarget ───────────────────────────────────────────────
{
  const msgs = [
    { id: 'u1', role: 'user', runId: 'r1' },
    { id: 'a1', role: 'assistant', runId: 'r1' },
    { id: 'u2', role: 'user', runId: 'r2' },
    { id: 'a2', role: 'assistant', runId: 'r2' },
  ]
  eq(pickAnnotationTarget(msgs, {}), 'a2', 'auto → latest assistant')
  eq(pickAnnotationTarget(msgs, { runId: 'r1' }), 'a1', 'auto → run assistant')
  eq(pickAnnotationTarget(msgs, { target: 'user', runId: 'r1' }), 'u1', 'explicit user by run')
  eq(pickAnnotationTarget(msgs, { target: 'assistant', runId: 'nope' }), null, 'explicit assistant + unknown run → null (never cross-run)')
  eq(pickAnnotationTarget(msgs, { runId: 'nope' }), null, 'auto + unknown run → null (never cross-run)')
  eq(pickAnnotationTarget([{ id: 'u9', role: 'user' }], { target: 'assistant' }), null, 'explicit assistant never falls back to user')
  eq(pickAnnotationTarget([{ id: 'u9', role: 'user' }], {}), 'u9', 'auto falls back to user when no assistant row')
  eq(pickAnnotationTarget([{ id: 'a9', role: 'assistant', runId: 'x' }], {}), 'a9', 'auto without runId → latest assistant')
  eq(pickAnnotationTarget([], {}), null, 'empty → null')
  eq(pickAnnotationTarget(null, {}), null, 'null → null')
}

console.log('PASS messageAnnotations (normalize + merge + flatten + target)')
