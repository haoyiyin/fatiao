// ThinkingLevelPicker — the global seven-level thinking selector beside ModelPicker
// (issue #84).
//
// Design notes:
//   * One global level (`minimal|low|medium|high|xhigh|max|ultra`) shared by every
//     mounted composer via a module-level store + subscriber set, so ChatComposer
//     and NewTaskPage always show the same value and update each other at once.
//   * Reads through `window.api?.modelAuthGetThinkingLevel?.() ??
//     window.api?.getThinkingLevel?.()` (default `medium`) and writes through
//     `modelAuthSetThinkingLevel` / `setThinkingLevel` with `{ level }`.
//     Writes are optimistic and revert if the host refuses them.
//   * The trigger is a compact toolbar button matching the composer model selector.
//     Its menu is PORTALED to <body> and positioned with placePopupHorizontally +
//     vertical flip so it stays inside narrow windows and is never clipped by the
//     composer card.
//   * Keyboard handling (ArrowUp/ArrowDown/Home/End/Enter/Space/Escape) lives on the
//     trigger and menu elements themselves. No `document` keydown listener is added
//     (Escape ownership is strictly counted by overlayEscape.selfcheck.mjs).
//   * Outside-click dismissal uses a `mousedown` listener registered only while the
//     menu is open, mirroring ModelPicker.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'
import { BrainIcon } from './BrainIcon'
import { placePopupHorizontally } from './popupGeometry'
import {
  DEFAULT_THINKING_UI_LEVEL,
  isLevelMenuNode,
  levelMenuKey,
  normalizeThinkingUiLevel,
  THINKING_LEVEL_CONTROL_LABEL_KEY,
  THINKING_UI_LEVELS,
  thinkingLevelLabelKey,
  thinkingLevelWriteAccepted,
  type ThinkingUiLevel,
} from './thinkingLevelPickerModel'

// ── shared global store ───────────────────────────────────────────────────────
// One module-level level + subscriber set keeps every mounted composer in sync
// without prop-drilling, and makes the bridge read happen once per app session.
let globalLevel: ThinkingUiLevel = DEFAULT_THINKING_UI_LEVEL
let loadStarted = false
const subscribers = new Set<() => void>()

function emit(): void {
  for (const fn of Array.from(subscribers)) fn()
}

function commitLevel(next: ThinkingUiLevel): void {
  if (globalLevel === next) return
  globalLevel = next
  emit()
}

type GlobalThinkingApi = {
  modelAuthGetThinkingLevel?: () => Promise<unknown>
  getThinkingLevel?: () => Promise<unknown>
  modelAuthSetThinkingLevel?: (input: { level: string }) => Promise<unknown>
  setThinkingLevel?: (input: { level: string }) => Promise<unknown>
}

function readGlobalThinkingLevel(): Promise<unknown> {
  try {
    const api = window.api as unknown as GlobalThinkingApi | undefined
    return (
      api?.modelAuthGetThinkingLevel?.() ??
      api?.getThinkingLevel?.() ??
      Promise.resolve(DEFAULT_THINKING_UI_LEVEL)
    )
  } catch {
    return Promise.resolve(DEFAULT_THINKING_UI_LEVEL)
  }
}

function writeGlobalThinkingLevel(level: ThinkingUiLevel): Promise<unknown> {
  try {
    const api = window.api as unknown as GlobalThinkingApi | undefined
    return (
      api?.modelAuthSetThinkingLevel?.({ level }) ??
      api?.setThinkingLevel?.({ level }) ??
      Promise.resolve({ ok: false })
    )
  } catch {
    return Promise.resolve({ ok: false })
  }
}

/** Read the persisted global level once. Missing bridge/failure -> default. */
function loadGlobalThinkingLevel(): void {
  if (loadStarted) return
  loadStarted = true
  void readGlobalThinkingLevel()
    .then((raw) => {
      commitLevel(normalizeThinkingUiLevel(raw))
    })
    .catch(() => {
      commitLevel(DEFAULT_THINKING_UI_LEVEL)
    })
}

/** Persist the next global level: optimistic update, revert on host refusal. */
async function saveGlobalThinkingLevel(next: ThinkingUiLevel): Promise<boolean> {
  const previous = globalLevel
  commitLevel(next)
  let result: unknown
  try {
    result = await writeGlobalThinkingLevel(next)
  } catch {
    result = { ok: false }
  }
  if (thinkingLevelWriteAccepted(result)) return true
  if (globalLevel === next) commitLevel(previous)
  return false
}

export type UseGlobalThinkingLevel = {
  level: ThinkingUiLevel
  setLevel: (next: ThinkingUiLevel) => Promise<boolean>
}

export function useGlobalThinkingLevel(): UseGlobalThinkingLevel {
  const [snapshot, setSnapshot] = useState<ThinkingUiLevel>(globalLevel)

  useEffect(() => {
    const sync = (): void => setSnapshot(globalLevel)
    subscribers.add(sync)
    loadGlobalThinkingLevel()
    // The read may have settled between render and subscription.
    sync()
    return () => {
      subscribers.delete(sync)
    }
  }, [])

  const setLevel = useCallback((next: ThinkingUiLevel) => saveGlobalThinkingLevel(next), [])

  return { level: snapshot, setLevel }
}

export type ThinkingLevelPickerProps = {
  locale: AppLocale
  /** Optional roving tab stop (kept for callers that manage a tab sequence). */
  triggerTabIndex?: number
}

