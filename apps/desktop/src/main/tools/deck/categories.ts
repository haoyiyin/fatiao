/**
 * deck/categories — the visual-style taxonomy over the 128 themes.
 *
 * Frozen contract (Lane L2/L3 import these shapes; do not rename/re-shape):
 *   ThemeCategory, THEME_CATEGORIES, categoryForTheme, themesInCategory.
 *
 * Every category is split into exactly **two tiers** (a sub-group of themes that
 * share a use-case / temperament — e.g. editorial → magazine / long-form). The
 * picker walks category → tier → themes. The tier tables are the single source of
 * membership: a category's flat `themes` list is derived from them, so the two
 * can never drift.
 *
 * The split axis is LOOK (visual style), not subject matter: a deck about AI
 * can be `minimal-light` or `cyber-neon`. Every one of the 128 theme slugs belongs
 * to exactly ONE category and to exactly ONE tier inside it —
 * `categories.selfcheck.mjs` verifies that against the real `assets/themes/*.css`
 * directory (coverage + no dup + no unknown slug + tier partition), and that each
 * tier holds 6–12 themes.
 */

/** One sub-group inside a category: a use-case / temperament bucket. */
export interface ThemeTier {
  /** English slug; unique across the whole table (the picker accepts `{tier}` alone). */
  id: string
  label: string
  labelEn: string
  note: string
  /** Exhaustive membership of this tier. */
  themes: string[]
}

/** One visual-style bucket. `themes` is the exhaustive membership list. */
export interface ThemeCategory {
  id: string
  label: string
  labelEn: string
  note: string
  /** The category's tiers, in canonical order; their union is exactly `themes`. */
  tiers: ThemeTier[]
  /** Derived: every theme of every tier, sorted. Never hand-edited. */
  themes: string[]
}

/** The hand-written shape: a category still needs its flat `themes` derived. */
type CategoryDef = Omit<ThemeCategory, 'themes'>

