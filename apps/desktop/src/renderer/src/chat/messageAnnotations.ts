// Generic message-annotation display + the host composer's KB producer.
//
// Run: node apps/desktop/src/renderer/src/chat/messageAnnotations.selfcheck.mjs
//
// `message.annotations` is the plugin-facing channel (see
// packages/shared/src/messageAnnotations.ts). The host composer's @-KB
// selection is the first producer: it emits a regular `knowledge` annotation,
// so MessageBubble only ever renders the generic channel — legacy messages
// that predate the channel fall back to their knowledgeBases field here.
import {
  ANNOTATION_MAX_DISPLAY_ITEMS,
  flattenAnnotationItems,
  normalizeMessageAnnotation,
  type FlatAnnotationItem,
  type MessageAnnotation,
} from '@fatiao/shared'

export type AnnotationMentionItem = FlatAnnotationItem

/**
 * KB selection → a canonical knowledge annotation. Returns null when nothing
 * usable is selected; item caps/dedupe come from normalizeMessageAnnotation.
 */
export function kbAnnotationFrom(
  knowledgeBases?: readonly { id?: unknown; name?: unknown }[] | null,
): MessageAnnotation | null {
  if (!Array.isArray(knowledgeBases) || knowledgeBases.length === 0) return null
  const items = knowledgeBases
    .filter(
      (kb): kb is { id: string; name: string } =>
        !!kb &&
        typeof kb === 'object' &&
        typeof (kb as { id?: unknown }).id === 'string' &&
        typeof (kb as { name?: unknown }).name === 'string' &&
        (kb as { id: string }).id.length > 0 &&
        (kb as { name: string }).name.length > 0,
    )
    .map((kb) => ({ id: kb.id, label: kb.name, prefix: '@' }))
  if (items.length === 0) return null
  return normalizeMessageAnnotation({ kind: 'kb', items }, 'knowledge')
}

/**
 * Display items for a message: the generic annotations channel first; legacy
 * rows (persisted before annotations existed) derive a knowledge annotation
 * from their `knowledgeBases` field. A message that carries BOTH the channel
 * and a legacy field keeps the legacy KB chips too (unless the channel already
 * has a knowledge entry), so a mixed write never drops the KB mentions.
 */
export function annotationItems(
  message: { annotations?: unknown; knowledgeBases?: unknown } | null | undefined,
): AnnotationMentionItem[] {
  if (!message || typeof message !== 'object') return []
  const fromChannel = flattenAnnotationItems(message.annotations)
  const legacy = kbAnnotationFrom(
    Array.isArray(message.knowledgeBases)
      ? (message.knowledgeBases as { id?: unknown; name?: unknown }[])
      : null,
  )
  if (fromChannel.length === 0) return legacy ? flattenAnnotationItems([legacy]) : []
  if (legacy && !fromChannel.some((item) => item.plugin === 'knowledge')) {
    const legacyFlat = flattenAnnotationItems([legacy])
    const room = Math.max(0, ANNOTATION_MAX_DISPLAY_ITEMS - fromChannel.length)
    return [...fromChannel, ...legacyFlat.slice(0, room)]
  }
  return fromChannel
}

/**
 * Ids contributed by the knowledge plugin. Used to hide the inline @-segments
 * in the message body when their chip already sits in the tail row.
 */
export function knowledgeAnnotationIds(items: readonly AnnotationMentionItem[]): Set<string> {
  const out = new Set<string>()
  for (const item of items) {
    if (item.plugin === 'knowledge') out.add(item.id)
  }
  return out
}

// ── Mention annotation producer (issue #284 Lane A) ───────────────────────────

/**
 * Bot mention selection → a canonical mention annotation.
 *
 * Returns null when nothing usable is selected; item caps/dedupe come from
 * normalizeMessageAnnotation.
 */
export function mentionAnnotationFrom(
  mentions?: readonly { botId?: unknown; name?: unknown }[] | null,
): MessageAnnotation | null {
  if (!Array.isArray(mentions) || mentions.length === 0) return null
  const items = mentions
    .filter(
      (m): m is { botId: string; name: string } =>
        !!m &&
        typeof m === 'object' &&
        typeof (m as { botId?: unknown }).botId === 'string' &&
        typeof (m as { name?: unknown }).name === 'string' &&
        (m as { botId: string }).botId.length > 0 &&
        (m as { name: string }).name.length > 0,
    )
    .map((m) => ({ id: m.botId, label: m.name, prefix: '@' }))
  if (items.length === 0) return null
  return normalizeMessageAnnotation({ kind: 'mention', items }, 'mention')
}
