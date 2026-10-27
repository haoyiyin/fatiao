import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Button, Popover } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { pickLocalizedText } from '../i18n/localizedText'
import { getSlotCore, HostSlotOutlet, useSlotEntries } from '../slots/SlotHost'
import { composerSeatIcon } from './composerSeatIcons'

/**
 * Composer `+` seat menu — lists the composer seats that CURRENTLY hold a plugin and
 * renders each occupant's REAL component (not a proxy button), so tapping a plugin
 * row inside the panel runs that plugin's own behaviour (e.g. voice-input's mic
 * starts recording right there).
 *
 * Contract (spec §1, decisions 1 + 9; wave-3 D2 reversed the outside-click rule):
 *   · antd Popover anchored on the `+` button, `trigger="click"`, placement `topLeft`;
 *     the open state lives HERE in local useState and is mirrored out through
 *     `onOpenChange`.
 *   · No panel chrome: no title line, no close button (user decision 2026-10-27) —
 *     the `+` button and Esc / an outside click are the ways out.
 *   · A row is glyph + name + a trailing status (the occupant's own tooltip
 *     when it is not idle); the WHOLE row is the control.
 *   · ONE seat is listed: `conversation.input.left` ("输入框工具条"). Round-2
 *     decisions #2/#3 removed the toolbar strip, so the `+` panel is the only place
 *     a left-seat plugin appears; `conversation.input.dock` keeps its own spot above
 *     the composer and must NOT show up here. Seats with no occupant are omitted,
 *     max 3 rows are visible and the rest scrolls (geometry = App.css).
 *   · Closes on: an outside click, the `+` button, its own close button, Esc. The
 *     outside click is stock antd/rc-trigger behaviour: the wave-2 escape hatch that
 *     suppressed rc-trigger's window-mousedown closer is gone (wave-3 D2).
 *   · A click INSIDE the panel must NOT close it: a plugin action started from a row
 *     (voice-input's recording) keeps running while the panel stays open. The
 *     `openChange(false)` handler therefore refuses a close whose event target sits
 *     inside `.ft-composer-seatmenu-panel` (or whose interaction was armed by the
 *     panel's own capture handlers, disarmed on the next task).
 *   · `role="dialog"` + `aria-label` = `composer.seatMenu.title`; every icon-only
 *     button keeps `title` + `aria-label`.
 */

/**
 * The panel's seats, in panel order, with their i18n label key. ONE entry: the
 * toolbar seat (round-2 decisions #2/#3). The other five composer seats are
 * either rendered in place (dock/plan/overlay/bar) or occupied by host chrome
 * (model/right), so listing them here would be a second, redundant entry point.
 */
const SEATS = [{ seat: 'conversation.input.left' }] as const

/**
 * slug → the plugin's own display name, resolved once per app run.
 *
 * The row's name must be the PLUGIN's name (「语音输入」), not its slug. The slot
 * entry carries no name, `pluginsList` does (`name`/`nameEn`, plus a pack's own
 * `locales.json` overlay), so it is read here and folded through the same
 * `pickLocalizedText` the plugins page uses. Fail-open on an IPC error: the caller
 * falls back to the slug, which is still identifiable.
 */
function usePluginNames(locale: string): Record<string, string> {
  const [names, setNames] = useState<Record<string, string>>({})
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const raw = (await window.api.pluginsList()) as {
          ok?: boolean
          value?: { slug?: string; name?: string; nameEn?: string }[]
        }
        const rows = Array.isArray(raw?.value) ? raw.value : []
        const out: Record<string, string> = {}
        for (const row of rows) {
          if (!row?.slug) continue
          const name = pickLocalizedText(locale, row.name, row.nameEn)
          if (name) out[row.slug] = name
        }
        if (alive) setNames(out)
      } catch {
        // keep {}: rows fall back to the slug
      }
    })()
    return () => {
      alive = false
    }
  }, [locale])
  return names
}

