/** Fired when shell wants chat composer caret (new task / delete last / view hop). */
export const FOCUS_COMPOSER_EVENT = 'fatiao:focus-composer'

/** Fired to fill the composer text and focus (static suggestion chip click). */
export const FILL_COMPOSER_EVENT = 'fatiao:fill-composer'

/**
 * Central suppression gate (W1-A real-machine fix, 2026-10-12).
 *
 * While a session rename Input is open, the composer must not grab focus:
 * a double-click on a session row first fires the row's own clicks, whose
 * requestComposerFocus dispatches start ChatComposer's retry loop
 * (scheduleComposerFocus). The loop keeps ticking (its focus() fails while the
 * view re-renders) and lands focus in the composer AFTER the dblclick mounted
 * the autoFocus rename Input → focus steal → onBlur → silent instant cancel
 * (frame trace: input focused t+199ms, composer stole t+207ms, input closed
 * t+222ms). Gating dispatch sites one-by-one can't stop the already-running
 * retry loop, so the gate lives HERE and every path consults it at fire time.
 */
let suppressed = false

export function setComposerFocusSuppressed(v: boolean): void {
  suppressed = v
}

export function isComposerFocusSuppressed(): boolean {
  return suppressed
}

/**
 * Timestamp of the newest EXPLICIT focus request (0 = none pending).
 * QA-1026 §1: composers used to arm the retry loop unconditionally on mount, so a
 * store dispatch / unrelated remount would grab the caret and collapse the user's
 * selection. Now only an explicit gesture stamps a request, and a mounting composer
 * consumes it exactly once.
 */
let lastRequestAt = 0
/** How long an un-consumed explicit request still counts as "the user just asked". */
export const COMPOSER_FOCUS_REQUEST_TTL_MS = 2000

/** Was a focus request fired recently and not yet consumed by a mounted composer? */
export function composerFocusRequestedRecently(now: number = Date.now()): boolean {
  return lastRequestAt !== 0 && now - lastRequestAt <= COMPOSER_FOCUS_REQUEST_TTL_MS
}

/** Consume the pending request (the composer about to arm the retry loop owns it). */
export function clearComposerFocusRequest(): void {
  lastRequestAt = 0
}

/**
 * Ask the (mounted) composer for the caret.
 *
 * A DEFERRED request is refused: a 50/150 ms timer left behind by the sidebar click
 * that asked for the caret must not re-arm the retry loop once the user has pointed
 * somewhere else. Requests made inside the pointerdown/click task itself (age ≤ 30 ms)
 * and requests with no recent outside pointer-down (keyboard shortcut, age > 600 ms)
 * pass through unchanged.
 */
export function requestComposerFocus(): void {
  if (suppressed) return
  ensureComposerGestureListener()
  if (composerFocusRequestIsDeferred()) return // sidebar timer after the user moved on
  lastRequestAt = Date.now() // see lastRequestAt
  window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT))
  window.requestAnimationFrame(() => {
    if (suppressed) return
    if (composerFocusRequestIsDeferred()) return
    window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT))
  })
}

export function requestComposerFill(text: string): void {
  window.dispatchEvent(new CustomEvent(FILL_COMPOSER_EVENT, { detail: { text } }))
  requestComposerFocus()
}

/**
 * Does an incoming composer fill need to be applied?
 *
 * #210: the `+` handlers (plugins / skills / library) fire the fill three times
 * (0/50/150 ms) because the composer only mounts after the view switch — applying
 * every shot would duplicate the template. Empty payloads are never a fill.
 */
export function shouldApplyComposerFill(currentText: string, incoming: string): boolean {
  return incoming !== '' && incoming !== currentText
}

/** What a composer keydown should do: run a native edit command, submit, or escape. */
export type ComposerKeyIntent = 'native' | 'submit' | 'escape'

/**
 * QA-1026 §1 select-all safety. `native` means "do not touch the event": the browser
 * must run its own edit command. That covers Ctrl/Cmd+A and Delete/Backspace — the
 * single-key delete of a FULL selection IS the native command, so intercepting it
 * (preventDefault) is what turned "select all + Delete" into per-character deletes.
 */
