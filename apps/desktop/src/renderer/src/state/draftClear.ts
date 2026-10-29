/**
 * QA-1029b wave 3 F — "a submitted draft must not come back after a reload".
 *
 * `send()` clears the composer but `chipInput.clear()` only reaches the draft
 * carriers through the implicit `onTextChange('')`, and the just-sent guard reads
 * `(session, text, revision)` on the NON-empty sent text — so an empty write (or a
 * write-back still holding the pre-clear snapshot) took the normal branch and put
 * the already-sent message back, which a `Page.reload` then restored.
 *
 * Pure + no react, so `state/draftPersist.selfcheck.mjs` can drive the real
 * decision in node. `ChatComposer.stashNow()` is the caller; it sets the record in
 * `send()` and clears it on a new keystroke / attachments / rollback.
 */

export type ClearedDraft = { sessionId: string; revision: number }

/** True when this write-back must NOT become a draft: same session, same revision
 *  that was sent, and the text is either empty or the text that was just sent.
 *  Trimmed on the write side: `send()` submits `trimmed`, while a stale composer
 *  snapshot still holds the raw text with its trailing newline — comparing raw would
 *  let exactly that copy back into the draft row. */
export function draftClearedAfterSend(
  cleared: ClearedDraft | null | undefined,
  sentText: string | undefined,
  write: { sessionId: string; revision: number; text: string },
): boolean {
  if (!cleared) return false
  if (cleared.sessionId !== write.sessionId) return false
  if (cleared.revision !== write.revision) return false
  if (write.text === '') return true
  return !!sentText && write.text.trim() === sentText
}
