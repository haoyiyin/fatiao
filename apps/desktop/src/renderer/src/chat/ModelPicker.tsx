// ModelPicker — the composer's model dropdown shell (issue #238 correction).
//
// WHY THIS IS NOT AN antd `Select` ANY MORE
// ─────────────────────────────────────────
// The user-confirmed contract is that every row of the model dropdown carries an
// interactive level control on its right edge: click it, the level menu for THAT
// row opens; the model is NOT selected and the model dropdown does NOT close.
// That cannot be built safely on antd's `optionRender`, and this was verified
// against the installed antd 5.29 before replacing anything:
//   · antd/rc-select paints rows inside a virtualized `.rc-virtual-list`, listens
//     for mousedown/click on the row and closes the popup on selection, so a nested
//     control has to re-fight rc-select's own handlers on every version bump;
//   · the rows are NOT focusable (`tabindex` is never set on them) and rc-select
//     moves the a11y tree into a visually-hidden `role="listbox"` that carries only
//     the option value, driving navigation through the combobox's
//     `aria-activedescendant`. A nested `<button>` is therefore visible but NOT
//     Tab-reachable — a level control only a mouse can operate fails the
//     keyboard/screen-reader half of the contract;
//   · closing only the inner menu while keeping the outer popup open has to fight
//     rc-trigger's outside-click dismissal, which treats every outside mousedown as
//     a dismiss request.
// So ONLY the model picker is replaced, and only with the same surface: the same
// trigger text and brain prefix, the same `providerId::modelId` option values, the
// same add-model row, the same selection callback. The toolbar slot, the
// `conversation.input.model` takeover and the send button are untouched.
//
// ACCESSIBILITY MODEL (why the per-row control is legitimately interactive here)
//   · the list is a real `role="listbox"`; each model row is a real `role="option"`
//     div with roving `tabIndex`, `aria-selected` and its own key handling — so the
//     option IS focusable, and the level control beside it is a sibling control with
//     its own accessible name rather than a button buried inside a non-interactive
//     option;
//   · Enter/Space on a row selects the model; one Tab (or the level control's own
//     Tab stop) reaches the level button; arrows/Home/End move between rows;
//     Escape closes the list and returns focus to the trigger; Tab out closes it
//     without stealing the Tab back (no focus trap).
//
// SEARCH FIELD (the pinned filter at the top of the dropdown)
// ──────────────────────────────────────────────────────────
// Signing into several OAuth providers turns this list into dozens of rows, so a
// search field is pinned above the scrollable option area:
//   · opening the list focuses the field, so typing filters immediately;
//   · ↑/↓/Enter/Escape/Tab are handled ON the field and drive the same roving
//     `active` row the rows themselves use, so the keyboard path never needs the
//     mouse and focus never has to leave the field to navigate;
//   · the field's trailing button slot is stateful: a muted magnifier while the
//     query is empty (a click puts the caret back in the field), the clear button
//     while it is not (`mousedown` is prevented so the popup is not dismissed, and
//     clearing puts focus back in the field);
//   · the add-model row always survives filtering (`filterModelPickerOptions`), so
//     "no matching models" never also hides the way to Settings → Model.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CloseOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'
import { ModelVendorIcon } from './ModelVendorIcon'
import { isAddModelValue } from './composerModelOptions'
import { extractModelPickerProviders, filterModelPickerOptions } from './modelPickerSearch'
import { placePopupHorizontally } from './popupGeometry'

export type ModelPickerOption = {
  /** The model's `providerId::modelId`, or the add-model sentinel. */
  value: string
  label: string
  /** Provider identity used by the #86 provider filter. */
  providerId?: string
  /** Provider display name used by the #86 provider filter. */
  providerLabel?: string
  badge?: { text: string; tone: 'discount' | 'free' }
}