export function composerKeyIntent(e: {
  key: string
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}): ComposerKeyIntent {
  // Any modifier chord belongs to the platform (Ctrl/Cmd+A select-all, Cmd+Backspace,
  // Alt+Arrow word-jump, …) — EXCEPT the historical Ctrl/Cmd+Enter submit chord.
  if (e.ctrlKey || e.metaKey) return e.key === 'Enter' && !e.shiftKey ? 'submit' : 'native'
  if (e.altKey) return 'native'
  if (e.key === 'Enter' && !e.shiftKey) return 'submit'
  if (e.key === 'Escape') return 'escape'
  return 'native'
}

/**
 * Does the chip DOM already satisfy a requested chip set?
 *
 * QA-1026 §1: the build effect used to answer this by comparing `getKbIds(root)`
 * with the `kbIds` PROP. ChatComposer passes no `kbIds`, so that prop is always []
 * while the DOM holds real chips — the arrays never matched, every unrelated parent
 * render re-ran rebuildDom() → placeCaretEnd(), silently dropping DOM-only chips and
 * the user's selection. The question must be asked against DOM-derived truth:
 * "is every REQUESTED chip already mounted?" — unrelated DOM chips are not a
 * mismatch, they are the user's own content.
 */
export function composerChipsSatisfied(
  requestedIds: readonly string[],
  domIds: readonly string[],
  requestedAttachmentIds: readonly string[] = [],
  domAttachmentIds: readonly string[] = [],
): boolean {
  const has = (list: readonly string[], id: string): boolean => list.includes(id)
  return (
    requestedIds.every((id) => has(domIds, id)) &&
    requestedAttachmentIds.every((id) => has(domAttachmentIds, id))
  )
}

/** Any editable region a caret can live in (the composer is a contenteditable chip input). */
const EDITABLE_SELECTOR = '[contenteditable=""], [contenteditable="true"], textarea'
/** The composer shell (second "inside the composer" test, for non-editable parts). */
const COMPOSER_SHELL_SELECTOR = '.ft-composer'

// ── pointer-gesture epoch (QA-1026 §2) ──────────────────────────────────────────
//
// Measured bug (user, verbatim): 「聊天页面焦点偶发锁死在输入框的问题」 — focus is
// occasionally yanked back into the composer although the user clicked elsewhere.
// `scheduleComposerFocus` retries for up to 30 × 50 ms = 1.5 s and nothing in it knew
// that the user pointed away in the meantime, so a late tick could focus() the
// composer AFTER their click: the caret jumped back and a click-to-select inside a
// message was destroyed. The same is true for the 50/150 ms `requestComposerFocus()`
// timers LeftSidebar leaves behind after a session-row click — they re-armed the
// loop 150 ms after the click, exactly when the user's NEXT click lands.
//
// One capture-phase `pointerdown` listener records the gesture epoch. Retry loops
// freeze the epoch at arm time and die when the user points outside the composer;
// deferred requests consult the same record and refuse to stamp/dispatch.
let gestureEpoch = 0
let lastPointerDownAt = 0
let lastPointerWasOutsideComposer = false
// Latch half of the epoch: bumped ONLY by an outside pointer-down. `gestureEpoch`
// also moves on clicks INSIDE the composer (f2: those must not abort a loop), so the
// "the user pointed away" test compares this latched counter — once it moves past the
// arm-time value the loop stays dead even if the user later clicks the composer.
let outsidePointerEpoch = 0
let gestureListenerInstalled = false

/** A request newer than this after an outside pointer-down is the click's own task. */
export const COMPOSER_DEFERRED_FOCUS_MIN_MS = 30
/** After this age a request is no longer attributable to the pointer-down (keyboard). */
export const COMPOSER_DEFERRED_FOCUS_WINDOW_MS = 600

function onComposerPointerDown(ev: Event): void {
  noteComposerPointerDown(ev?.target ?? null)
}

/** Register the ONE capture-phase pointerdown listener (idempotent, DOM-guarded). */
export function ensureComposerGestureListener(): void {
  if (gestureListenerInstalled) return
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
  gestureListenerInstalled = true
  document.addEventListener('pointerdown', onComposerPointerDown, true)
}

