#!/usr/bin/env node
// messageAnnotations (renderer) selfcheck — run:
//   node apps/desktop/src/renderer/src/chat/messageAnnotations.selfcheck.mjs
//
// Covers the generic display helper (annotations channel + legacy knowledgeBases
// fallback) and the source-level wiring of the plugin annotation pipeline:
// pack → host service → main broadcast → renderer merge → durable ui-event.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const { annotationItems, kbAnnotationFrom, knowledgeAnnotationIds } = await import('./messageAnnotations.ts')

function eq(a, b, msg) { assert.deepEqual(a, b, msg) }
function ok(v, msg) { assert.ok(v, msg) }

// ── KB selection → canonical knowledge annotation ─────────────────────────
{
  const a = kbAnnotationFrom([{ id: 'kb1', name: '产品手册' }, { id: 'kb2', name: 'Docs' }])
  eq(a, {
    plugin: 'knowledge',
    kind: 'kb',
    items: [
      { id: 'kb1', label: '产品手册', prefix: '@' },
      { id: 'kb2', label: 'Docs', prefix: '@' },
    ],
  })
  eq(kbAnnotationFrom([]), null, 'empty selection → null')
  eq(kbAnnotationFrom(null), null, 'null → null')
  eq(kbAnnotationFrom([{ id: '', name: 'x' }, { id: 'a' }, null]), null, 'malformed entries → null')
  // caps/dedupe come from normalizeMessageAnnotation
  const many = kbAnnotationFrom(Array.from({ length: 12 }, (_, i) => ({ id: 'k', name: `N${i}` })))
  eq(many.items.length, 1, 'duplicate ids collapse')
}

// ── display: annotations channel wins; legacy knowledgeBases fall back ────
{
  const runtime = {
    annotations: [
      { plugin: 'knowledge', kind: 'kb', items: [{ id: 'k1', label: 'Runtime KB', prefix: '@' }] },
      { plugin: 'task', kind: 'ref', items: [{ id: 't1', label: 'T-42' }] },
    ],
    knowledgeBases: [{ id: 'legacy', name: 'Legacy KB' }],
  }
  const items = annotationItems(runtime)
  eq(items.map((i) => i.key), ['knowledge:kb:k1', 'task:ref:t1'], 'channel items rendered in order')
  eq(items[0].prefix, '@', 'knowledge prefix preserved')

  const legacy = annotationItems({ knowledgeBases: [{ id: 'legacy', name: 'Legacy KB' }] })
  eq(legacy.map((i) => i.key), ['knowledge:kb:legacy'], 'legacy knowledgeBases fall back to a KB annotation')
  eq(legacy[0].label, 'Legacy KB')

  // Mixed write: channel entries + a legacy field keep the KB chips too.
  const mixed = annotationItems({
    annotations: [{ plugin: 'task', kind: 'ref', items: [{ id: 't1', label: 'T-42' }] }],
    knowledgeBases: [{ id: 'legacy', name: 'Legacy KB' }],
  })
  eq(mixed.map((i) => i.key), ['task:ref:t1', 'knowledge:kb:legacy'], 'mixed channel+legacy keeps both')

  eq(annotationItems({}), [], 'no data → no items')
  eq(annotationItems(null), [], 'null message → no items')
  eq(annotationItems({ annotations: [] , knowledgeBases: [] }), [], 'empty lists → no items')
}

// ── inline-ref hiding is knowledge-scoped ─────────────────────────────────
{
  const items = annotationItems({
    annotations: [
      { plugin: 'knowledge', kind: 'kb', items: [{ id: 'k1', label: 'K' }] },
      { plugin: 'task', kind: 'ref', items: [{ id: 'k1', label: 'Same id other plugin' }] },
    ],
  })
  const ids = knowledgeAnnotationIds(items)
  eq([...ids], ['k1'], 'only knowledge-plugin ids hide inline refs')
  ok(ids.has('k1'), 'id present')
  ok(knowledgeAnnotationIds([]).size === 0, 'empty items → empty set')
}

