/**
 * #252 — one avatar renderer for the rail, the group mini-grid, the group chat
 * rows and the bot config header.
 *
 * `BotRecord.avatar` is a free string (`bots/types.ts#BOT_AVATAR_MAX_CHARS`): a
 * data URL / http(s) URL renders as an image, anything else (an emoji, a glyph)
 * renders as text, and an empty field falls back to the bot's initial. Doing
 * this in one place is what keeps the rail and the group grid from disagreeing.
 */
export interface BotAvatarLike {
  id?: string
  name?: string
  avatar?: string
}

const URL_LIKE = /^(?:data:|https?:)/i

export function botInitial(bot: BotAvatarLike | null | undefined): string {
  const name = typeof bot?.name === 'string' ? bot.name.trim() : ''
  const ch = Array.from(name)[0]
  return (ch ?? '?').toUpperCase()
}

export function isImageAvatar(avatar: string | undefined): boolean {
  return typeof avatar === 'string' && URL_LIKE.test(avatar.trim())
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
  return (
    <span className={`ft-bot-avatar ft-bot-avatar--text ${className}`.trim()} style={style} aria-hidden="true">
      {avatar || botInitial(bot)}
    </span>
  )
}

export default BotAvatar
