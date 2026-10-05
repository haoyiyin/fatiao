/**
 * deck/categories — the visual-style taxonomy over the 52 themes.
 *
 * Frozen contract (Lane L2/L3 import these shapes; do not rename/re-shape):
 *   ThemeCategory, THEME_CATEGORIES, categoryForTheme, themesInCategory.
 *
 * The split axis is LOOK (visual style), not subject matter: a deck about AI
 * can be `minimal-light` or `cyber-neon`. Every one of the 52 theme slugs
 * belongs to exactly ONE category — `categories.selfcheck.mjs` verifies that
 * against the real `assets/themes/*.css` directory (coverage + no dup + no
 * unknown slug).
 */

/** One visual-style bucket. `themes` is the exhaustive membership list. */
export interface ThemeCategory {
  id: string
  label: string
  labelEn: string
  note: string
  themes: string[]
}

/** Categories, in canonical order. */
const CATEGORY_TABLE: ThemeCategory[] = [
  {
    id: 'minimal-light',
    label: '极简白',
    labelEn: 'Minimal light',
    note: '白/浅纸底、大量留白、黑白或单色，克制、学术、瑞士网格。',
    themes: [
      'academic-paper',
      'arctic-cool',
      'catppuccin-latte',
      'civic-service',
      'clinical-calm',
      'engineering-whiteprint',
      'ivory-ledger',
      'lecture-notes',
      'minimal-white',
      'paper-ink',
      'sharp-mono',
      'solarized-light',
      'swiss-grid',
    ],
  },
  {
    id: 'dark-tech',
    label: '暗色科技',
    labelEn: 'Dark tech',
    note: '深色/黑底、冷色光、代码终端气质、工程师与产品技术分享。',
    themes: [
      'catppuccin-mocha',
      'deep-tech',
      'dracula',
      'gruvbox-dark',
      'nord',
      'rose-pine',
      'terminal-green',
      'tokyo-night',
    ],
  },
  {
    id: 'cyber-neon',
    label: '赛博霓虹',
    labelEn: 'Cyber neon',
    note: '霓虹发光、高饱和、未来/赛博/游戏/电音、强视觉冲击。',
    themes: [
      'aurora',
      'candy-block',
      'cream-riot',
      'cyberpunk-neon',
      'glassmorphism',
      'memphis-pop',
      'neo-brutalism',
      'orbit-neon',
      'poster-acid',
      'rainbow-gradient',
      'vaporwave',
    ],
  },
  {
    id: 'editorial',
    label: '杂志编辑',
    labelEn: 'Editorial',
    note: '衬线标题、杂志/报刊排版、编辑式层级与留白。',
    themes: [
      'biennale-sun',
      'cassette-cream',
      'civic-riso',
      'cjk-editorial',
      'cobalt-trace',
      'editorial-serif',
      'emerald-masthead',
      'evergreen-press',
      'grotesk-bone',
      'ink-vellum',
      'japanese-minimal',
      'lemon-grid',
      'magazine-bold',
      'midnight-rose',
      'night-editorial',
      'noir-brass',
      'pine-blush',
      'pinned-paper',
      'press-fire',
      'rawgrid-offset',
      'sage-grain',
      'sage-paper',
      'stencil-earth',
      'stone-monograph',
      'studio-volt',
      'tritone-blush',
      'vermilion-poster',
    ],
  },
  {
    id: 'retro',
    label: '复古',
    labelEn: 'Retro',
    note: '复古印刷/显像管/千禧铬金属、怀旧配色与年代感。',
    themes: [
      'bauhaus',
      'midcentury',
      'pixel-desktop',
      'retro-print',
      'retro-tv',
      'riso-khaki',
      'sticky-notes',
      'y2k-chrome',
    ],
  },
  {
    id: 'handdrawn',
    label: '手绘自然',
    labelEn: 'Hand-drawn & organic',
    note: '水墨/素描/牛皮纸、自然与手作温度、柔和有机形。',
    themes: [
      'corkboard-pastel',
      'craft-market',
      'ink-wash',
      'soft-pastel',
    ],
  },
  {
    id: 'warm',
    label: '暖色调',
    labelEn: 'Warm',
    note: '暖木/橘/珊瑚/琥珀，餐饮生活与需要亲和力的场景。',
    themes: [
      'chalk-pastel',
      'coral-poster',
      'longtable-rust',
      'menu-food',
      'pastel-capsule',
      'peach-indie',
      'sunset-warm',
    ],
  },
  {
    id: 'social',
    label: '社交图文',
    labelEn: 'Social',
    note: '小红书/朋友圈图文、高亮度白底、适配竖屏与社媒封面。',
    themes: [
      'xiaohongshu-white',
    ],
  },
  {
    id: 'business',
    label: '商务专业',
    labelEn: 'Business',
    note: '企业蓝/数据报告、克制专业的中性底色，汇报与融资。',
    themes: [
      'blueprint',
      'cobalt-paper',
      'corporate-clean',
      'data-report',
      'gilt-briefing',
      'news-broadcast',
      'pitch-deck-vc',
    ],
  },
]

/** The visual-style taxonomy over all 52 themes. */
export const THEME_CATEGORIES: ThemeCategory[] = CATEGORY_TABLE

const CATEGORY_BY_THEME = new Map<string, string>()
for (const category of THEME_CATEGORIES) {
  for (const theme of category.themes) CATEGORY_BY_THEME.set(theme, category.id)
}

/** The category a theme belongs to, or `null` for an unknown slug. */
export function categoryForTheme(theme: string): string | null {
  return CATEGORY_BY_THEME.get(theme) ?? null
}

/** All themes in a category (copy), or `[]` for an unknown id. */
export function themesInCategory(id: string): string[] {
  const found = THEME_CATEGORIES.find((c) => c.id === id)
  return found ? [...found.themes] : []
}
