// ThinkingLevelPicker — the per-model thinking-level control that lives INSIDE the
// model dropdown rows (issue #238 correction).
//
// Design notes (this replaces an antd Select that used to sit BESIDE the model
// Select, plus a read-only level hint in each row):
//   * There is NO level control beside the model Select any more. The level belongs
//     to the model row (`ChatComposer` / `NewTaskPage` hand `ThinkingLevelRowControl`
//     to the row's trailing slot in `ModelPicker`), so "which level is this model on?"
//     and "change it" are one place, and a level can never be changed without seeing
//     its model.
//   * Every row shows its current level in the CURRENT renderer locale's labels
//     (`t(locale, THINKING_LEVEL_LABEL_KEY[level])`: 低/中/高/极致 in zh,
//     Low/Medium/High/Ultra in en), always — the add-model row included, so the
//     column never has a hole to interpolate. The picker must never paint the
//     frozen Chinese table directly: doing that on an English renderer was the
//     #240 QA follow-up bug.
//   * The level control is a real `<button>` with its own accessible name; it opens a
//     `role="menu"` of four `role="menuitemradio"` items with the current one checked.
//     Clicking it never selects the model and never closes the model dropdown
//     (event isolation is structural here, see `ThinkingLevelRowControl`).
//   * All state lives in this module so every row reads ONE `getThinkingLevels()`
//     payload and updates optimistically, then reverts if the host rejects the write.
//     A write only ever touches the one `(providerId, modelId)` pair it came from.
//   * The preload bridge belongs to another lane. When it is missing the row renders
//     the level as plain text instead of a dead button.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'
import { placePopupHorizontally } from './popupGeometry'
import {
  chosenLevelWrite,
  currentThinkingLevelBridge,
  levelMenuItems,
  levelMenuKey,
  normalizeThinkingLevels,
  parseThinkingLevelKey,
  restoreThinkingLevel,
  storedThinkingLevel,
  THINKING_LEVEL_CONTROL_LABEL_KEY,
  THINKING_LEVEL_LABEL_KEY,
  THINKING_UI_LEVELS,
  thinkingLevelKey,
  thinkingLevelWriteAccepted,
  withThinkingLevel,
  type ThinkingUiLevel,
} from './thinkingLevelPickerModel'

type ThinkingLevelMap = Record<string, ThinkingUiLevel>

// ── shared store ──────────────────────────────────────────────────────────────
// One module-level map + subscriber set keeps every row in sync without
// prop-drilling, and makes the bridge read happen once per app session.
let levels: ThinkingLevelMap = {}
let loadStarted = false
const subscribers = new Set<() => void>()

function emit(): void {
  for (const fn of Array.from(subscribers)) fn()
}

function commitLevels(next: ThinkingLevelMap): void {
  levels = next
  emit()
}

/** Single-open-menu coordination across ALL rows: opening row B closes row A.
 *  Module-level bus (no prop drilling through ModelPicker's trailing slot). */
let activeMenuKey: string | null = null
const menuSubscribers = new Set<() => void>()
function setActiveMenuKey(next: string | null): void {
  if (activeMenuKey === next) return
  activeMenuKey = next
  for (const fn of Array.from(menuSubscribers)) fn()
}
function subscribeActiveMenuKey(fn: () => void): () => void {
  menuSubscribers.add(fn)
  return () => {
    menuSubscribers.delete(fn)
  }
}

/**
 * Read the persisted map once. A missing bridge is not an error — the feature is
 * simply unavailable in that build, and a failed read falls back to "no stored
 * levels", which reads as the `medium` default everywhere.
 */
function loadThinkingLevels(): void {
  if (loadStarted) return
  loadStarted = true
  const bridge = currentThinkingLevelBridge()
  if (!bridge) {
    emit()
    return
  }
  void bridge
    .read()
    .then((raw) => {
      commitLevels(normalizeThinkingLevels(raw))
    })
    .catch(() => {
      commitLevels({})
    })
}

export type UseThinkingLevels = {
  /** Validated `provider::model` → level map. Missing keys mean "default". */
  levels: ThinkingLevelMap
  /** False when this build exposes no thinking-level IPC bridge. */
  available: boolean
  /** Persist one level; resolves false (and reverts) if the host refused it. */
  save: (providerId: string, modelId: string, level: ThinkingUiLevel) => Promise<boolean>
}