// ── wiring (source-level) ────────────────────────────────────────────────
const bubble = readFileSync(join(here, 'MessageBubble.tsx'), 'utf8')
ok(bubble.includes('annotationItems(message)'), 'MessageBubble drives the tail row from annotationItems')
ok(bubble.includes('knowledgeAnnotationIds('), 'MessageBubble hides inline refs via knowledgeAnnotationIds')
ok(bubble.includes('AnnotationMentionRow'), 'MessageBubble renders the generic AnnotationMentionRow')
ok(!bubble.includes('KbMentionRow') && !bubble.includes('kbMentionItems'), 'KB-specific row helper is gone')
ok(/<AnnotationMentionRow items=\{annotationMentions\} \/>/.test(bubble), 'tail row feeds the generic items')
{
  // Both message roles must render the row: the default annotation target is the
  // assistant row, so a user-only gate made the advertised default a no-op.
  const usages = bubble.match(/<AnnotationMentionRow items=\{annotationMentions\} \/>/g) || []
  eq(usages.length, 2, 'tail row is rendered for BOTH user and assistant rows')
  ok(!/isUser \? <AnnotationMentionRow/.test(bubble), 'tail row is not gated to user rows')
}

const ctx = readFileSync(join(here, '..', 'state', 'SessionContext.tsx'), 'utf8')
const durable = ctx.match(/const DURABLE_MESSAGE_FIELDS = \[([\s\S]*?)\]/)
ok(durable, 'SessionContext declares DURABLE_MESSAGE_FIELDS')
ok(/['"]annotations['"]/.test(durable[1]), 'annotations is a durable message field')
ok(/['"]knowledgeBases['"]/.test(durable[1]) && /['"]kbSegments['"]/.test(durable[1]), 'legacy KB fields stay durable (editor restore)')
ok(
  /if \(action\.type === 'message\/update'\)[\s\S]*?for \(const key of DURABLE_MESSAGE_FIELDS\)/.test(ctx),
  'message/update mirrors durable fields (merged annotations persist)',
)
ok(ctx.includes('locatorForMessage'), 'durable patches carry a __loc locator (live uuid → transcript id)')
ok(/__loc: loc/.test(ctx) || /patch\.__loc = loc/.test(ctx), '__loc is written into the ui-event patch')
ok(
  /case 'message\/update'[\s\S]*?action\.annotations !== undefined/.test(ctx),
  'reducer applies annotations on message/update',
)

const bridge = readFileSync(join(here, '..', 'hooks', 'useAgentBridge.ts'), 'utf8')
ok(bridge.includes('onMessageAnnotation'), 'useAgentBridge subscribes to the annotation channel')
ok(bridge.includes('mergeMessageAnnotation('), 'useAgentBridge merges annotations onto the target message')
ok(bridge.includes('pickAnnotationTarget('), 'useAgentBridge resolves targets through the shared helper')
ok(bridge.includes('kbAnnotationFrom(knowledgeBases)'), 'send path produces a knowledge annotation')
ok(/annotations: \[sendKbAnnotation\]/.test(bridge), 'optimistic/stashed row carries the annotation')
ok(bridge.includes('messageAnnotationAck'), 'renderer acks applied/dropped outcomes')
ok(bridge.includes("message-not-loaded"), 'explicit messageId miss is dropped, not silently retargeted')
ok(/pendingSendMetaRef\.current\.get\(metaKey\) \?\? \[\]/.test(bridge), 'send-meta stash is FIFO per (session,text)')

const preload = readFileSync(join(process.cwd(), 'apps/desktop', 'src', 'preload', 'index.ts'), 'utf8')
ok(preload.includes("ipcRenderer.on('message:annotation'"), 'preload exposes the message:annotation channel')

console.log('PASS messageAnnotations renderer (display + legacy fallback + wiring)')