export type ModelPickerProps = {
  /** Current `providerId::modelId` (or the sentinel / undefined when unset). */
  value?: string
  options: readonly ModelPickerOption[]
  /** Copy shown in the trigger when no row is selected. */
  placeholder: string
  /**
   * Called with a model row's `providerId::modelId`, or with the add-model
   * sentinel. Never called from a row's trailing control.
   */
  onChange: (value: string) => void
  /** Locale used to localize the #86 provider filter chrome. */
  locale: AppLocale
  /** Accessible name of the listbox ("模型" / "Model"). */
  listLabel: string
  /** Placeholder + accessible name of the search field. */
  searchPlaceholder?: string
  /** Copy painted when a query matched no model row. */
  noMatchText?: string
  /** Accessible name (and title) of the field's clear button. */
  clearSearchLabel?: string
  /** Extra class on the control box — the composer sticks `.ft-composer-model` on it. */
  className?: string
  /** Called when the dropdown opens (used to refresh the live FatiaoAI catalogue). */
  onOpen?: () => void
}

/** Row index sentinel for "nothing active yet". */
const NONE = -1

/**
 * Remove empty parentheses left by missing provider/model metadata, e.g.
 * `Provider / Model ()` → `Provider / Model` (ASCII or full-width parens).
 * Used at the picker edge so both composers (ChatComposer / NewTaskPage) get
 * the same clean label/placeholder without duplicating display logic.
 */
export function stripEmptyParentheses(text: string | null | undefined): string {
  if (typeof text !== 'string') return ''
  let out = text
  for (let i = 0; i < 8; i++) {
    const next = out.replace(/\s*\(\s*\)/g, '').replace(/\s*（\s*）/g, '')
    if (next === out) break
    out = next
  }
  return out.trim()
}

type PickerBadge = { text: string; tone: 'discount' | 'free' }
type PickerOptionLike = { label: string; value: string; badge?: PickerBadge }

function normalizePickerOption<T extends PickerOptionLike>(option: T): T {
  const cleanLabel = stripEmptyParentheses(option.label)
  const label = cleanLabel || option.value
  const badgeText = option.badge ? stripEmptyParentheses(option.badge.text) : ''
  const badge = option.badge && badgeText ? { ...option.badge, text: badgeText } : undefined
  if (label === option.label && badge === option.badge) return option
  const next = { ...option, label } as T
  if (badge) next.badge = badge
  else delete next.badge
  return next
}

/**
 * The model dropdown. The parent owns `value`; this component owns only which row
 * is focused and whether the list is open.
 */