/** The tier table — the single source of category membership. */
const TIER_TABLE: CategoryDef[] = [
  {
    id: 'minimal-light',
    label: '极简白',
    labelEn: 'Minimal light',
    note: '白/浅纸底、大量留白，克制、学术。',
    tiers: [
      {
        id: 'study',
        label: '学术讲义',
        labelEn: 'Study material',
        note: '讲义/论文气质，清晰层级与板书式重点，适合教学与学术材料。',
        themes: [
          'academic-paper',
          'course-lesson',
          'ivory-ledger',
          'lecture-notes',
          'paper-ink',
          'engineering-whiteprint',
          'advisory-review',
        ],
      },
      {
        id: 'civic',
        label: '中性文档',
        labelEn: 'Civic & documents',
        note: '稳重中性、低装饰，适合汇报、流程与制度类文档。',
        themes: [
          'civic-service',
          'clinical-calm',
          'roadmap-plan',
          'sharp-mono',
          'minimal-white',
          'swiss-grid',
          'arctic-cool',
          'solarized-light',
          'catppuccin-latte',
          'lemon-grid',
          'rainbow-gradient',
          'research-debrief',
        ],
      },
    ],
  },
  {
    id: 'dark-tech',
    label: '暗色科技',
    labelEn: 'Dark tech',
    note: '深色/黑底、冷色光、代码终端气质。',
    tiers: [
      {
        id: 'terminal',
        label: '终端代码',
        labelEn: 'Terminal & code',
        note: '等宽字与暗底，终端/代码气质，适合工程与实现细节。',
        themes: [
          'developer-guide',
          'dracula',
          'tech-talk',
          'terminal-green',
          'terminal-review',
          'keynote-minimal',
          'deep-tech',
        ],
      },
      {
        id: 'editor',
        label: '编辑器配色',
        labelEn: 'Editor palettes',
        note: '常见暗色编辑器配色，柔和耐看，适合长时间观看的技术内容。',
        themes: [
          'catppuccin-mocha',
          'gruvbox-dark',
          'nord',
          'rose-pine',
          'tokyo-night',
          'graph-explainer',
        ],
      },
    ],
  },
  {
    id: 'cyber-neon',
    label: '霓虹张扬',
    labelEn: 'Cyber neon',
    note: '霓虹发光、高饱和、粗野撞色。',
    tiers: [
      {
        id: 'neon',
        label: '霓虹光效',
        labelEn: 'Neon glow',
        note: '高饱和发光与光斑，未来/游戏/电音主题的强视觉冲击。',
        themes: ['aurora', 'cyberpunk-neon', 'glassmorphism', 'vaporwave', 'pixel-desktop', 'y2k-chrome'],
      },
      {
        id: 'brutal',
        label: '粗野撞色',
        labelEn: 'Brutal colour',
        note: '厚描边、硬阴影与撞色块面，适合宣言与创意提案。',
        themes: [
          'candy-block',
          'cream-riot',
          'neo-brutalism',
          'poster-acid',
          'memphis-pop',
          'orbit-neon',
          'studio-volt',
          'manifesto-poster',
        ],
      },
    ],
  },
  {
    id: 'editorial',
    label: '杂志编辑',
    labelEn: 'Editorial',
    note: '衬线标题、杂志/报刊排版。',
    tiers: [
      {
        id: 'magazine',
        label: '杂志刊物',
        labelEn: 'Magazine',
        note: '期刊版式，刊头与栏目感强，适合深度栏目与品牌刊物。',
        themes: [
          'cassette-cream',
          'cjk-editorial',
          'editorial-serif',
          'emerald-masthead',
          'japanese-minimal',
          'magazine-bold',
          'magazine-issue',
          'midnight-rose',
          'product-catalogue',
          'tritone-blush',
          'editorial-essay',
        ],
      },
      {
        id: 'longform',
        label: '长文社论',
        labelEn: 'Long-form',
        note: '长文/社论叙事，安静留白与稳定层级，适合长篇论述与复盘。',
        themes: [
          'brand-narrative',
          'case-study',
          'founder-demo-day',
          'grotesk-bone',
          'leadership-review',
          'pine-blush',
          'sage-grain',
          'studio-readout',
          'ink-vellum',
        ],
      },
    ],
  },
  {
    id: 'press',
    label: '报刊机构',
    labelEn: 'Press & institutions',
    note: '报纸/时评/情报气质。',
    tiers: [
      {
        id: 'newspaper',
        label: '报纸时评',
        labelEn: 'Newspaper & opinion',
        note: '报纸/时评气质，高对比标题与栏线，适合新闻、评论与快讯。',
        themes: [
          'after-hours-editorial',
          'civic-platform',
          'civic-riso',
          'evergreen-press',
          'field-report',
          'news-broadcast',
          'pinned-paper',
          'press-fire',
          'trend-bulletin',
          'night-editorial',
        ],
      },
      {
        id: 'briefing',
        label: '情报档案',
        labelEn: 'Briefing',
        note: '机构感配色与紧凑信息层级，适合竞品、情报与档案简报。',
        themes: [
          'competitive-teardown',
          'gilt-briefing',
          'intelligence-brief',
          'heritage-brief',
          'research-brief',
          'stone-monograph',
          'sage-paper',
          'cobalt-trace',
          'noir-brass',
        ],
      },
    ],
  },
  {
    id: 'retro-craft',
    label: '复古手作',
    labelEn: 'Retro & craft',
    note: '复古印刷/显像管/手作纸感。',
    tiers: [
      {
        id: 'print',
        label: '复古印刷',
        labelEn: 'Retro print',
        note: '油墨色与衬线排版，年代印刷 / 孔版的质感。',
        themes: [
          'bauhaus',
          'midcentury',
          'retro-print',
          'riso-khaki',
          'retro-tv',
          'sticky-notes',
          'biennale-sun',
          'stencil-earth',
        ],
      },
      {
        id: 'craft',
        label: '手作自然',
        labelEn: 'Paper craft',
        note: '纸感、牛皮纸与便签拼贴，手作市集与工作坊的温度。',
        themes: [
          'corkboard-pastel',
          'workshop-board',
          'craft-market',
          'soft-pastel',
          'ink-wash',
          'chalk-pastel',
          'pastel-capsule',
        ],
      },
    ],
  },
  {
    id: 'warm-life',
    label: '暖色生活',
    labelEn: 'Warm living',
    note: '暖木/橘/珊瑚/粉彩。',
    tiers: [
      {
        id: 'food',
        label: '餐饮款待',
        labelEn: 'Food & hosting',
        note: '暖木、铁锈与食欲色，适合餐饮、菜单与款待场景。',
        themes: [
          'longtable-rust',
          'menu-food',
          'supper-table',
          'sunset-warm',
          'brand-launch',
          'coral-poster',
          'peach-indie',
        ],
      },
      {
        id: 'life',
        label: '生活记录',
        labelEn: 'Daily life',
        note: '粉彩与生活图文气质，适合社媒记录、日常发布与提醒。',
        themes: [
          'lifestyle-notes',
          'social-note-white',
          'xiaohongshu-white',
          'safety-review',
          'indie-launch',
          'rawgrid-offset',
        ],
      },
    ],
  },
  {
    id: 'business',
    label: '商务数据',
    labelEn: 'Business',
    note: '企业蓝/数据报告、克制专业。',
    tiers: [
      {
        id: 'pitch',
        label: '融资路演',
        labelEn: 'Pitch',
        note: '大字主张与干净底色，适合融资与产品发布路演。',
        themes: [
          'business-case',
          'investor-pitch',
          'launch-keynote',
          'pitch-deck-vc',
          'brand-manifesto',
          'weekly-status',
        ],
      },
      {
        id: 'report',
        label: '数据与蓝图',
        labelEn: 'Data report',
        note: '数据图表与蓝图网格，适合数据、展望与架构汇报。',
        themes: [
          'data-report',
          'data-story',
          'market-outlook',
          'corporate-clean',
          'blueprint',
          'system-blueprint',
          'cobalt-paper',
          'agency-showreel',
          'vermilion-poster',
        ],
      },
    ],
  },
]

