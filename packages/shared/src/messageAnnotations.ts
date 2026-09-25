/**
 * Message annotations — the generic, plugin-facing channel for durable,
 * renderable metadata attached to a chat message.
 *
 * Producers: any enabled pack backend via `host.call('annotateMessage', …)`
 * (host-initiated runs can use the same shape in-process). The host validates
 * the request, stamps the caller slug as `plugin`, and forwards it to the
 * renderer, which merges it onto the target message and persists it as a
 * ui-event (`msg` patch) so it survives restarts. Rendering is generic: the
 * chat tail row prints one chip per item (`prefix` + `label`) with no
 * plugin-specific knowledge in the host.
 *
 * Pure + dependency-free: shared by main (validation), the renderer (merge,
 * target picking, display) and their selfchecks.
 */

export interface MessageAnnotationItem {
  /** Stable id within the annotation (dedupe key for merges). */
  id: string
  /** Chip text shown to the user. */
  label: string
  /** Optional short marker before the label (e.g. '@'), max 4 chars. */
  prefix?: string
}

export interface MessageAnnotation {
  /** Owning pack slug (host-stamped for backend writes). */
  plugin: string
  /** Plugin-defined kind, e.g. 'kb'. One entry per (plugin, kind) per message. */
  kind: string
  /** Renderable chips, in display order. */
  items: MessageAnnotationItem[]
  /** Optional opaque plugin payload (bounded; the host never interprets it). */
  data?: unknown
}

export const ANNOTATION_MAX_ITEMS = 8
export const ANNOTATION_MAX_PER_MESSAGE = 8
export const ANNOTATION_MAX_LABEL = 80
export const ANNOTATION_MAX_PREFIX = 4
export const ANNOTATION_MAX_ID = 64
export const ANNOTATION_MAX_DATA_CHARS = 4096
/** Total chips rendered per message across every annotation. */
export const ANNOTATION_MAX_DISPLAY_ITEMS = 12

const PLUGIN_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isItemShape(v: unknown): v is MessageAnnotationItem {
  if (!isRecord(v)) return false
  if (typeof v.id !== 'string' || v.id.length === 0) return false
  if (typeof v.label !== 'string' || v.label.length === 0) return false
  if (v.prefix !== undefined && typeof v.prefix !== 'string') return false
  return true
}

/**
 * Validate + cap a raw annotation. Returns null when nothing renderable is
 * left. `plugin` is the producer identity (host-stamped); it must be a safe
 * pack slug so the renderer can dedupe/merge deterministically.
 */
export function normalizeMessageAnnotation(
  raw: unknown,
  plugin: unknown,
): MessageAnnotation | null {
  if (!isRecord(raw)) return null
  if (typeof plugin !== 'string' || !PLUGIN_SLUG_RE.test(plugin) || plugin.length > 64) return null
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
  if (!KIND_RE.test(kind)) return null

  const items: MessageAnnotationItem[] = []
  const seen = new Set<string>()
  const rawItems = Array.isArray(raw.items) ? raw.items : []
  for (const it of rawItems) {
    if (items.length >= ANNOTATION_MAX_ITEMS) break
    if (!isRecord(it)) continue
    const id = typeof it.id === 'string' ? it.id.trim() : ''
    const label = typeof it.label === 'string' ? it.label.trim() : ''
    if (!id || id.length > ANNOTATION_MAX_ID) continue
    if (!label || label.length > ANNOTATION_MAX_LABEL) continue
    if (seen.has(id)) continue
    seen.add(id)
    const item: MessageAnnotationItem = { id, label }
    const prefix = typeof it.prefix === 'string' ? it.prefix.trim() : ''
    if (prefix) item.prefix = prefix.slice(0, ANNOTATION_MAX_PREFIX)
    items.push(item)
  }
  if (items.length === 0) return null

  const out: MessageAnnotation = { plugin, kind, items }
  if (raw.data !== undefined) {
    try {
      const json = JSON.stringify(raw.data)
      if (typeof json === 'string' && json.length <= ANNOTATION_MAX_DATA_CHARS) out.data = raw.data
    } catch {
      // circular / unserializable → drop the optional payload, keep the chips
    }
  }
  return out
}