export function useThinkingLevels(): UseThinkingLevels {
  const [snapshot, setSnapshot] = useState<ThinkingLevelMap>(levels)
  const available = currentThinkingLevelBridge() !== null

  useEffect(() => {
    const sync = (): void => setSnapshot(levels)
    subscribers.add(sync)
    loadThinkingLevels()
    // The read may have settled between render and subscription.
    sync()
    return () => {
      subscribers.delete(sync)
    }
  }, [])

  const save = useCallback(
    async (providerId: string, modelId: string, level: ThinkingUiLevel): Promise<boolean> => {
      const bridge = currentThinkingLevelBridge()
      if (!bridge) return false
      // Refuse a garbage pick instead of coercing it: a stray value must never
      // overwrite a real choice, and an empty identity must never be written.
      const write = chosenLevelWrite({ providerId, modelId }, level)
      if (!write) return false
      const key = thinkingLevelKey(providerId, modelId)
      const previous = levels[key]
      // Optimistic: the row must show the new level immediately (the IPC is
      // asynchronous), then revert on refusal — and ONLY this key is touched, so a
      // concurrent write for another model survives.
      commitLevels(withThinkingLevel(levels, key, write.level))
      try {
        const result = await bridge.write(write)
        if (thinkingLevelWriteAccepted(result)) return true
      } catch {
        // fall through to the revert
      }
      commitLevels(restoreThinkingLevel(levels, key, previous))
      return false
    },
    [],
  )

  return { levels: snapshot, available, save }
}

export type ThinkingLevelRowControlProps = {
  /** The row's model identity, encoded exactly like the model option value. */
  modelValue: string
  locale: AppLocale
  /** The model label, used as the accessible name prefix of this row's control. */
  modelLabel?: string
  /** Roving tab stop supplied by the owning ModelPicker row (default 0). */
  triggerTabIndex?: number
}

/**
 * The level control for ONE model row: a button showing the current Chinese level
 * and, when open, the four-item menu for that row.
 *
 * Event isolation is structural, not a promise kept by the UI layer:
 *   · every pointer event on the button/menu calls `stopPropagation()`, so the row's
 *     own click handler never sees it → the model can never be selected;
 *   · nothing here calls the model dropdown's close path → opening or closing the
 *     menu cannot close the dropdown;
 *   · the menu only writes THIS row's `(providerId, modelId)`.
 */