function flattenTiers(category: CategoryDef): ThemeCategory {
  return { ...category, themes: category.tiers.flatMap((t) => t.themes).sort() }
}

/** The visual-style taxonomy over all 128 themes, each category split into exactly two tiers. */
export const THEME_CATEGORIES: ThemeCategory[] = TIER_TABLE.map(flattenTiers)

const CATEGORY_BY_THEME = new Map<string, string>()
const TIER_BY_THEME = new Map<string, ThemeTier>()
const TIER_BY_ID = new Map<string, ThemeTier>()
const CATEGORY_BY_TIER = new Map<string, string>()
for (const category of THEME_CATEGORIES) {
  for (const tier of category.tiers) {
    TIER_BY_ID.set(tier.id, tier)
    CATEGORY_BY_TIER.set(tier.id, category.id)
    for (const theme of tier.themes) {
      CATEGORY_BY_THEME.set(theme, category.id)
      TIER_BY_THEME.set(theme, tier)
    }
  }
}

/** The category a theme belongs to, or `null` for an unknown slug. */
export function categoryForTheme(theme: string): string | null {
  return CATEGORY_BY_THEME.get(theme) ?? null
}

/** All themes in a category (copy, sorted), or `[]` for an unknown id. */
export function themesInCategory(id: string): string[] {
  const found = THEME_CATEGORIES.find((c) => c.id === id)
  return found ? [...found.themes] : []
}

/** The tiers of a category (copy), or `[]` for an unknown id. */
export function tiersInCategory(id: string): ThemeTier[] {
  const found = THEME_CATEGORIES.find((c) => c.id === id)
  return found ? found.tiers.map((t) => ({ ...t, themes: [...t.themes] })) : []
}

/** The category a tier id belongs to, or `null` for an unknown id. */
export function categoryForTier(id: string): string | null {
  return CATEGORY_BY_TIER.get(id) ?? null
}

/** The tier a theme belongs to, or `null` for an unknown slug. */
export function tierForTheme(theme: string): ThemeTier | null {
  const tier = TIER_BY_THEME.get(theme)
  return tier ? { ...tier, themes: [...tier.themes] } : null
}

/** All themes in a tier (copy, sorted), or `[]` for an unknown id. */
export function themesInTier(id: string): string[] {
  const tier = TIER_BY_ID.get(id)
  return tier ? [...tier.themes] : []
}
