import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Button, Popover } from 'antd'
import { AppstoreOutlined, CloseOutlined, PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { HostSlotOutlet, useSlotEntries } from '../slots/SlotHost'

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
 *   · Only seats with occupants are listed (empty seats are omitted), max 3 rows are
 *     visible and the rest scrolls (the geometry itself is App.css / wave 2's job).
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

/** The six composer seats, in panel order, with their i18n label key (spec §4). */
const SEATS = [
  { seat: 'conversation.input.left', labelKey: 'composer.seatMenu.seat.left' },
  { seat: 'conversation.input.model', labelKey: 'composer.seatMenu.seat.model' },
  { seat: 'conversation.input.right', labelKey: 'composer.seatMenu.seat.right' },
  { seat: 'conversation.input.overlay', labelKey: 'composer.seatMenu.seat.overlay' },
  { seat: 'conversation.composer.bar', labelKey: 'composer.seatMenu.seat.bar' },
  { seat: 'conversation.input.dock', labelKey: 'composer.seatMenu.seat.dock' },
] as const

/** The panel's own DOM hook — the outside-click guard matches on this class. */
const PANEL_CLASS = 'ft-composer-seatmenu-panel'

/** True when `node` sits inside the panel itself (`.ft-composer-seatmenu-panel`). */
function isInsidePanel(node: EventTarget | null | undefined): boolean {
  return node instanceof Element && node.closest(`.${PANEL_CLASS}`) !== null
}

type SeatSection = {
  seat: string
  labelKey: string
  entries: { id: string; order: number; label?: string }[]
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
  const model = useSlotEntries('conversation.input.model')
  const right = useSlotEntries('conversation.input.right')
  const overlay = useSlotEntries('conversation.input.overlay')
  const bar = useSlotEntries('conversation.composer.bar')
  const dock = useSlotEntries('conversation.input.dock')

  const sections: SeatSection[] = [
    { seat: SEATS[0].seat, labelKey: SEATS[0].labelKey, entries: left },
    { seat: SEATS[1].seat, labelKey: SEATS[1].labelKey, entries: model },
    { seat: SEATS[2].seat, labelKey: SEATS[2].labelKey, entries: right },
    { seat: SEATS[3].seat, labelKey: SEATS[3].labelKey, entries: overlay },
    { seat: SEATS[4].seat, labelKey: SEATS[4].labelKey, entries: bar },
    { seat: SEATS[5].seat, labelKey: SEATS[5].labelKey, entries: dock },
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
              {section.entries.map((entry) => (
                <div
                  className="ft-composer-seatmenu-row"
                  key={`${section.seat}:${entry.id}`}
                  data-seat={section.seat}
                  data-entry={entry.id}
                >
                  {/* Host identity chrome. A seat is OCCUPIED as soon as a plugin
                      registers, but the occupant itself may legitimately render
                      nothing — todo's dock returns null without a session or
                      without tasks, and any session-bound plugin does the same on
                      the hero. Without this label the row was an anonymous empty
                      30px box (measured on Win11: `row.innerHTML === ''`), so the
                      user could not tell WHICH plugin owned the seat or why
                      tapping it did nothing. The label is plain host chrome, not
                      a proxy button: the occupant below is still the plugin's own
                      component, so tapping it runs the plugin's own behaviour. */}
                  {/* The plugin's own registered label when the pack supplies one
                      (`options.label`), else its slug. This is the plugin NAME, not
                      the seat name above it — the seat says where, this says who. */}
                  <span className="ft-composer-seatmenu-row-icon" aria-hidden="true">
                    <AppstoreOutlined />
                  </span>
                  <span className="ft-composer-seatmenu-row-label" title={entry.label ?? entry.id}>
                    {entry.label ?? entry.id}
                  </span>
                  <div className="ft-composer-seatmenu-row-slot">
                    <HostSlotOutlet
                      name={section.seat}
                      owner={{ sessionId: sessionId ?? undefined, locale }}
                      opts={{ filterId: entry.id }}
                    />
                  </div>
                </div>
              ))}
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