export function ThinkingLevelRowControl({
  modelValue,
  locale,
  modelLabel,
  triggerTabIndex = 0,
}: ThinkingLevelRowControlProps): JSX.Element | null {
  const thinking = useThinkingLevels()
  const identity = useMemo(() => parseThinkingLevelKey(modelValue) ?? undefined, [modelValue])
  const [menuOpen, setMenuOpen] = useState(false)
  /** Placement for the portaled menu (see the effect below): never clipped by an
   *  ancestor's `overflow: hidden`, never opened off the bottom of the window. */
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({})
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  // Which item the MENU is on (not the row): needed for keyboard + SR announce.
  const [activeIndex, setActiveIndex] = useState(0)

  const key = identity ? thinkingLevelKey(identity.providerId, identity.modelId) : ''
  const current = storedThinkingLevel(thinking.levels, key)
  const rowMenuKey = key
  const [menuOwnerKey, setMenuOwnerKey] = useState<string | null>(activeMenuKey)
  useEffect(() => {
    const sync = (): void => setMenuOwnerKey(activeMenuKey)
    const unsubscribe = subscribeActiveMenuKey(sync)
    // The owner may have changed between render and subscription.
    sync()
    return unsubscribe
  }, [])
  // Another row took ownership: drop this row's local open flag too, so a later
  // click on this trigger opens the menu again instead of toggling a stale true
  // back to false.
  useEffect(() => {
    if (menuOwnerKey !== rowMenuKey) setMenuOpen(false)
  }, [menuOwnerKey, rowMenuKey])
  useEffect(
    () => () => {
      if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
    },
    [rowMenuKey],
  )
  const effectiveMenuOpen = menuOpen && menuOwnerKey === rowMenuKey

  const items = useMemo(
    () =>
      identity
        ? levelMenuItems(identity.providerId, identity.modelId, current, (level) =>
            t(locale, THINKING_LEVEL_LABEL_KEY[level]),
          )
        : [],
    [current, identity, locale],
  )

  useEffect(() => {
    if (effectiveMenuOpen) setActiveIndex(Math.max(0, THINKING_UI_LEVELS.indexOf(current)))
  }, [current, effectiveMenuOpen])

  // Placement: the menu is PORTALED to <body> and positioned from the button's rect,
  // because the composer card clips its children (`overflow: hidden`) — a menu drawn
  // inside the row was painted up to the card's edge and the rungs below it were
  // UNCLICKABLE (measured: hit-test at the item's centre returned `.ft-hero`). Flip
  // up when the space below is too small, which is the normal case at the bottom of
  // the window.
  useEffect(() => {
    if (!effectiveMenuOpen) return
    const onDocMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      const btn = btnRef.current
      const menu = menuRef.current
      if (target && ((btn && btn.contains(target)) || (menu && menu.contains(target)))) return
      setMenuOpen(false)
      if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [effectiveMenuOpen, rowMenuKey])

  useLayoutEffect(() => {
    if (!effectiveMenuOpen) return
    const place = (): void => {
      const btn = btnRef.current
      const menu = menuRef.current
      if (!btn) return
      const r = btn.getBoundingClientRect()
      // Anchor row scrolled out of the list viewport: close instead of
      // chasing a detached menu across the screen.
      const listEl = btn.closest('.ft-model-picker-options')
      if (listEl) {
        const lr = listEl.getBoundingClientRect()
        if (r.bottom < lr.top || r.top > lr.bottom) {
          setMenuOpen(false)
          if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
          return
        }
      }
      const h = menu?.offsetHeight || 112
      const below = window.innerHeight - r.bottom - 6
      const above = r.top - 6
      const flip = h > below && above > below
      // #240: the menu paints its right edge at the button and used to run off the
      // window when that button sat at the right edge. Its own measured width decides;
      // unmeasured falls back to 96 and the next layout pass re-clamps.
      const { left, width, minWidth } = placePopupHorizontally({
        triggerLeft: r.left,
        triggerRight: r.right,
        width: menu?.offsetWidth || 0,
        viewportWidth: window.innerWidth,
        align: 'right',
        fallbackWidth: 96,
        minWidth: 84,
      })
      // `top` AND `bottom` are always written: an undefined one lets the class's
      // `top: calc(100% + 4px)` win inside the `position: fixed` box.
      setMenuStyle({
        position: 'fixed',
        insetInlineEnd: 'auto',
        right: 'auto',
        left: `${left}px`,
        // `minWidth` is clamped to the viewport too: the class's 84px floor outranks
        // `max-width`, so leaving it alone could overflow a very narrow window.
        minWidth: `${minWidth}px`,
        maxWidth: `${width}px`,
        top: flip ? 'auto' : `${Math.round(r.bottom + 4)}px`,
        bottom: flip ? `${Math.round(window.innerHeight - r.top + 4)}px` : 'auto',
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [effectiveMenuOpen])

  /** Keep an event away from the model listbox. Never `preventDefault`: focus and
   *  selection semantics stay the browser's, only the bubbling stops. */
  const isolate = useCallback((event: React.SyntheticEvent) => {
    event.stopPropagation()
  }, [])

  const pick = useCallback(
    (level: ThinkingUiLevel) => {
      setMenuOpen(false)
      if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
      if (!identity) return
      // The menu commits and unmounts, so the item that held focus disappears. Put
      // focus back on this row's control BEFORE that happens — otherwise focus falls
      // to <body> and the next Tab restarts at the top of the app (measured: the Tab
      // after a keyboard pick landed on the sidebar collapse button).
      btnRef.current?.focus()
      void thinking.save(identity.providerId, identity.modelId, level)
    },
    [identity, thinking],
  )

  /** Menu semantics, shared by the menu itself and by the button that owns focus
   *  while the menu is open (`aria-activedescendant` announces the active item, so
   *  the menu is never a focus target). */
  const handleMenuKey = useCallback(
    (event: React.KeyboardEvent) => {
      const result = levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)
      if (!result) return
      // Only keys the menu actually uses lose their default (arrow scrolling, etc).
      event.preventDefault()
      if (result.action === 'move') setActiveIndex(result.index)
      else if (result.action === 'select') pick(THINKING_UI_LEVELS[result.index]!)
      else {
        setMenuOpen(false)
        if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
      }
    },
    [activeIndex, pick, rowMenuKey],
  )

  const onMenuKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      // The menu owns its keys: the listbox must not move its active row or close.
      event.stopPropagation()
      handleMenuKey(event)
    },
    [handleMenuKey],
  )

  // Nothing to point at (the add-model sentinel, or an unparsable value).
  if (!identity) return null

  const rowKey = thinkingLevelKey(identity.providerId, identity.modelId)
  const label = `${modelLabel ?? identity.modelId} · ${t(locale, THINKING_LEVEL_CONTROL_LABEL_KEY)}`
  // Locale-resolved, never the frozen Chinese table: this one string feeds the
  // trigger, its accessible name/title and the no-bridge static fallback.
  const levelLabel = t(locale, THINKING_LEVEL_LABEL_KEY[current])

  // No host bridge in this build: show the level as text instead of a dead button.
  if (!thinking.available) {
    return (
      <span className="ft-thinking-level ft-thinking-level-static" data-thinking-level-static={rowKey}>
        {levelLabel}
      </span>
    )
  }

  return (
    <span
      className="ft-thinking-level"
      data-thinking-level-control={rowKey}
      onMouseDown={isolate}
      onClick={isolate}
      // Isolation keeps the listbox from acting on this control's keys (row Enter
      // would select the model). Escape is the exception: with the level menu closed
      // it belongs to the model listbox, so a keyboard user can always leave —
      // swallowing it made Escape a dead key on the level control (measured).
      onKeyDown={(event) => {
        if (event.key !== 'Escape') event.stopPropagation()
      }}
    >
      <button
        type="button"
        ref={btnRef}
        tabIndex={triggerTabIndex}
        className="ft-thinking-level-btn"
        aria-haspopup="menu"
        aria-expanded={effectiveMenuOpen}
        aria-label={`${label}: ${levelLabel}`}
        title={`${label}: ${levelLabel}`}
        // A press here must not become the row's press: mousedown is what moves
        // focus and starts a list selection in the browser.
        onMouseDown={isolate}
        onClick={(event) => {
          event.stopPropagation()
          setMenuOpen((open) => !open)
          if (menuOpen) {
            if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
          } else {
            setActiveMenuKey(rowMenuKey)
          }
        }}
        onKeyDown={(event) => {
          if (effectiveMenuOpen) {
            // The BUTTON holds focus while the menu is open, so menu keys land here:
            // without this, ArrowDown only re-opened the menu and Enter toggled it
            // shut without committing (measured over CDP).
            if (levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)) {
              event.stopPropagation()
              handleMenuKey(event)
              return
            }
            // Tab leaves the control: close the menu (the button stays mounted, so
            // the browser's own Tab target still exists) but never the model list.
            if (event.key === 'Tab') {
              setMenuOpen(false)
              if (activeMenuKey === rowMenuKey) setActiveMenuKey(null)
              return
            }
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.stopPropagation()
            event.preventDefault()
            setActiveMenuKey(rowMenuKey)
            setMenuOpen(true)
          }
        }}
      >
        {levelLabel}
      </button>
      {effectiveMenuOpen
        ? createPortal(
            <div
              role="menu"
              ref={menuRef}
              style={menuStyle}
              className="ft-thinking-level-menu"
              aria-label={label}
              data-thinking-level-menu={rowKey}
              aria-activedescendant={items[activeIndex]?.id}
              tabIndex={-1}
              onMouseDown={isolate}
              onClick={isolate}
              onKeyDown={onMenuKeyDown}
            >
              {items.map((item, index) => (
                <button
                  key={item.value}
                  id={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={item.selected}
                  className={
                    'ft-thinking-level-item' +
                    (index === activeIndex ? ' ft-thinking-level-item-active' : '') +
                    (item.current ? ' ft-thinking-level-item-current' : '')
                  }
                  onMouseDown={isolate}
                  onClick={(event) => {
                    event.stopPropagation()
                    pick(item.value)
                  }}
                >
                  <span className="ft-thinking-level-item-label">{item.label}</span>
                  {item.current ? (
                    <span className="ft-thinking-level-item-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </span>
  )
}
