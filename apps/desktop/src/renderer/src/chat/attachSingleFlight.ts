/**
 * One file picker at a time per composer.
 *
 * Two attach clicks in flight both call `session:uploadFiles` for the same draft
 * session: both used to target `sessions/.staging/<id>/uploads/`, the first one's
 * materialisation deleted that tree, and the second `copyFileSync` died with
 * ENOENT → 「文件上传失败」 (issue #21). Main now resolves the destination at copy
 * time, so neither copy dies; what this guard removes is the second *picker* —
 * clicking the paperclip twice opened two stacked native dialogs, and the second
 * one's result was thrown away by the race anyway.
 *
 * Keyed so a slow attach in one session never swallows a click in another.
 */
const inFlight = new Set<string>()

/** The New Task page's draft composer has no session id until its first upload
 *  resolves, so it keys on the page instead. */
export const DRAFT_ATTACH_KEY = 'new-task-draft'

export function isAttachInFlight(key: string): boolean {
  return inFlight.has(key)
}

/**
 * Run `fn` unless an attach for `key` is already running; returns undefined when
 * this call was swallowed. The lock is released even when `fn` throws — a stuck
 * lock would leave the paperclip dead for the rest of the session.
 */
export async function withAttachLock<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (inFlight.has(key)) return undefined
  inFlight.add(key)
  try {
    return await fn()
  } finally {
    inFlight.delete(key)
  }
}
