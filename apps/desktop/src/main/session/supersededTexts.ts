/**
 * supersededTexts — wording that lets the renderer's projection tell a send pi
 * never logged apart from a turn pi DID log on a branch the leaf moved past.
 *
 * Edit-and-rerun moves the pi session leaf pointer but keeps the abandoned
 * branch in the jsonl file, while the renderer's ui-events log still holds the
 * aborted send as a `msg` event. `projectSessionView` synthesizes a bubble for a
 * `msg` with no transcript row ("a send pi never logged"), so without this signal
 * the edited-away turn reappears after a reload/restart (#88).
 *
 * Pure: no electron, no I/O — the selfcheck drives it with a real SessionManager
 * fixture, sessionIpc calls it with the opened manager.
 */

const MAX_SUPERSEDED = 200

/** Text of an assistant/user message content (string or block array). */
function contentText(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c
    .map((p) => (p && typeof p === 'object' ? String((p as { text?: unknown }).text ?? '') : ''))
    .filter((t) => t.length > 0)
    .join('\n')
}

/** Role + text of a user/assistant session entry (text-less entries are skipped). */
export function entryRoleText(entry: unknown): { role: string; text: string } | null {
  const e = entry as Record<string, unknown> | null
  const m = (e?.message ?? e) as Record<string, unknown> | undefined
  const role = typeof m?.role === 'string' ? String(m.role) : ''
  if (role !== 'user' && role !== 'assistant') return null
  const text = contentText(m?.content).trim()
  return text ? { role, text } : null
}

/** The leaf-path entry ids, walking back from the leaf pointer over parentId. */
export function leafEntryIds(entries: Record<string, unknown>[], leafId: string | null): Set<string> {
  const byId = new Map(entries.map((e) => [String(e.id), e]))
  const leaf = new Set<string>()
  const start = leafId ?? (entries.length ? String(entries[entries.length - 1]?.id ?? '') : '')
  let cur = start ? byId.get(start) : undefined
  while (cur && !leaf.has(String(cur.id))) {
    leaf.add(String(cur.id))
    const p = cur.parentId
    cur = p ? byId.get(String(p)) : undefined
  }
  return leaf
}

export function collectSupersededTexts(sm: {
  getEntries?: () => unknown[]
  getLeafId?: () => string | null
}): { role: string; prefix: string }[] {
  try {
    const entries = (sm.getEntries?.() ?? []) as Record<string, unknown>[]
    if (!entries.length) return []
    const leaf = leafEntryIds(entries, sm.getLeafId?.() ?? null)
    const out: { role: string; prefix: string }[] = []
    for (const e of entries) {
      if (leaf.has(String(e.id))) continue
      const rt = entryRoleText(e)
      if (!rt) continue
      out.push({ role: rt.role, prefix: rt.text.slice(0, 500) })
      if (out.length >= MAX_SUPERSEDED) break
    }
    return out
  } catch {
    return []
  }
}
