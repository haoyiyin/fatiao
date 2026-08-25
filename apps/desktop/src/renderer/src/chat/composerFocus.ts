/** Fired when shell wants chat composer caret (new task / delete last / view hop). */
export const FOCUS_COMPOSER_EVENT = 'fatiao:focus-composer'

/** Fired to fill the composer text and focus (static suggestion chip click). */
export const FILL_COMPOSER_EVENT = 'fatiao:fill-composer'

export function requestComposerFocus(): void {
  // Sync dispatch first (listener already mounted), then again after paint.
  window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT))
  window.requestAnimationFrame(() => {
    window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT))
  })
}

export function requestComposerFill(text: string): void {
  window.dispatchEvent(new CustomEvent(FILL_COMPOSER_EVENT, { detail: { text } }))
  requestComposerFocus()
}

/**
 * Retry until the composer owns a live caret.
 * `focus` returns true only when focus really sticks (activeElement + window focused).
 */
export function scheduleComposerFocus(
  focus: () => boolean,
  opts?: { attempts?: number; gapMs?: number },
): () => void {
  const max = opts?.attempts ?? 30
  const gap = opts?.gapMs ?? 50
  let cancelled = false
  let n = 0
  const timers: number[] = []
  let raf = 0

  const tick = () => {
    if (cancelled) return
    if (focus()) return
    n += 1
    if (n >= max) return
    timers.push(window.setTimeout(tick, gap))
  }

  tick()
  raf = window.requestAnimationFrame(() => {
    if (!cancelled) tick()
  })
  timers.push(window.setTimeout(tick, 0))

  // ponytail: dropped the permanent window 'focus' retry that re-ran focus after
  // OS/native dialogs regained focus late — it leaked one listener per call and
  // snapped the caret back on every window focus event. Restore only as a scoped
  // one-shot retry tied to a specific dialog close, never a persistent listener.

  return () => {
    cancelled = true
    window.cancelAnimationFrame(raf)
    for (const id of timers) window.clearTimeout(id)
  }
}
