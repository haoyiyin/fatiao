/**
 * #252 — one avatar renderer for the rail, the group mini-grid, the group chat
 * rows and the bot config header.
 *
 * `BotRecord.avatar` is a free string (`bots/types.ts#BOT_AVATAR_MAX_CHARS`): a
 * data URL / http(s) URL renders as an image, a `preset:<id>` token renders the
 * built-in line-art SVG, anything else (an emoji, a glyph) renders as text, and
 * an empty field falls back to the bot's initial. Doing this in one place is
 * what keeps the rail and the group grid from disagreeing.
 */
export interface BotAvatarLike {
  id?: string
  name?: string
  avatar?: string
}

const URL_LIKE = /^(?:data:|https?:)/i
export const AVATAR_PRESET_PREFIX = 'preset:'

/** One monochrome line-art glyph on a 24×24 grid (`stroke="currentColor"`). */
export interface BotAvatarPreset {
  /** The stored value, i.e. what `bot.avatar` holds. */
  key: string
  /** Draw ops, in order. `circle` carries `cx`/`cy`/`r`. */
  shapes: readonly (
    | { t: 'path'; d: string }
    | { t: 'circle'; cx: number; cy: number; r: number }
  )[]
}

export const BOT_AVATAR_PRESETS: readonly BotAvatarPreset[] = [
  {
    key: `${AVATAR_PRESET_PREFIX}code`,
    shapes: [
      { t: 'path', d: 'M15.5 6.5 20.5 12l-5 5.5' },
      { t: 'path', d: 'M8.5 6.5 3.5 12l5 5.5' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}spark`,
    shapes: [
      { t: 'path', d: 'M11 3.5 12.9 9 18.5 11l-5.6 2-1.9 5.5L9.1 13 3.5 11 9.1 9z' },
      { t: 'path', d: 'M18 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}search`,
    shapes: [
      { t: 'circle', cx: 10.5, cy: 10.5, r: 6.5 },
      { t: 'path', d: 'M15.5 15.5 21 21' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}pen`,
    shapes: [
      { t: 'path', d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7.5 18.5l-4 1 1-4z' },
      { t: 'path', d: 'M13.5 6.5 17 10' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}terminal`,
    shapes: [
      { t: 'path', d: 'M3.5 5.5h17v13h-17z' },
      { t: 'path', d: 'M7 10.5 10 13l-3 2.5' },
      { t: 'path', d: 'M12.5 16h4.5' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}chart`,
    shapes: [
      { t: 'path', d: 'M3.5 20.5h17' },
      { t: 'path', d: 'M7 20.5V12' },
      { t: 'path', d: 'M12 20.5V6' },
      { t: 'path', d: 'M17 20.5V15' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}globe`,
    shapes: [
      { t: 'circle', cx: 12, cy: 12, r: 8.5 },
      { t: 'path', d: 'M3.5 12h17' },
      { t: 'path', d: 'M12 3.5c2.6 2.3 4 5.3 4 8.5s-1.4 6.2-4 8.5c-2.6-2.3-4-5.3-4-8.5s1.4-6.2 4-8.5z' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}shield`,
    shapes: [
      { t: 'path', d: 'M12 3 19.5 6v6c0 5-3.2 8.2-7.5 9.5C7.7 20.2 4.5 17 4.5 12V6z' },
      { t: 'path', d: 'M8.8 12.2 11.2 14.6 15.4 10' },
    ],
  },
]

export function botInitial(bot: BotAvatarLike | null | undefined): string {
  const name = typeof bot?.name === 'string' ? bot.name.trim() : ''
  const ch = Array.from(name)[0]
  return (ch ?? '?').toUpperCase()
}

export function isImageAvatar(avatar: string | undefined): boolean {
  return typeof avatar === 'string' && URL_LIKE.test(avatar.trim())
}

export function isPresetAvatar(avatar: string | undefined): boolean {
  return typeof avatar === 'string' && avatar.trim().startsWith(AVATAR_PRESET_PREFIX)
}

export function avatarPresetOf(avatar: string | undefined): BotAvatarPreset | undefined {
  if (typeof avatar !== 'string') return undefined
  const key = avatar.trim()
  return BOT_AVATAR_PRESETS.find((p) => p.key === key)
}

/** The glyph itself — shared by `BotAvatar` and the picker so they cannot drift. */
export function BotAvatarPresetGlyph({ preset, size }: { preset: BotAvatarPreset; size: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {preset.shapes.map((s, i) =>
        s.t === 'circle' ? (
          <circle key={i} cx={s.cx} cy={s.cy} r={s.r} />
        ) : (
          <path key={i} d={s.d} />
        ),
      )}
    </svg>
  )
}

export function BotAvatar({
  bot,
  size = 28,
  className = '',
}: {
  bot: BotAvatarLike | null | undefined
  size?: number
  className?: string
}): JSX.Element {
  const name = typeof bot?.name === 'string' ? bot.name : ''
  const avatar = typeof bot?.avatar === 'string' ? bot.avatar.trim() : ''
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.45)) }
  if (isImageAvatar(avatar)) {
    return <img className={`ft-bot-avatar ${className}`.trim()} style={style} src={avatar} alt={name} />
  }
  const preset = avatarPresetOf(avatar)
  if (preset) {
    return (
      <span
        className={`ft-bot-avatar ft-bot-avatar--preset ${className}`.trim()}
        style={style}
        aria-hidden="true"
      >
        <BotAvatarPresetGlyph preset={preset} size={size} />
      </span>
    )
  }
  // A `preset:` token with no matching id is not text anyone wants on a 28px
  // tile — fall back to the initial instead of painting `preset:nope`.
  const text = isPresetAvatar(avatar) ? '' : avatar
  return (
    <span className={`ft-bot-avatar ft-bot-avatar--text ${className}`.trim()} style={style} aria-hidden="true">
      {text || botInitial(bot)}
    </span>
  )
}

/**
 * One-click preset strip for the create modal and the config's General tab.
 * Re-clicking the active preset clears it (back to custom / initials). The
 * `aria-label` is the raw preset id on purpose: no i18n key, no drift.
 */
export function BotAvatarPresetPicker({
  value,
  onSelect,
  size = 20,
}: {
  value: string
  onSelect: (next: string) => void
  size?: number
}): JSX.Element {
  const current = value.trim()
  return (
    <div className="ft-avatar-presets" role="group">
      {BOT_AVATAR_PRESETS.map((preset) => {
        const active = current === preset.key
        return (
          <button
            key={preset.key}
            type="button"
            className={`ft-avatar-preset${active ? ' active' : ''}`}
            aria-pressed={active}
            aria-label={preset.key}
            title={preset.key}
            onClick={() => onSelect(active ? '' : preset.key)}
          >
            <BotAvatarPresetGlyph preset={preset} size={size} />
          </button>
        )
      })}
    </div>
  )
}

export default BotAvatar