/**
 * Testable core of the pointerdown listener: record WHERE and WHEN the pointer went
 * down. "Outside" = neither inside an editable (the composer's contenteditable) nor
 * inside the `.ft-composer` shell.
 *
 * The epoch is bumped for EVERY pointer-down (inside or outside) — inside clicks only
 * move the epoch, they never abort a running loop (`lastPointerWasOutsideComposer`).
 */
export function noteComposerPointerDown(target: unknown, now: number = Date.now()): void {
  gestureEpoch += 1
  lastPointerDownAt = now
  lastPointerWasOutsideComposer = !pointerTargetInsideComposer(target)
  if (lastPointerWasOutsideComposer) outsidePointerEpoch += 1
}

/**
 * Is this focus request just a deferred timer firing after the user moved on?
 * True only for an OUTSIDE pointer-down 30..600 ms ago: age ≤ 30 ms is the click's
 * own pointerdown→click task (the session-row gesture), age > 600 ms is unrelated
 * (keyboard shortcut, programmatic request).
 */
function composerFocusRequestIsDeferred(now: number = Date.now()): boolean {
  if (!lastPointerWasOutsideComposer || lastPointerDownAt === 0) return false
  const age = now - lastPointerDownAt
  return age > COMPOSER_DEFERRED_FOCUS_MIN_MS && age <= COMPOSER_DEFERRED_FOCUS_WINDOW_MS
}

/** Test-only: clear the gesture state so a plain-node selfcheck can run cases isolated. */
export function __resetComposerGestureForTest(): void {
  gestureEpoch = 0
  lastPointerDownAt = 0
  lastPointerWasOutsideComposer = false
  outsidePointerEpoch = 0
  if (
    gestureListenerInstalled &&
    typeof document !== 'undefined' &&
    typeof document.removeEventListener === 'function'
  ) {
    document.removeEventListener('pointerdown', onComposerPointerDown, true)
  }
  gestureListenerInstalled = false
}

export interface ComposerRangeLike {
  commonAncestorContainer: Node
}

export interface ComposerSelectionLike {
  rangeCount: number
  isCollapsed: boolean
  getRangeAt: (index: number) => ComposerRangeLike
}

/** Structural subset of a DOM node (DOM-free testable). */
export interface ComposerNodeLike {
  nodeType?: number
  parentNode?: unknown
  isConnected?: boolean
  closest?: (selector: string) => unknown
}

/** Structural subset of an Element used as the composer root. */
export interface ComposerRootLike {
  contains: (node: Node) => boolean
}

/** The editable ancestor of `node`, or null. A DETACHED editable (= a composer that
 *  just unmounted on a session switch) is not one: its selection no longer belongs to
 *  any visible caret, so it must never block a fresh focus request. */
function composerEditableFor(node: unknown): ComposerNodeLike | null {
  const editable = closestFrom(node, EDITABLE_SELECTOR)
  // Real DOM: closest() resolves on detached nodes too — only isConnected tells you
  // whether the editable is still attached to the visible document.
  return editable && editable.isConnected !== false ? editable : null
}

/** Walk up from a node (or a text node) to the nearest element that can `closest()`. */
function closestFrom(node: unknown, selector: string): ComposerNodeLike | null {
  let el = node as ComposerNodeLike | null
  if (!el) return null
  if (el.nodeType === 3) el = (el.parentNode ?? null) as ComposerNodeLike | null
  let hops = 0
  while (el && typeof el.closest !== 'function' && hops < 32) {
    el = (el.parentNode ?? null) as ComposerNodeLike | null
    hops += 1
  }
  if (!el || typeof el.closest !== 'function') return null
  let hit: ComposerNodeLike | null = null
  try {
    hit = (el.closest(selector) as ComposerNodeLike | null) ?? null
  } catch {
    return null
  }
  return hit && hit.isConnected !== false ? hit : null
}

/** The composer shell element (`.ft-composer`), or null. */
function composerShellFor(node: unknown): ComposerNodeLike | null {
  return closestFrom(node, COMPOSER_SHELL_SELECTOR)
}

