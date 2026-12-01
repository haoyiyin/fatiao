/**
 * #252 — the `@bot` mention popover (single-chat composer + new-task page).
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
 */
import { BotAvatar } from './BotAvatar'
import { t } from '../i18n/i18n'
import type { MentionBot } from './mentions'

export function BotMentionPopover({
  open = true,
  candidates,
  activeIndex,
  locale,
  onPick,
}: {
  /** #272 — the composer's picker state (`typed` / `button`) gates every frame. */
  open?: boolean
  candidates: readonly MentionBot[]
  activeIndex: number
  locale: string
  onPick: (bot: MentionBot) => void
}): JSX.Element | null {
  if (!open || candidates.length === 0) return null
  const active = activeIndex >= 0 && activeIndex < candidates.length ? activeIndex : 0
  return (
    <div className="ft-mention-popover" role="listbox" aria-label={t(locale, 'mention.title')}>
      {candidates.map((bot, i) => (
        <div
          key={bot.id}
          className={`ft-mention-row${i === active ? ' active' : ''}`}
          role="option"
          aria-selected={i === active}
          // Keep the caret in the composer: selecting a mention must not blur it.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(bot)}
        >
          <BotAvatar bot={bot} size={20} />
          <span className="ft-mention-name">{bot.name}</span>
        </div>
      ))}
    </div>
  )
}

export default BotMentionPopover
