/**
 * chat/composerSeatIcons.tsx — the glyph shown in front of a plugin's name in the
 * composer `+` panel.
 *
 * User decision 2026-10-27: a panel row is `glyph + name`, laid out like a sidebar
 * nav item (8px gap, glyph then label), and the WHOLE row is the control — pressing
 * it runs the plugin. So the glyph is chrome, and the plugin's own component is
 * rendered hidden behind the row (see ComposerSeatMenu) purely as the thing the row
 * forwards its click to.
 *
 * Only glyphs live here: the NAME comes from `plugins:list` (`name`/`nameEn` folded
 * through `pickLocalizedText`), so a pack's own localization is honoured and this
 * table never becomes a second, stale name source. Anything unmapped falls back to
 * `AppstoreOutlined` — still identifiable, never blank.
 */
import type { ReactNode } from 'react'
import { AppstoreOutlined, AudioOutlined } from '@ant-design/icons'

/** Plugin slug → glyph. Keys are plugin slugs (directory names under resources/plugins). */
const ICONS: Record<string, ReactNode> = {
  // voice-input occupies conversation.input.left with its mic.
  'voice-input': <AudioOutlined />,
}

/** Glyph for a plugin slug, with a neutral fallback. */
export function composerSeatIcon(slug: string | undefined | null): ReactNode {
  const key = typeof slug === 'string' ? slug : ''
  return ICONS[key] ?? <AppstoreOutlined />
}
