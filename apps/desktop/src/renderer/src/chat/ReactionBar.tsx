/**
 * ReactionBar — iMessage/Tapback-style emoji reactions for a chat bubble.
 *
 * The picker is rendered in a body-level portal with `position: fixed`, not
 * inline: the assistant action row lives inside `.ft-slot-scroll-x`, which has
 * `overflow-y: hidden` and would clip any popup that tried to grow upward.
 *
 * Escape is handled ONLY through React `onKeyDown` on the trigger/picker. Do
 * not add a document keydown listener here — the shell owns the single global
 * Escape handler (see layout/overlayEscape.selfcheck.mjs).
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { SmileOutlined } from '@ant-design/icons'
import { TAPBACK_EMOJIS, type MessageReactions } from '@fatiao/shared'
import { t } from '../i18n/i18n'

const PICKER_GAP_PX = 6
const VIEWPORT_MARGIN_PX = 8
const PICKER_ESTIMATED_WIDTH = TAPBACK_EMOJIS.length * 32 + 8
const PICKER_ESTIMATED_HEIGHT = 38

export interface ReactionAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface ReactionPickerPosition {
  left: number
  top: number
}

/**
 * Place the reaction picker below its anchor by default so the assistant text
 * above stays readable, flipping above only when below would overflow the
 * viewport. Horizontally it stays inside the viewport with an 8px gutter.
 *
 * Pure and exported so `messageReactions.selfcheck.mjs` can pin the geometry
 * without a DOM.
 */
export function computeReactionPickerPosition(
  anchorRect: ReactionAnchorRect,
  pickerSize: { width: number; height: number },
  viewport: { width: number; height: number },
): ReactionPickerPosition {
  const leftMax = Math.max(
    VIEWPORT_MARGIN_PX,
    viewport.width - pickerSize.width - VIEWPORT_MARGIN_PX,
  )
  const left = Math.min(Math.max(anchorRect.left, VIEWPORT_MARGIN_PX), leftMax)
  const below = anchorRect.bottom + PICKER_GAP_PX
  const above = anchorRect.top - pickerSize.height - PICKER_GAP_PX
  const fitsBelow = below + pickerSize.height <= viewport.height - VIEWPORT_MARGIN_PX
  const top = fitsBelow
    ? below
    : above >= VIEWPORT_MARGIN_PX
      ? above
      : Math.max(VIEWPORT_MARGIN_PX, viewport.height - pickerSize.height - VIEWPORT_MARGIN_PX)
  return { left, top }
}

export interface ReactionBadgesProps {
  reactions?: MessageReactions
  locale: string
  /** Clicking the user's own badge retracts that reaction (tapback toggle). */
  onToggleUserReaction?: (emoji: string) => void
}

/**
 * The reaction badges rendered under a bubble. User reactions are interactive
 * (click to remove); agent reactions are a read-only acknowledgement.
 */
export function ReactionBadges({
  reactions,
  locale,
  onToggleUserReaction,
}: ReactionBadgesProps): JSX.Element | null {
  const user = reactions?.user
  const agent = reactions?.agent
  if (!user && !agent) return null

  return (
    <div className="ft-reaction-badges">
      {user ? (
        <button
          type="button"
          className="ft-reaction-badge ft-reaction-badge--user"
          data-reaction-actor="user"
          data-reaction-emoji={user.emoji}
          aria-pressed="true"
          title={t(locale, 'chat.reaction.remove', { emoji: user.emoji })}
          aria-label={t(locale, 'chat.reaction.remove', { emoji: user.emoji })}
          onClick={() => onToggleUserReaction?.(user.emoji)}
        >
          {user.emoji}
        </button>
      ) : null}
      {agent ? (
        <span
          className="ft-reaction-badge ft-reaction-badge--agent"
          data-reaction-actor="agent"
          data-reaction-emoji={agent.emoji}
          title={t(locale, 'chat.reaction.agentReacted', { emoji: agent.emoji })}
          aria-label={t(locale, 'chat.reaction.agentReacted', { emoji: agent.emoji })}
        >
          {agent.emoji}
        </span>
      ) : null}
    </div>
  )
}

export interface ReactionPickerButtonProps {
  activeEmoji?: string
  locale: string
  onSelect: (emoji: string) => void
  onOpenChange?: (open: boolean) => void
  onFocus?: () => void
  onBlur?: (event: FocusEvent<HTMLButtonElement>) => void
}

/**
 * A small smiley action that opens the eight-emoji tapback palette.
 *
 * The palette is portalled to `document.body` and positioned with fixed
 * coordinates, because its trigger sits inside an `overflow-y: hidden`
 * horizontal action strip.
 */
export function ReactionPickerButton({
  activeEmoji,
  locale,
  onSelect,
  onOpenChange,
  onFocus,
  onBlur,
}: ReactionPickerButtonProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<ReactionPickerPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const lastOpenRef = useRef(false)

  useEffect(() => {
    if (lastOpenRef.current === open) return
    lastOpenRef.current = open
    onOpenChange?.(open)
  }, [open, onOpenChange])

  const updatePosition = useCallback((): void => {
    const trigger = triggerRef.current
    if (!trigger || typeof window === 'undefined') return
    const anchorRect = trigger.getBoundingClientRect()
    const pickerRect = pickerRef.current?.getBoundingClientRect()
    const pickerSize = {
      width: pickerRect?.width || PICKER_ESTIMATED_WIDTH,
      height: pickerRect?.height || PICKER_ESTIMATED_HEIGHT,
    }
    setPosition(
      computeReactionPickerPosition(anchorRect, pickerSize, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    )
  }, [])

  // Measure before paint so the portal never flashes at (0, 0).
  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    const raf = requestAnimationFrame(updatePosition)
    return () => cancelAnimationFrame(raf)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onReposition = (): void => updatePosition()
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (triggerRef.current?.contains(target)) return
      if (pickerRef.current?.contains(target)) return
      setOpen(false)
    }
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, updatePosition])

  const closePicker = (): void => setOpen(false)

  const toggleOpen = (): void => setOpen((value) => !value)

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'Escape' || !open) return
    event.stopPropagation()
    closePicker()
    triggerRef.current?.focus()
  }

  const onPickerKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    closePicker()
    triggerRef.current?.focus()
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ft-bubble-action ft-reaction-trigger"
        aria-label={t(locale, 'chat.reaction.add')}
        title={t(locale, 'chat.reaction.add')}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={toggleOpen}
        onKeyDown={onTriggerKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <SmileOutlined />
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={pickerRef}
              className="ft-reaction-picker"
              role="menu"
              aria-label={t(locale, 'chat.reaction.pickerLabel')}
              style={{
                left: position?.left ?? VIEWPORT_MARGIN_PX,
                top: position?.top ?? VIEWPORT_MARGIN_PX,
              }}
              onKeyDown={onPickerKeyDown}
            >
              {TAPBACK_EMOJIS.map((emoji) => {
                const selected = activeEmoji === emoji
                return (
                  <button
                    key={emoji}
                    type="button"
                    role="menuitem"
                    className={
                      selected
                        ? 'ft-reaction-picker-item ft-reaction-picker-item--selected'
                        : 'ft-reaction-picker-item'
                    }
                    data-reaction-choice={emoji}
                    aria-pressed={selected}
                    onClick={() => {
                      closePicker()
                      onSelect(emoji)
                    }}
                  >
                    {emoji}
                  </button>
                )
              })}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
