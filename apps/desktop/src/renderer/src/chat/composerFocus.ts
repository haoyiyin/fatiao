import type { TextAreaRef } from 'antd/es/input/TextArea'
import type { RefObject } from 'react'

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

function nativeEl(ref: RefObject<TextAreaRef | null>): HTMLTextAreaElement | null {
  return ref.current?.resizableTextArea?.textArea ?? null
}

export function focusTextAreaRef(ref: RefObject<TextAreaRef | null>): boolean {
  // Window still blurred after native dialog → focus() no-ops for caret.
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false

  const r = ref.current
  if (!r) return false
  const el = nativeEl(ref)
  if (!el) {
    if (typeof r.focus === 'function') r.focus()
    return false
  }

  try {
    el.focus({ preventScroll: true })
    // Force caret visible after Electron native dialog / button focus recovery.
    const len = el.value.length
    el.setSelectionRange(len, len)
  } catch {
    // ignore
  }
  return document.activeElement === el && (typeof document.hasFocus !== 'function' || document.hasFocus())
}

/**
 * Retry until native textarea owns a live caret.
 * Stops early only when focus really sticks (activeElement + window focused).
 */
export function scheduleComposerFocus(
  ref: RefObject<TextAreaRef | null>,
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
    if (focusTextAreaRef(ref)) return
    n += 1
    if (n >= max) return
    timers.push(window.setTimeout(tick, gap))
  }

  tick()
  raf = window.requestAnimationFrame(() => {
    if (!cancelled) tick()
  })
  timers.push(window.setTimeout(tick, 0))

  // After native confirm / OS dialog, window regains focus late — re-tick then.
  const onWinFocus = () => {
    if (cancelled) return
    tick()
  }
  window.addEventListener('focus', onWinFocus)

  return () => {
    cancelled = true
    window.cancelAnimationFrame(raf)
    for (const id of timers) window.clearTimeout(id)
    window.removeEventListener('focus', onWinFocus)
  }
}
