/**
 * Reusable built-in avatar picker for CreateBotModal and BotConfigView.
 *
 * Defaults to collapsed: the current avatar plus Randomize / Choose (and the
 * optional AI generate action) stay visible, while the 100-avatar grid only
 * mounts after the user explicitly opens it.
 */
import { useState } from 'react'
import { t } from '../i18n/i18n'
import { BotAvatar } from './BotAvatar'
import { BUILTIN_AVATARS, pickRandomBuiltinAvatar } from './builtinAvatars'

export interface BotAvatarPickerProps {
  value: string | undefined
  botName?: string
  botId?: string
  locale: string
  usedAvatars?: readonly (string | undefined)[]
  onChange: (avatarId: string) => void
  onGenerateAvatar?: () => void
}

export function BotAvatarPicker({
  value,
  botName,
  botId,
  locale,
  usedAvatars,
  onChange,
  onGenerateAvatar,
}: BotAvatarPickerProps): JSX.Element {
  const [open, setOpen] = useState(false)

  return (
    <div className="ft-avatar-picker">
      <div className="ft-avatar-picker-bar">
        <span className="ft-avatar-picker-preview">
          <BotAvatar bot={{ id: botId, name: botName, avatar: value }} size={44} />
        </span>
        <div className="ft-avatar-picker-actions">
          <button
            type="button"
            className="ft-avatar-picker-btn"
            onClick={() => onChange(pickRandomBuiltinAvatar(usedAvatars, value))}
          >
            {t(locale, 'bot.avatar.randomize')}
          </button>
          <button
            type="button"
            className="ft-avatar-picker-btn"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? t(locale, 'bot.avatar.collapse') : t(locale, 'bot.avatar.choose')}
          </button>
          {onGenerateAvatar ? (
            <button type="button" className="ft-avatar-picker-btn" onClick={() => onGenerateAvatar()}>
              {t(locale, 'bot.avatar.aiGenerate')}
            </button>
          ) : null}
        </div>
      </div>
      {open ? (
        <div
          className="ft-avatar-picker-grid"
          role="listbox"
          aria-label={t(locale, 'bot.avatar.choose')}
        >
          {BUILTIN_AVATARS.map((item) => {
            const selected = value === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`ft-avatar-picker-item${selected ? ' active' : ''}`}
                data-avatar-id={item.id}
                onClick={() => onChange(item.id)}
              >
                <img src={item.src} alt="" loading="lazy" decoding="async" />
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export default BotAvatarPicker