/** Is a pointer-down target the composer itself (its editable or its shell)? */
function pointerTargetInsideComposer(target: unknown): boolean {
  return composerEditableFor(target) !== null || composerShellFor(target) !== null
}

/**
 * Is the user mid-selection inside an editable (composer) right now?
 *
 * QA-1026 §1: focus requests are NOT one-shot — `requestComposerFocus()` dispatches
 * twice (sync + rAF), `LeftSidebar.focusComposerSoon()` adds 0/50/150 ms timers and
 * `scheduleComposerFocus` retries up to 30×50 ms. Any one of those landing between
 * Ctrl+A and Delete collapses the selection and turns a one-shot delete into a
 * per-character delete. A tick must therefore be a no-op while a live selection
 * exists — the user's own gesture re-arms focus when they are done.
 *
 * A selection inside a DETACHED editable (the composer that just unmounted on a
 * session switch) does not count, or a switch would be unable to focus the new one.
 */
export function composerHoldsLiveSelection(
  win?: { getSelection?: () => ComposerSelectionLike | null } | null,
): boolean {
  const w = win ?? (typeof window === 'undefined' ? null : (window as unknown as { getSelection?: () => ComposerSelectionLike | null }))
  const sel = w?.getSelection ? w.getSelection() : null
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false
  let range: ComposerRangeLike | null = null
  try {
    range = sel.getRangeAt(0)
  } catch {
    return false
  }
  if (!range) return false
  return composerEditableFor(range.commonAncestorContainer) !== null
}

/**
 * Must a focus request leave the current range untouched?
 *
 * True when the composer already holds either
 *   • a live NON-COLLAPSED selection inside the root (the user selected text —
 *     `placeCaretEnd()` would collapse it, the measured "全选后删除逐字删除" bug), or
 *   • a collapsed caret the composer itself already owns (the user just clicked /
 *     arrow-keyed inside; yanking it to the end loses their place, which is what a
 *     pending timer-driven request must never do).
 * Anything else (no selection, or the selection lives outside the root) may be
 * replaced with the end-of-content caret.
 */
export function shouldKeepComposerRange(
  root: ComposerRootLike | null | undefined,
  sel: ComposerSelectionLike | null | undefined,
  activeElement: unknown,
): boolean {
  if (!root || !sel || sel.rangeCount === 0) return false
  let range: ComposerRangeLike | null = null
  try {
    range = sel.getRangeAt(0)
  } catch {
    return false
  }
  const node = range?.commonAncestorContainer
  if (!node) return false
  let inside = false
  try {
    inside = root.contains(node)
  } catch {
    inside = false
  }
  if (!inside) return false
  if (!sel.isCollapsed) return true
  return activeElement === root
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

  ensureComposerGestureListener()
  // QA-1026 §2: freeze the gesture epoch at ARM time. If the user points somewhere
  // outside the composer from here on, this loop is stale — a tick landing after
  // their click is exactly the «焦点锁死» caret jump / destroyed text selection.
  const epoch = gestureEpoch
  const armOutsideEpoch = outsidePointerEpoch
  const gestureMovedOn = () => gestureEpoch !== epoch && outsidePointerEpoch !== armOutsideEpoch

  const tick = () => {
    if (cancelled) return
    if (suppressed) return // a rename Input owns focus — see setComposerFocusSuppressed
    if (gestureMovedOn()) return // the user pointed elsewhere — never steal it back
    // QA-1026 §1: never move a caret/selection the user owns right now. Stop the
    // loop instead of retrying — a later explicit gesture re-arms it.
    if (composerHoldsLiveSelection()) return
    if (focus()) return
    n += 1
    if (n >= max) return
    timers.push(window.setTimeout(tick, gap))
  }

  // The same guard gates the follow-up schedules: a request fired while the user
  // holds a selection (or has moved the pointer away) must not arm a single further
  // tick (they would each re-run this check, but they would also keep the loop alive
  // past the gesture).
  const blocked = () => cancelled || suppressed || gestureMovedOn() || composerHoldsLiveSelection()

  tick()
  if (!blocked()) {
    raf = window.requestAnimationFrame(() => {
      if (!cancelled && !gestureMovedOn()) tick()
    })
    timers.push(window.setTimeout(tick, 0))
  }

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
