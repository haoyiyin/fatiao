/**
 * chat/composerSeatIcons.tsx — the `+` panel's per-plugin face (glyph + name).
 *
 * The `+` panel lists occupied seats, and a seat entry's identity is its plugin
 * SLUG (`registrant`, stamped by `slots/pluginUiLoader.ts`), not an `id` that
 * happens to look like one. There is no host API that turns a slug into a
 * human name, so the closed set lives here: one glyph + one i18n-free display
 * name per plugin that can occupy `conversation.input.left`.
 *
 * i18n-free on purpose: `voice-input`'s own pack writes only Chinese copy, so a
 * key in `i18n.ts` would be a half-translated label. Anything not in this table
 * falls back to `AppstoreOutlined` + the slug — still identifiable, never blank.
 *
 * Round-2 decision #4: the row is icon + name, flat. The glyph is chrome; the
 * plugin's real component is rendered next to it by `ComposerSeatMenu`.
 */
import type { ReactNode } from 'react'
import { AppstoreOutlined, AudioOutlined } from '@ant-design/icons'

export type ComposerSeatFace = {
  /** Leading glyph, 14px inside the 16px slot (the slot's CSS owns the size). */
  icon: ReactNode
  /** Display name for the plugin — NOT the seat name. */
  name: string
}

/** Plugin slug → face. Keys are plugin slugs (directory names under resources/plugins). */
const FACES: Record<string, ComposerSeatFace> = {
  // voice-input registers its mic on conversation.input.left (the toolbar seat).
  'voice-input': { icon: <AudioOutlined />, name: '语音输入' },
}

/**
 * Resolve a seat entry's face.
 * @param slug - the entry's `registrant` (plugin slug); undefined for host entries.
 * @returns the mapped face, else `AppstoreOutlined` + the slug.
 */
export function composerSeatFace(slug: string | undefined | null): ComposerSeatFace {
  const key = typeof slug === 'string' ? slug : ''
  return FACES[key] ?? { icon: <AppstoreOutlined />, name: key }
}