/**
 * Tolerant read of an already-persisted annotation list (renderer side).
 * Entries run through the SAME validator as the write path so a corrupted /
 * hand-edited ui-events row cannot smuggle over-long labels, non-string
 * prefixes (React would throw on an object child) or over-cap data into the UI.
 */
export function sanitizeAnnotationList(raw: unknown): MessageAnnotation[] {
  if (!Array.isArray(raw)) return []
  const out: MessageAnnotation[] = []
  for (const a of raw) {
    if (!isRecord(a)) continue
    const plugin = typeof a.plugin === 'string' ? a.plugin : ''
    const normalized = normalizeMessageAnnotation(
      { kind: a.kind, items: a.items, data: a.data },
      plugin,
    )
    if (normalized) out.push(normalized)
  }
  return out
}

/**
 * Merge an incoming annotation into a message's list:
 * - same (plugin, kind) → union of items (incoming wins on id collision),
 *   original item order preserved;
 * - new (plugin, kind) → appended while under ANNOTATION_MAX_PER_MESSAGE;
 * - a full list drops the new kind instead of evicting an existing one.
 */
export function mergeMessageAnnotation(
  existing: unknown,
  incoming: MessageAnnotation,
): MessageAnnotation[] {
  const out = sanitizeAnnotationList(existing)
  const idx = out.findIndex((a) => a.plugin === incoming.plugin && a.kind === incoming.kind)
  if (idx >= 0) {
    const cur = out[idx]
    const byId = new Map(cur.items.map((i) => [i.id, i]))
    for (const it of incoming.items) {
      const prev = byId.get(it.id)
      if (prev) byId.set(it.id, { ...prev, ...it })
      else if (byId.size < ANNOTATION_MAX_ITEMS) byId.set(it.id, it)
    }
    out[idx] = {
      plugin: cur.plugin,
      kind: cur.kind,
      items: [...byId.values()],
      ...(incoming.data !== undefined
        ? { data: incoming.data }
        : cur.data !== undefined
          ? { data: cur.data }
          : {}),
    }
    return out
  }
  if (out.length >= ANNOTATION_MAX_PER_MESSAGE) return out
  out.push(incoming)
  return out
}

export interface FlatAnnotationItem {
  /** Display/dedupe key: plugin:kind:id. */
  key: string
  plugin: string
  kind: string
  id: string
  label: string
  prefix?: string
}

/** Flatten every annotation chip in display order, capped + deduped by key. */
export function flattenAnnotationItems(
  annotations: unknown,
  max = ANNOTATION_MAX_DISPLAY_ITEMS,
): FlatAnnotationItem[] {
  const out: FlatAnnotationItem[] = []
  const seen = new Set<string>()
  for (const a of sanitizeAnnotationList(annotations)) {
    for (const it of a.items) {
      if (out.length >= max) return out
      const key = `${a.plugin}:${a.kind}:${it.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ key, plugin: a.plugin, kind: a.kind, id: it.id, label: it.label, ...(it.prefix ? { prefix: it.prefix } : {}) })
    }
  }
  return out
}

export interface AnnotationTargetMessage {
  id: string
  role: string
  runId?: string
}

/**
 * Pick the message a broadcast annotation belongs to.
 * - with a runId: ONLY rows of that run qualify (the annotation is about that
 *   run; attaching it to another turn's message would be misleading);
 * - without a runId: the latest row of the requested role;
 * - 'auto' (default) prefers the assistant row (the reply the run produced),
 *   else the user row that triggered it.
 * Returns null when no row qualifies (the renderer logs and drops it).
 */
export function pickAnnotationTarget(
  messages: readonly AnnotationTargetMessage[] | null | undefined,
  opts: { target?: 'user' | 'assistant' | 'auto'; runId?: string },
): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const role = opts.target ?? 'auto'
  const runId = typeof opts.runId === 'string' && opts.runId ? opts.runId : undefined

  const findByRole = (wanted: string, requireRun: boolean): string | null => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (!m || typeof m.id !== 'string' || !m.id) continue
      if (m.role !== wanted) continue
      if (requireRun && runId !== undefined && m.runId !== runId) continue
      return m.id
    }
    return null
  }

  const requireRun = runId !== undefined
  if (role === 'assistant') return findByRole('assistant', requireRun)
  if (role === 'user') return findByRole('user', requireRun)
  return findByRole('assistant', requireRun) ?? findByRole('user', requireRun)
}