export function ThinkingLevelPicker({
  locale,
  triggerTabIndex = 0,
}: ThinkingLevelPickerProps): JSX.Element {
  const { level: current, setLevel } = useGlobalThinkingLevel()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({})
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const controlLabel = t(locale, THINKING_LEVEL_CONTROL_LABEL_KEY)
  const currentLabel = t(locale, thinkingLevelLabelKey(current))
  const items = useMemo(
    () =>
      THINKING_UI_LEVELS.map((level) => ({
        level,
        label: t(locale, thinkingLevelLabelKey(level)),
        id: `ft-thinking-level-option-${level}`,
      })),
    [locale],
  )

  useEffect(() => {
    if (open) setActiveIndex(Math.max(0, THINKING_UI_LEVELS.indexOf(current)))
  }, [current, open])

  // Dismiss on a press anywhere outside the trigger and the PORTALED menu.
  useEffect(() => {
    if (!open) return
    const onDocMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      const trigger = triggerRef.current
      const menu = menuRef.current
      if (target && ((trigger && trigger.contains(target)) || (menu && menu.contains(target)))) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [open])

  // Placement: portal to <body>, fixed coordinates from the trigger rect, clamped
  // horizontally and flipped vertically when there is not enough room below.
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const trigger = triggerRef.current
      const menu = menuRef.current
      if (!trigger) return
      const r = trigger.getBoundingClientRect()
      const h = menu?.offsetHeight || 196
      const below = window.innerHeight - r.bottom - 6
      const above = r.top - 6
      const flip = h > below && above > below
      const { left, width, minWidth } = placePopupHorizontally({
        triggerLeft: r.left,
        triggerRight: r.right,
        width: menu?.offsetWidth || 0,
        viewportWidth: window.innerWidth,
        align: 'right',
        fallbackWidth: 120,
        minWidth: 112,
      })
      setMenuStyle({
        position: 'fixed',
        insetInlineEnd: 'auto',
        right: 'auto',
        left: `${left}px`,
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
  }, [open])

  const pick = useCallback(
    (level: ThinkingUiLevel) => {
      setOpen(false)
      triggerRef.current?.focus()
      void setLevel(level)
    },
    [setLevel],
  )

  const openMenu = useCallback(
    (preferred?: ThinkingUiLevel) => {
      const at = THINKING_UI_LEVELS.indexOf(preferred ?? current)
      setActiveIndex(at >= 0 ? at : 0)
      setOpen(true)
    },
    [current],
  )

  const handleMenuKey = useCallback(
    (event: React.KeyboardEvent) => {
      const result = levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)
      if (!result) return
      event.preventDefault()
      if (result.action === 'move') setActiveIndex(result.index)
      else if (result.action === 'select') pick(THINKING_UI_LEVELS[result.index]!)
      else setOpen(false)
    },
    [activeIndex, pick],
  )

  const onTriggerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.nativeEvent?.isComposing || event.keyCode === 229) return
      if (open) {
        if (levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)) {
          event.stopPropagation()
          handleMenuKey(event)
          return
        }
        if (event.key === 'Tab') setOpen(false)
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openMenu(current)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        openMenu(current)
      }
    },
    [activeIndex, current, handleMenuKey, open, openMenu],
  )

  const onMenuKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      event.stopPropagation()
      if (levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)) {
        handleMenuKey(event)
        return
      }
      if (event.key === 'Tab') setOpen(false)
    },
    [activeIndex, handleMenuKey],
  )

  return (
    <div className="ft-thinking-picker">
      <button
        type="button"
        ref={triggerRef}
        data-ft-thinking-picker="1"
        tabIndex={triggerTabIndex}
        className="ft-thinking-picker-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'ft-thinking-picker-menu' : undefined}
        aria-label={`${controlLabel}: ${currentLabel}`}
        title={`${controlLabel}: ${currentLabel}`}
        onClick={() => {
          if (open) {
            setOpen(false)
            return
          }
          openMenu(current)
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="ft-thinking-picker-icon" aria-hidden="true">
          <BrainIcon />
        </span>
        <span className="ft-thinking-picker-value">{currentLabel}</span>
      </button>
      {open
        ? createPortal(
            <div
              id="ft-thinking-picker-menu"
              role="menu"
              ref={menuRef}
              style={menuStyle}
              className="ft-thinking-level-menu"
              aria-label={controlLabel}
              data-thinking-level-menu="global"
              data-ft-thinking-menu="1"
              aria-activedescendant={items[activeIndex]?.id}
              onKeyDown={onMenuKeyDown}
            >
              {items.map((item, index) => {
                const checked = item.level === current
                return (
                  <button
                    key={item.level}
                    id={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    data-ft-thinking-option={item.level}
                    tabIndex={-1}
                    className={
                      'ft-thinking-level-item' +
                      (index === activeIndex ? ' ft-thinking-level-item-active' : '') +
                      (checked ? ' ft-thinking-level-item-current' : '')
                    }
                    onClick={() => pick(item.level)}
                  >
                    <span className="ft-thinking-level-item-label">{item.label}</span>
                    {checked ? (
                      <span className="ft-thinking-level-item-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}

/** True when a node belongs to the thinking picker/menu (used by popup dismissal). */
export function isThinkingPickerNode(node: unknown): boolean {
  return isLevelMenuNode(node)
}