export function ModelPicker({
  value,
  options,
  placeholder,
  onChange,
  locale,
  listLabel,
  searchPlaceholder = 'Search models…',
  noMatchText = 'No matching models',
  clearSearchLabel = 'Clear search',
  className,
  onOpen,
}: ModelPickerProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(NONE)
  const [query, setQuery] = useState('')
  const [selectedProvider, setSelectedProvider] = useState('')
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Array<HTMLDivElement | null>>([])
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  /**
   * Which element owns the keyboard: the search field (typing filters) or a row
   * (arrows/Home/End/Tab walk the rows). The roving-tabindex effect reads this so a
   * keystroke in the field can move `active` WITHOUT pulling focus out of the field.
   */
  const focusModeRef = useRef<'search' | 'row'>('search')
  const listboxId = useId()
  /** Viewport-anchored geometry for the portaled listbox (see the effect below). */
  const [listStyle, setListStyle] = useState<React.CSSProperties>({})

  const selectedIndex = useMemo(
    () => options.findIndex((option) => option.value === value),
    [options, value],
  )
  const selectedRaw = selectedIndex >= 0 ? options[selectedIndex] : undefined
  const selected = selectedRaw ? normalizePickerOption(selectedRaw) : undefined
  const displayPlaceholder = stripEmptyParentheses(placeholder)

  const providers = useMemo(() => extractModelPickerProviders(options), [options])

  // The rows actually painted: the query AND provider filter narrow model rows, the
  // add-model row stays last (and `matchCount` counts models only, so the empty
  // state is honest).
  const {
    options: visibleOptions,
    matchCount,
    hasQuery,
  } = useMemo(() => {
    const filtered = filterModelPickerOptions(options, query, selectedProvider)
    return {
      ...filtered,
      options: filtered.options.map((option) => normalizePickerOption(option)),
    }
  }, [options, query, selectedProvider])

  // If the selected provider disappears from the live options (e.g. signed out),
  // drop the stale filter instead of painting a permanently empty list.
  useEffect(() => {
    if (selectedProvider && !providers.some((p) => p.id === selectedProvider)) {
      setSelectedProvider('')
    }
  }, [providers, selectedProvider])

  const openList = useCallback(() => {
    setQuery('')
    setSelectedProvider('')
    focusModeRef.current = 'search'
    setOpen(true)
    setActive(selectedIndex >= 0 ? selectedIndex : options.length > 0 ? 0 : NONE)
    onOpen?.()
  }, [onOpen, options.length, selectedIndex])

  const closeList = useCallback((returnFocus: boolean) => {
    setQuery('')
    setSelectedProvider('')
    setOpen(false)
    setActive(NONE)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  // Dismiss on a press anywhere outside the picker. The listbox and the level menus
  // are PORTALED to <body> (the composer card clips its children — see the placement
  // effect), so "inside" is a three-way test, not `rootRef.contains`.
  useEffect(() => {
    if (!open) return
    const inside = (node: unknown): boolean =>
      node instanceof Node &&
      ((rootRef.current?.contains(node) ?? false) ||
        (listRef.current?.contains(node) ?? false))
    const onDocMouseDown = (event: MouseEvent): void => {
      if (inside(event.target)) return
      closeList(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [closeList, open])

  // Placement: the listbox is drawn in a portal so the composer card's
  // `overflow: hidden` cannot clip it. Measured: inline, the list was cut at the
  // card edge and every row below the first was unclickable.
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const trigger = triggerRef.current
      if (!trigger) return
      const r = trigger.getBoundingClientRect()
      const wanted = listRef.current?.offsetHeight || 0
      // #240: the list is wider than a flat 240px guess on a narrow window, and the
      // old `window.innerWidth - 240` floor let it paint past the right edge. Place it
      // from its OWN measured width, clamped into the viewport.
      const { left, width, minWidth } = placePopupHorizontally({
        triggerLeft: r.left,
        triggerRight: r.right,
        width: listRef.current?.offsetWidth || 0,
        viewportWidth: window.innerWidth,
        align: 'left',
        // 224 = the `min-width: 14em` floor App.css puts on this list (16px root);
        // 240 is only the guess while the box has not been measured yet.
        fallbackWidth: 240,
        minWidth: 224,
      })
      const below = window.innerHeight - r.bottom - 8
      const above = r.top - 8
      // Filtering shrinks the list, and a shrinking list used to make the popup jump
      // from above the trigger to below it (the flip test flipped back). Measure the
      // box against a floor so the side it opened on is the side it stays on.
      const flip = Math.max(wanted, 220) > below && above > below
      const room = Math.max(120, flip ? above - 4 : below - 4)
      // Both `top` and `bottom` are always written: leaving one undefined would let
      // the class's `top: calc(100% + 4px)` win inside a `position: fixed` box.
      setListStyle({
        position: 'fixed',
        right: 'auto',
        left: `${left}px`,
        // `maxWidth` keeps CSS from claiming a width the geometry did not see, and
        // `minWidth` keeps the class's `14em` floor (which outranks `max-width` in CSS)
        // from re-introducing the overflow on a window narrower than the list.
        minWidth: `${minWidth}px`,
        maxWidth: `${width}px`,
        top: flip ? 'auto' : `${Math.round(r.bottom + 4)}px`,
        bottom: flip ? `${Math.round(window.innerHeight - r.top + 4)}px` : 'auto',
        maxHeight: Math.min(360, Math.max(160, room)),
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

  // Opening the list puts the caret in the search field: typing filters the models
  // immediately, without a second click.
  useEffect(() => {
    if (!open) return
    searchInputRef.current?.focus()
  }, [open])

  // A new query resets the highlight to the first surviving row, but it must NEVER
  // steal focus from the field the user is typing in: only the row mode (set by ↑/↓
  // and by Tab from the field) is allowed to move DOM focus to a row.
  useEffect(() => {
    if (!open) return
    focusModeRef.current = 'search'
    setActive(matchCount > 0 ? 0 : visibleOptions.length > 0 ? 0 : NONE)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, selectedProvider])

  // The live catalogue / logout can shrink `visibleOptions` while the popup is
  // open; keep the roving highlight inside the new bounds so Enter/Tab still act
  // on a real row instead of silently doing nothing.
  useEffect(() => {
    if (!open) return
    setActive((current) => {
      if (visibleOptions.length === 0) return NONE
      if (current >= visibleOptions.length) return visibleOptions.length - 1
      return current
    })
  }, [open, visibleOptions.length])

  // The active row is the only Tab stop in the list, so it must also be the element
  // that actually holds DOM focus while the list is open — but only when the row mode
  // owns the keyboard. The active row is ALWAYS scrolled into view, so ↑/↓ in the
  // search field visibly walks the list while the caret stays in the field.
  useEffect(() => {
    if (!open || active === NONE) return
    rowRefs.current[active]?.scrollIntoView?.({ block: 'nearest' })
    if (focusModeRef.current !== 'row') return
    rowRefs.current[active]?.focus()
  }, [active, open])

  const moveActive = useCallback(
    (next: number) => {
      if (visibleOptions.length === 0) return
      setActive(((next % visibleOptions.length) + visibleOptions.length) % visibleOptions.length)
    },
    [visibleOptions.length],
  )

  const selectAt = useCallback(
    (index: number) => {
      const option = visibleOptions[index]
      if (option === undefined) return
      onChange(option.value)
      closeList(true)
    },
    [closeList, onChange, visibleOptions],
  )

  const onTriggerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      switch (event.key) {
        case 'ArrowDown':
        case 'ArrowUp':
          // Both arrows open the list; the browser default is page scroll.
          event.preventDefault()
          openList()
          return
        case 'Enter':
        case ' ':
          event.preventDefault()
          if (!open) openList()
          return
        case 'Escape':
          if (open) {
            event.preventDefault()
            closeList(true)
          }
          return
        default:
          return
      }
    },
    [closeList, open, openList],
  )

  /**
   * Keys typed in the search field drive the SAME highlight the rows use. Focus stays
   * in the field for ↑/↓/Enter/Escape; only forward Tab hands it to the active row, so
   * one more Tab reaches that row's thinking-level button (#238).
   */
  const onSearchKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      // macOS Chinese IME commits a composition with Enter: that Enter is not a
      // selection, so let the IME consume it instead of picking a model and closing.
      if (event.nativeEvent?.isComposing || event.keyCode === 229) return
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          focusModeRef.current = 'search'
          moveActive(active === NONE ? 0 : active + 1)
          return
        case 'ArrowUp':
          event.preventDefault()
          focusModeRef.current = 'search'
          moveActive(active === NONE ? visibleOptions.length - 1 : active - 1)
          return
        case 'Enter':
          event.preventDefault()
          selectAt(active >= 0 ? active : 0)
          return
        case 'Escape':
          event.preventDefault()
          closeList(true)
          return
        case 'Tab': {
          if (!event.shiftKey && active !== NONE && rowRefs.current[active]) {
            event.preventDefault()
            focusModeRef.current = 'row'
            rowRefs.current[active]?.focus()
          }
          return
        }
        default:
          return
      }
    },
    [active, closeList, moveActive, selectAt, visibleOptions.length],
  )

  const onRowKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>, index: number) => {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          focusModeRef.current = 'row'
          moveActive(index + 1)
          return
        case 'ArrowUp':
          event.preventDefault()
          focusModeRef.current = 'row'
          moveActive(index - 1)
          return
        case 'Home':
          event.preventDefault()
          focusModeRef.current = 'row'
          moveActive(0)
          return
        case 'End':
          event.preventDefault()
          focusModeRef.current = 'row'
          moveActive(visibleOptions.length - 1)
          return
        case 'Enter':
        case ' ':
          event.preventDefault()
          selectAt(index)
          return
        case 'Escape':
          event.preventDefault()
          closeList(true)
          return
        case 'Tab': {
          // Tab must reach the row's level control (#238). Closing the list HERE would
          // unmount the row while the browser is still picking the next focus target,
          // and focus lands on <body> → the next Tab restarts at the sidebar
          // (measured over CDP). So only the forward key is redirected; Shift+Tab
          // really is leaving, and the focus-out handler below closes the list.
          if (!event.shiftKey) {
            const levelButton = rowRefs.current[index]?.querySelector<HTMLElement>('button')
            if (levelButton) {
              event.preventDefault()
              levelButton.focus()
              return
            }
          }
          // Focus leaving the listbox closes it without stealing the Tab back.
          closeList(false)
          return
        }
        default: {
          // Typing while a row holds focus hands the keystroke to the search field
          // instead of dropping it: Backspace or a printable character filters.
          if (
            event.key === 'Backspace' ||
            (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1 && event.key !== ' ')
          ) {
            focusModeRef.current = 'search'
            searchInputRef.current?.focus()
          }
          return
        }
      }
    },
    [closeList, moveActive, selectAt, visibleOptions.length],
  )

  // Stale refs would point at rows of a previous query: resize before painting.
  rowRefs.current.length = visibleOptions.length

  return (
    <div
      className={`ft-model-picker ft-composer-model${className ? ` ${className}` : ''}`}
      ref={rootRef}
      /* Focus leaving the picker for good (Tab past the last level control) closes the
         list — the Tab key itself no longer closes it, because that would unmount the
         row before the browser chose where focus goes. */
      onBlur={(event) => {
        const next = event.relatedTarget
        const inside =
          (rootRef.current && next instanceof Node && rootRef.current.contains(next)) ||
          (listRef.current && next instanceof Node && listRef.current.contains(next))
        if (inside) return
        if (open) closeList(false)
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        className={`ft-model-picker-trigger${selected ? '' : ' ft-model-picker-trigger-empty'}`}
        onClick={() => (open ? closeList(true) : openList())}
        onKeyDown={onTriggerKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        title={selected ? selected.label : displayPlaceholder}
      >
        <span className="ft-model-picker-prefix" aria-hidden="true">
          <ModelVendorIcon
            providerId={selected?.providerId}
            value={selected?.value}
            label={selected?.label}
          />
        </span>
        <span className="ft-model-picker-value">{selected ? selected.label : displayPlaceholder}</span>
        {selected?.badge ? (
          <span
            className={`ft-model-picker-badge ft-model-picker-badge-${selected.badge.tone}`}
            data-ft-model-badge={selected.badge.tone}
          >
            {selected.badge.text}
          </span>
        ) : null}
      </button>
      {open && options.length > 0
        ? createPortal(
            <div
              id={listboxId}
              role="listbox"
              ref={listRef}
              style={listStyle}
              aria-label={listLabel}
              className="ft-model-picker-list ft-composer-model-dropdown"
            >
              {/* Pinned search bar: the list itself no longer scrolls, so this row
                  stays put while `.ft-model-picker-options` scrolls under it. Both
                  handlers stop the press from reaching the row/outside-click logic. */}
              <div
                className="ft-model-picker-search"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
              >
                <div className="ft-model-picker-search-row">
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="ft-model-picker-search-input"
                    data-ft-model-picker-search="1"
                    value={query}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                    onChange={(event) => {
                      focusModeRef.current = 'search'
                      setQuery(event.target.value)
                    }}
                    onKeyDown={onSearchKeyDown}
                  />
                  {/* ONE trailing button slot, two states: a muted magnifier while the
                      query is empty, the clear button while it is not. Clearing ONLY
                      clears the text query and keeps the #86 provider filter intact. */}
                  <button
                    type="button"
                    className="ft-model-picker-search-btn"
                    data-ft-model-picker-clear={query.length > 0 ? '1' : undefined}
                    tabIndex={query.length === 0 ? -1 : 0}
                    aria-hidden={query.length === 0 ? 'true' : undefined}
                    aria-label={query.length > 0 ? clearSearchLabel : undefined}
                    title={query.length > 0 ? clearSearchLabel : undefined}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      focusModeRef.current = 'search'
                      if (query.length > 0) setQuery('')
                      searchInputRef.current?.focus()
                    }}
                  >
                    {query.length === 0 ? <SearchOutlined /> : <CloseOutlined />}
                  </button>
                </div>
                {providers.length > 0 ? (
                  <select
                    className="ft-model-picker-provider-select"
                    data-ft-model-picker-provider-filter="1"
                    aria-label={t(locale, 'composer.model.providerFilterLabel')}
                    value={selectedProvider}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      setSelectedProvider(event.target.value)
                    }}
                  >
                    <option value="">{t(locale, 'composer.model.allProviders')}</option>
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.label}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
              <div
                className="ft-model-picker-options"
                onScroll={(event) => {
                  // A level menu anchored to a row must not float detached once its row
                  // scrolls away: a mousedown outside the level button and its portaled
                  // menu closes it. Dispatch on the OPTIONS COLUMN, never on `document`:
                  // this node sits inside `listRef.current`, so ModelPicker's
                  // `onDocMouseDown` sees `inside(target) === true` and the dropdown stays
                  // open (targeting `document` made `inside()` false and slammed the
                  // picker shut on the very first scroll — including the `scrollIntoView`
                  // that runs when a below-the-fold model is already selected), while it
                  // sits outside every row's level control and portaled level menu, so a
                  // detached level menu still closes.
                  const ev = new MouseEvent('mousedown', { bubbles: true })
                  event.currentTarget.dispatchEvent(ev)
                }}
              >
                {hasQuery && matchCount === 0 ? (
                  <div className="ft-model-picker-empty" data-ft-model-picker-empty="1">
                    {noMatchText}
                  </div>
                ) : null}
                {visibleOptions.map((option, index) => {
                  const addRow = isAddModelValue(option.value)
                  return (
                    <div
                      key={option.value}
                      ref={(node) => {
                        rowRefs.current[index] = node
                      }}
                      role="option"
                      aria-selected={option.value === value}
                      tabIndex={index === active ? 0 : -1}
                      className={`ft-model-picker-row ft-composer-option${
                        index === active ? ' ft-model-picker-row-active' : ''
                      }`}
                      onKeyDown={(event) => onRowKeyDown(event, index)}
                      onClick={() => selectAt(index)}
                      onFocus={() => setActive(index)}
                    >
                      <span className="ft-composer-option-icon" aria-hidden="true">
                        {addRow ? (
                          <PlusOutlined />
                        ) : (
                          <ModelVendorIcon
                            providerId={option.providerId}
                            value={option.value}
                            label={option.label}
                          />
                        )}
                      </span>
                      <span className="ft-composer-option-text">
                        <span className="ft-composer-option-label">{option.label}</span>
                        {option.badge ? (
                          <span
                            className={`ft-model-picker-badge ft-model-picker-badge-${option.badge.tone}`}
                            data-ft-model-badge={option.badge.tone}
                          >
                            {option.badge.text}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
