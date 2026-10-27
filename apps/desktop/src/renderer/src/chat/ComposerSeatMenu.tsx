import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Button, Popover } from 'antd'
import { CloseOutlined, PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { getSlotCore, HostSlotOutlet, useSlotEntries } from '../slots/SlotHost'
import { composerSeatFace } from './composerSeatIcons'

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
const SEATS = [{ seat: 'conversation.input.left', labelKey: 'composer.seatMenu.seat.left' }] as const

/** The panel's own DOM hook — the outside-click guard matches on this class. */
const PANEL_CLASS = 'ft-composer-seatmenu-panel'

/** True when `node` sits inside the panel itself (`.ft-composer-seatmenu-panel`). */
function isInsidePanel(node: EventTarget | null | undefined): boolean {
  return node instanceof Element && node.closest(`.${PANEL_CLASS}`) !== null
}

type SeatSection = {
  seat: string
  labelKey: string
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

  const sections: SeatSection[] = [
    {
      seat: SEATS[0].seat,
      labelKey: SEATS[0].labelKey,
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
      <div className="ft-composer-seatmenu-head">
        <span className="ft-composer-seatmenu-title">{title}</span>
        <Button
          type="text"
          size="small"
          className="ft-composer-seatmenu-close"
          icon={<CloseOutlined />}
          onClick={() => applyOpen(false)}
          title={t(locale, 'composer.seatMenu.close')}
          aria-label={t(locale, 'composer.seatMenu.close')}
        />
      </div>
      {sections.length === 0 ? (
        <div className="ft-composer-seatmenu-empty">{t(locale, 'composer.seatMenu.empty')}</div>
      ) : (
        <div className="ft-composer-seatmenu-list">
          {sections.map((section) => (
            <div className="ft-composer-seatmenu-section" key={section.seat}>
              <div className="ft-composer-seatmenu-seat-label">{t(locale, section.labelKey)}</div>
              {section.entries.map((entry) => {
                // Plugin face from the SLUG (registrant), never from the id: a pack
                // may register `id: 'mic'` under slug `voice-input`, and the name the
                // user reads must be the plugin's. `options.label` still wins when the
                // pack supplies one — it is the plugin's own name for itself.
                const face = composerSeatFace(entry.slug)
                const name = entry.label ?? face.name ?? entry.id
                return (
                  <div
                    className="ft-composer-seatmenu-row"
                    key={`${section.seat}:${entry.id}`}
                    data-seat={section.seat}
                    data-entry={entry.id}
                  >
                    {/* Host identity chrome. A seat is OCCUPIED as soon as a plugin
                        registers, but the occupant itself may legitimately render
                        nothing, and any session-bound plugin does the same on the
                        hero. Without the glyph + name the row was an anonymous empty
                        30px box (measured on Win11: `row.innerHTML === ''`), so the user
                        could not tell WHICH plugin owned the seat or why tapping it did
                        nothing. Icon + name are plain host chrome, not a proxy button:
                        the action below is still the plugin's own component. */}
                    <span className="ft-composer-seatmenu-row-icon" aria-hidden="true">
                      {face.icon}
                    </span>
                    <span className="ft-composer-seatmenu-row-label" title={name}>
                      {name}
                    </span>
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