/** The panel's own DOM hook — the outside-click guard matches on this class. */
const PANEL_CLASS = 'ft-composer-seatmenu-panel'

/**
 * Press the plugin's own control inside a row.
 *
 * The row is the control the user sees, but the ACTION belongs to the plugin (voice
 * input's mic toggles recording, and a session-bound plugin may render nothing at
 * all). So the row forwards its press to the first pressable element inside its
 * (visually hidden) occupant slot — a real click, not a synthetic callback, so the
 * plugin's own React handler and event plumbing run unchanged.
 */
function runOccupant(row: HTMLElement | null): void {
  const slot = row?.querySelector<HTMLElement>('.ft-composer-seatmenu-row-action')
  const target = slot?.querySelector<HTMLElement>('button, [role="button"], a[href]')
  if (target) target.click()
}

/**
 * Row-end status: mirror the occupant's own tooltip/aria (voice-input already
 * writes "正在录音 / 正在转写…" onto its hidden button). Idle tips equal the
 * plugin name (plus an optional " · shortcut" suffix) and stay blank so the
 * row does not repeat itself.
 */
function OccupantStatus({ name }: { name: string }): JSX.Element {
  const hostRef = useRef<HTMLSpanElement>(null)
  const [text, setText] = useState('')
  useEffect(() => {
    const slot = hostRef.current
      ?.closest('.ft-composer-seatmenu-row')
      ?.querySelector('.ft-composer-seatmenu-row-action')
    if (!slot || typeof MutationObserver === 'undefined') return
    const read = (): void => {
      const btn = slot.querySelector<HTMLElement>('button, [role="button"], a[href]')
      const raw = (btn?.getAttribute('aria-label') || btn?.getAttribute('title') || '').trim()
      const tip = raw.split(' · ')[0].split(/[，,]/)[0].trim()
      const next = tip && tip.toLowerCase() !== name.toLowerCase() ? tip : ''
      setText((prev) => (prev === next ? prev : next))
    }
    read()
    const mo = new MutationObserver(read)
    mo.observe(slot, { subtree: true, childList: true, characterData: true, attributes: true })
    return () => mo.disconnect()
  }, [name])
  return (
    <span ref={hostRef} className="ft-composer-seatmenu-row-status" aria-live="polite">
      {text}
    </span>
  )
}

/** True when `node` sits inside the panel itself (`.ft-composer-seatmenu-panel`). */
function isInsidePanel(node: EventTarget | null | undefined): boolean {
  return node instanceof Element && node.closest(`.${PANEL_CLASS}`) !== null
}

type SeatSection = {
  seat: string
  entries: { id: string; order: number; label?: string; slug: string }[]
}

/**
 * Id → registrant (plugin slug) for one seat.
 *
 * `useSlotEntries` projects only `options.id ?? registrant` as the id, so the slug
 * itself is not in its return value. Reading `core.entriesOfSlot()` here (rather
 * than widening `useSlotEntries`, which lives in a file this change does not own)
 * keeps the two id sources identical: the same `options.id ?? registrant` rule the
 * outlet filters on. The subscription that makes this re-render is `useSlotEntries`
 * above — both read the same `core.subscribe` channel.
 */
function seatSlugs(seat: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of getSlotCore().entriesOfSlot(seat)) {
    out.set(String(e.options.id ?? e.registrant ?? ''), e.registrant ?? '')
  }
  return out
}

