/**
 * Drop planning for the New Task hero composer.
 *
 * Why this module exists (measured): the hero card in `NewTaskPage.tsx` carried no
 * drag handlers at all — only `ChatComposer.tsx` did — so dropping files on the
 * "new task" screen did nothing and said nothing. The reporter saw a silent
 * no-op. The upload machinery itself was already there (the hero stages through
 * `handleAttachUnlocked`), so the fix reuses it; this module is the pure part:
 * given the dropped files and how many chips the composer already holds, decide
 * what is accepted, what is oversize, and what exceeds the per-message cap.
 *
 * Kept free of React and of `ChatComposer` imports so the rule can be
 * selfchecked with plain node. `collectDroppedFiles` owns the byte/count rule
 * for the session composer, so this delegates to it instead of forking it.
 */
import { collectDroppedFiles, DROP_FILE_BYTES_MAX, type DroppedFile } from './composerDrop'

export type HeroDropPlan = {
  /** Files that fit both the per-file size limit and the remaining chip slots. */
  accepted: DroppedFile[]
  /** Files over the per-file size cap; each one reports its own warning. */
  oversize: DroppedFile[]
  /**
   * true when at least one dropped file was dropped because the composer is full.
   * Combines the batch overflow and the "already full before the drop" case, so
   * the caller can raise the single "attachments are limited" toast the picker
   * path already uses instead of inventing a second message.
   */
  overLimit: boolean
  /** Free chip slots before this drop; 0 means the composer was already full. */
  remaining: number
}

/**
 * Plan one drop. `maxCount` is the composer's attachment cap (passed in by the
 * caller so this file does not import the React component that owns the
 * constant), and `currentCount` is how many chips are already staged.
 */
export function planHeroDrop(
  files: ArrayLike<DroppedFile> | Iterable<DroppedFile> | null | undefined,
  currentCount: number,
  maxCount: number,
): HeroDropPlan {
  const remaining = Math.max(0, maxCount - Math.max(0, currentCount))
  const total = files ? Array.from(files).length : 0
  const dropped = collectDroppedFiles({ files: files ?? [] }, remaining, DROP_FILE_BYTES_MAX)
  return {
    accepted: dropped.accepted,
    oversize: dropped.rejectedOversize,
    // `rejectedCount` already covers the batch overflow; the second term covers a
    // composer that was full before the drop (remaining === 0), where the file
    // count alone would otherwise look acceptable.
    overLimit: dropped.rejectedCount > 0 || (remaining === 0 && total > 0),
    remaining,
  }
}
