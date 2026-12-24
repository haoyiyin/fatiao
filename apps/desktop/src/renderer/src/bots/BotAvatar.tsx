/**
 * #252 — one avatar renderer for the rail, the group mini-grid, the group chat
 * rows and the bot config header.
 *
 * `BotRecord.avatar` is a free string (`bots/types.ts#BOT_AVATAR_MAX_CHARS`): a
 * data URL / http(s) URL renders as an image, a `preset:<id>` token renders the
 * built-in line-art SVG, anything else (an emoji, a glyph) renders as text, and
 * an empty field falls back to the Fatiao product logo. Doing this in one place
 * is what keeps the rail and the group grid from agreeing.
 */
export interface BotAvatarLike {
  id?: string
  name?: string
  avatar?: string
}

const URL_LIKE = /^(?:data:image\/|https?:)/i
const INLINE_SVG_START = /^\s*<svg(?:\s|>)/i
const INLINE_SVG_END = /<\/svg>\s*$/i
const XML_DECLARATION = /^\s*<\?xml[^>]+\?>/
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
  // #264 — eight more, same 24x24 `currentColor` line-art rules as above.
  {
    key: `${AVATAR_PRESET_PREFIX}bug`,
    shapes: [
      { t: 'circle', cx: 12, cy: 13.5, r: 5 },
      { t: 'path', d: 'M12 8.5v-3M9.2 5.5 7.8 4M14.8 5.5 16.2 4' },
      { t: 'path', d: 'M4 12h4M16 12h4M4.5 18.5l3-2.2M19.5 18.5l-3-2.2' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}bulb`,
    shapes: [
      { t: 'path', d: 'M12 3.5a5.5 5.5 0 0 1 3 10.1v2.4H9v-2.4a5.5 5.5 0 0 1 3-10.1z' },
      { t: 'path', d: 'M10.2 19.5h3.6' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}rocket`,
    shapes: [
      { t: 'path', d: 'M12 3.5c3 2.2 4.5 5.4 4.5 9L12 17l-4.5-4.5c0-3.6 1.5-6.8 4.5-9z' },
      { t: 'circle', cx: 12, cy: 10, r: 1.6 },
      { t: 'path', d: 'M7.5 12.5 4 16M16.5 12.5 20 16M12 17v3.5' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}key`,
    shapes: [
      { t: 'circle', cx: 8, cy: 12, r: 4.5 },
      { t: 'path', d: 'M12.5 12H21M17.5 12v3.5M20 12v2.5' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}layers`,
    shapes: [
      { t: 'path', d: 'M12 3.5 20.5 8 12 12.5 3.5 8z' },
      { t: 'path', d: 'M3.5 12 12 16.5 20.5 12' },
      { t: 'path', d: 'M3.5 16 12 20.5 20.5 16' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}pulse`,
    shapes: [
      { t: 'path', d: 'M2.5 12.5h4.2l2.3-6 3.5 12 2.5-6h6.5' },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}mixer`,
    shapes: [
      { t: 'path', d: 'M5.5 20.5V13M5.5 9.5V3.5M12 20.5V11M12 7.5V3.5M18.5 20.5v-4M18.5 13V3.5' },
      { t: 'circle', cx: 5.5, cy: 11.5, r: 1.8 },
      { t: 'circle', cx: 12, cy: 9.2, r: 1.8 },
      { t: 'circle', cx: 18.5, cy: 14.8, r: 1.8 },
    ],
  },
  {
    key: `${AVATAR_PRESET_PREFIX}waves`,
    shapes: [
      { t: 'path', d: 'M3.2 9.5c2.4-3 4.9-3 7.4 0s5 3 7.4 0' },
      { t: 'path', d: 'M3.2 15.5c2.4-3 4.9-3 7.4 0s5 3 7.4 0' },
    ],
  },
]

export function botInitial(bot: BotAvatarLike | null | undefined): string {
  const name = typeof bot?.name === 'string' ? bot.name.trim() : ''
  const ch = Array.from(name)[0]
  return (ch ?? '?').toUpperCase()
}

/**
 * Normalize an inline SVG to a data URL for <img> rendering.
 *
 * Sanitization:
 *   - Remove <script>...</script>
 *   - Remove <foreignObject>...</foreignObject>
 *   - Strip inline event handlers (on*=)
 *   - Drop javascript: URIs
 *   - Inject xmlns="http://www.w3.org/2000/svg" if missing
 *
 * Returns the normalized data URL, or null if not renderable.
 */
export function normalizeRenderableAvatarImage(raw: string | undefined): string | null {
  const s = (raw ?? '').trim()
  if (!s) return null

  const builtinSrc = resolveBuiltinAvatarSrc(s)
  if (builtinSrc) return builtinSrc

  // Image URL (data:image/... or http(s):)
  if (URL_LIKE.test(s)) return s

  // Inline SVG
  let svg = s.replace(XML_DECLARATION, '').trim()
  if (INLINE_SVG_START.test(svg) && INLINE_SVG_END.test(svg)) {
    // Sanitize: remove script, foreignObject, inline handlers, javascript: URIs
    svg = svg
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/javascript:/gi, '')

    // Ensure xmlns for reliable Chromium <img> rendering (case-insensitive)
    if (!/xmlns\s*=\s*/i.test(svg)) {
      svg = svg.replace(/^<svg(?=[\s>])/i, '<svg xmlns="http://www.w3.org/2000/svg"')
    }

    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  }

  return null
}

export function isImageAvatar(avatar: string | undefined): boolean {
  return normalizeRenderableAvatarImage(avatar) !== null
}

export function isPresetAvatar(avatar: string | undefined): boolean {
  return typeof avatar === 'string' && avatar.trim().startsWith(AVATAR_PRESET_PREFIX)
}

/** The bot id the store guarantees as a permanent, undeletable record. */
export const BOT_AVATAR_DEFAULT_BOT_ID = 'default'

/**
 * #264 — the avatar a bot with no `avatar` of its own falls back to, but ONLY for
 * the `default` bot.
 *
 * New installs get `preset:<first>` written by `main/bots/store.ts`; an install
 * created before #264 still has `avatar: null` on disk and is intentionally NOT
 * migrated (the store must never rewrite a user's record for cosmetics). Painting
 * the first built-in preset here covers both cases with one rule, and keeps the
 * sidebar/rail/config header from showing a bare `F`.
 */
export const DEFAULT_BOT_AVATAR_PRESET = BOT_AVATAR_PRESETS[0].key

export function avatarPresetOf(avatar: string | undefined): BotAvatarPreset | undefined {
  if (typeof avatar !== 'string') return undefined
  const key = avatar.trim()
  return BOT_AVATAR_PRESETS.find((p) => p.key === key)
}

/** Render a preset token as inline SVG. */
function renderPreset(preset: BotAvatarPreset, size: number): JSX.Element {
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

export const FATIAO_LOGO_SRC = new URL('../assets/logo.png', import.meta.url).href

import { t } from '../i18n/i18n'
import { BUILTIN_AVATAR_PREFIX, resolveBuiltinAvatarSrc } from './builtinAvatars'

/**
 * Build the avatar generation prompt for a bot. Localizes the template and substitutes
 * {name} with (bot.name?.trim() || bot.id) and {id} with bot.id.
 */
export function buildBotAvatarPrompt(locale: string, bot: { id: string; name?: string }): string {
  const name = bot.name?.trim() ?? ''
  return t(locale, 'bot.avatar.generateTemplate', { name: name || bot.id, id: bot.id })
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
  const stored = typeof bot?.avatar === 'string' ? bot.avatar.trim() : ''
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.45)) }

  const imageSrc = normalizeRenderableAvatarImage(stored)
  if (imageSrc) {
    return <img className={`ft-bot-avatar ${className}`.trim()} style={style} src={imageSrc} alt={name} draggable={false} />
  }

  const preset = avatarPresetOf(stored)
  if (preset) {
    // Valid preset token like `preset:code`
    return (
      <span className={`ft-bot-avatar ft-bot-avatar--preset ${className}`.trim()} style={style} aria-hidden="true">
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
      </span>
    )
  }

  if (!stored || isPresetAvatar(stored) || stored.startsWith(BUILTIN_AVATAR_PREFIX)) {
    // Empty avatar OR unknown preset:*/builtin:* token -> Fatiao product logo
    return (
      <img
        className={`ft-bot-avatar ft-bot-avatar--logo ${className}`.trim()}
        style={style}
        src={FATIAO_LOGO_SRC}
        alt={name}
        draggable={false}
      />
    )
  }
  // Legacy emoji / custom short glyph — only if it's safe text
  const isSafeTextGlyph =
    stored && !isPresetAvatar(stored) && Array.from(stored).length <= 8 && !/[<>\r\n]/.test(stored)
  if (isSafeTextGlyph) {
    return (
      <span className={`ft-bot-avatar ft-bot-avatar--text ${className}`.trim()} style={style} aria-hidden="true">
        {stored}
      </span>
    )
  }
  // Fallback: product logo
  return (
    <img
      className={`ft-bot-avatar ft-bot-avatar--logo ${className}`.trim()}
      style={style}
      src={FATIAO_LOGO_SRC}
      alt={name}
      draggable={false}
    />
  )
}

export default BotAvatar