export function ComposerSeatMenu({
  locale,
  sessionId,
  onOpenChange,
}: {
  locale: string
  sessionId?: string | null
  /** Mirrors the open state up so the host can hide its inline slot strip. */
  onOpenChange?: (open: boolean) => void
}): JSX.Element {
  // Hooks are called unconditionally, once per seat, in a fixed order — the sections
  // are filtered afterwards, so a seat without occupants renders no section at all.
  const left = useSlotEntries('conversation.input.left')
  const leftSlugs = seatSlugs(SEATS[0].seat)
  const pluginNames = usePluginNames(locale)

  const sections: SeatSection[] = [
    {
      seat: SEATS[0].seat,
      entries: left.map((e) => ({ ...e, slug: leftSlugs.get(e.id) ?? '' })),
    },
  ].filter((section) => section.entries.length > 0)

  const [open, setOpen] = useState(false)
  const openRef = useRef(open)
  openRef.current = open
  /**
   * True for the duration of one interaction that started inside the panel. Armed by
   * the panel's capture handlers (so it is set before any handler inside a row can
   * ask the popover to close) and disarmed on the next task, so it can never swallow a
   * later click that really happened outside.
   */
  const insideRef = useRef(false)
  const markInside = (): void => {
    insideRef.current = true
    window.setTimeout(() => {
      insideRef.current = false
    }, 0)
  }

  const applyOpen = (next: boolean): void => {
    setOpen(next)
    onOpenChange?.(next)
  }

  const title = t(locale, 'composer.seatMenu.title')

  // Esc closes regardless of where the focus sits (the occupant components inside the
  // panel manage their own focus). Capture phase so the panel cannot double-handle it.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      applyOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const content = (
    <div
      className={PANEL_CLASS}
      role="dialog"
      aria-label={title}
      // Arm the inside-interaction flag from the capture phase, i.e. before any handler
      // inside a plugin row can ask the popover to close.
      onMouseDownCapture={markInside}
      onClickCapture={markInside}
    >
      {sections.length === 0 ? (
        <div className="ft-composer-seatmenu-empty">{t(locale, 'composer.seatMenu.empty')}</div>
      ) : (
        <div className="ft-composer-seatmenu-list">
          {sections.map((section) => (
            <div className="ft-composer-seatmenu-section" key={section.seat}>
              {section.entries.map((entry) => {
                // Row = glyph + name, laid out like a sidebar nav item, and the WHOLE
                // row is the control (user decision 2026-10-27) — pressing it runs the
                // plugin. The plugin's own component still renders in the row (that is
                // the behaviour being forwarded to) but is visually hidden; its name
                // comes from `plugins:list`, its glyph from composerSeatIcons.
                const name = entry.label ?? pluginNames[entry.slug] ?? entry.slug ?? entry.id
                return (
                  <div
                    className="ft-composer-seatmenu-row"
                    key={`${section.seat}:${entry.id}`}
                    data-seat={section.seat}
                    data-entry={entry.id}
                    role="button"
                    tabIndex={0}
                    title={name}
                    aria-label={name}
                    onClick={(e) => runOccupant(e.currentTarget)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return
                      e.preventDefault()
                      runOccupant(e.currentTarget)
                    }}
                  >
                    <span className="ft-composer-seatmenu-row-icon" aria-hidden="true">
                      {composerSeatIcon(entry.slug)}
                    </span>
                    <span className="ft-composer-seatmenu-row-label">{name}</span>
                    <OccupantStatus name={name} />
                    <span className="ft-composer-seatmenu-row-action">
                      <HostSlotOutlet
                        name={section.seat}
                        owner={{ sessionId: sessionId ?? undefined, locale }}
                        opts={{ filterId: entry.id }}
                      />
                    </span>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={(next: boolean, e?: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLDivElement>) => {
        if (next) {
          applyOpen(true)
          return
        }
        // A close request that came out of an interaction inside the panel (a plugin
        // row starting/stopping something) must not dismiss it: the plugin keeps
        // running while the panel stays open. Everything else — the outside mousedown
        // rc-trigger reports, the `+` button, the close button, Esc — closes.
        if (insideRef.current || isInsidePanel(e?.target ?? null)) return
        applyOpen(false)
      }}
      trigger="click"
      placement="topLeft"
      arrow={false}
      overlayClassName="ft-composer-seatmenu"
      content={content}
    >
      <Button
        type="text"
        className="ft-composer-toolbar-btn ft-composer-plus"
        icon={<PlusOutlined />}
        onClick={() => {
          if (openRef.current) applyOpen(false)
        }}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
      />
    </Popover>
  )
}
