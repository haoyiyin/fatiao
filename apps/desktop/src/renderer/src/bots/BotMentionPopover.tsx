/**
 * #252 / #276 — the `@bot` mention popover (single-chat composer + new-task page).
 *
 * Rendering only: the KEY handling lives with the text field that owns the caret
 * (`ChatComposer` / `NewTaskPage`), because a popover cannot know where the
 * draft's mention token starts. `role=listbox` + `role=option` + `aria-selected`
 * are what make it announceable; the rows are real click targets with
 * `onMouseDown` prevented so the composer keeps the caret.
 *
 * #272 — `candidates.length === 0` was the ONLY gate, so a caller that handed over
 * an unfiltered list (an empty mention query matches EVERY peer bot) painted the
 * whole bot list above an idle composer with nothing to trigger it. Visibility is
 * now the caller's explicit decision (`open`): the popover never appears by itself.
 *
 * Lane B1 (#284) — anchored via Ant Design `Popover` instead of floating absolute:
 * clicking `@` opens a compact menu anchored to the trigger button. The component
 * supports both controlled mode (with `children`) and legacy fallback (no children).
 */
import { Popover } from 'antd'
import type { ReactNode } from 'react'

import { BotAvatar } from './BotAvatar'
import { t } from '../i18n/i18n'
import type { MentionBot } from './mentions'

export function BotMentionPopover({
  open = true,
  candidates,
  activeIndex,
  locale,
  onPick,
  children,
  onOpenChange,
}: {
  /** #272 — the composer's picker state (`typed` / `button`) gates every frame. */
  open?: boolean
  candidates: readonly MentionBot[]
  activeIndex: number
  locale: string
  onPick: (bot: MentionBot) => void
  /** Lane B1 (#284): when provided, render as controlled Popover child. */
  children?: ReactNode
  /** Lane B1 (#284): optional callback for popover visibility changes. */
  onOpenChange?: (open: boolean) => void
}): JSX.Element | null {
  const active = activeIndex >= 0 && activeIndex < candidates.length ? activeIndex : 0
  const menuContent = (
    <div className="ft-mention-popover-panel" role="listbox" aria-label={t(locale, 'mention.title')}>
      {candidates.length === 0 ? (
        <div className="ft-mention-empty">{t(locale, 'mention.title')}</div>
      ) : (
        candidates.map((bot, i) => (
          <div
            key={bot.id}
            className={`ft-mention-row${i === active ? ' ft-mention-row--active' : ''}`}
            role="option"
            aria-selected={i === active}
            // Keep the caret in the composer: selecting a mention must not blur it.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(bot)}
          >
            <BotAvatar bot={bot} size={18} />
            <span className="ft-mention-name">{bot.name}</span>
          </div>
        ))
      )}
    </div>
  )
  // Lane B1 (#284): controlled Popover when children provided; ALWAYS render children even when closed!
  if (children !== undefined) {
    return (
      <Popover
        open={Boolean(open)}
        onOpenChange={onOpenChange}
        trigger="click"
        placement="topLeft"
        arrow={false}
        overlayClassName="ft-composer-seatmenu ft-mention-popover"
        content={menuContent}
      >
        {children}
      </Popover>
    )
  }
  if (!open || candidates.length === 0) return null
  return menuContent
}

export default BotMentionPopover
