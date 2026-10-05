/**
 * deck/categories — the visual-style taxonomy over the 128 themes.
 *
 * Frozen contract (Lane L2/L3 import these shapes; do not rename/re-shape):
 *   ThemeCategory, THEME_CATEGORIES, categoryForTheme, themesInCategory.
 *
 * Lane D7 addition: every category is split into 3–5 **tiers** (a sub-group of
 * themes that share a use-case / temperament — e.g. editorial → magazine /
 * newspaper / academic / long-form / art). The picker walks category → tier →
 * themes. The tier tables are the single source of membership: a category's flat
 * `themes` list is derived from them, so the two can never drift.
 *
 * The split axis is LOOK (visual style), not subject matter: a deck about AI
 * can be `minimal-light` or `cyber-neon`. Every one of the 128 theme slugs belongs
 * to exactly ONE category and to exactly ONE tier inside it —
 * `categories.selfcheck.mjs` verifies that against the real `assets/themes/*.css`
 * directory (coverage + no dup + no unknown slug + tier partition).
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
    note: '白/浅纸底、大量留白、黑白或单色，克制、学术、瑞士网格。',
    tiers: [
      {
        id: 'study',
        label: '学术讲义',
        labelEn: 'Study material',
        note: '讲义/论文气质，清晰层级与板书式重点，适合教学与学术材料。',
        themes: ['academic-paper', 'course-lesson', 'ivory-ledger', 'lecture-notes', 'paper-ink'],
      },
      {
        id: 'civic',
        label: '公务文档',
        labelEn: 'Civic & documents',
        note: '稳重中性、低装饰，适合汇报、流程与制度类文档。',
        themes: ['civic-service', 'clinical-calm', 'engineering-whiteprint', 'roadmap-plan', 'sharp-mono'],
      },
      {
        id: 'minimal',
        label: '极简网格',
        labelEn: 'Minimal grid',
        note: '大量留白与强层级，适合需要克制、不抢内容的通用场合。',
        themes: ['arctic-cool', 'catppuccin-latte', 'minimal-white', 'solarized-light', 'swiss-grid'],
      },
    ],
  },
  {
    id: 'dark-tech',
    label: '暗色科技',
    labelEn: 'Dark tech',
    note: '深色/黑底、冷色光、代码终端气质、工程师与产品技术分享。',
    tiers: [
      {
        id: 'terminal',
        label: '终端代码',
        labelEn: 'Terminal & code',
        note: '等宽字与暗底，终端/代码气质，适合工程与实现细节。',
        themes: ['developer-guide', 'dracula', 'tech-talk', 'terminal-green', 'terminal-review'],
      },
      {
        id: 'editor',
        label: '编辑器配色',
        labelEn: 'Editor palettes',
        note: '常见暗色编辑器配色，柔和耐看，适合长时间观看的技术内容。',
        themes: ['catppuccin-mocha', 'gruvbox-dark', 'nord', 'rose-pine', 'tokyo-night'],
      },
      {
        id: 'keynote',
        label: '深空演示',
        labelEn: 'Deep keynote',
        note: '深空底 + 大字与克制发光，适合发布会式技术分享。',
        themes: ['deep-tech', 'graph-explainer', 'keynote-minimal'],
      },
    ],
  },
  {
    id: 'cyber-neon',
    label: '赛博霓虹',
    labelEn: 'Cyber neon',
    note: '霓虹发光、高饱和、未来/赛博/游戏/电音、强视觉冲击。',
    tiers: [
      {
        id: 'neon',
        label: '霓虹光效',
        labelEn: 'Neon glow',
        note: '高饱和发光与光斑，未来/游戏/电音主题的强视觉冲击。',
        themes: ['aurora', 'cyberpunk-neon', 'glassmorphism', 'rainbow-gradient'],
      },
      {
        id: 'brutal',
        label: '粗野撞色',
        labelEn: 'Brutal colour',
        note: '厚描边、硬阴影与撞色块面，适合宣言与创意提案。',
        themes: ['candy-block', 'cream-riot', 'neo-brutalism', 'poster-acid'],
      },
      {
        id: 'pop',
        label: '复古波普',
        labelEn: 'Retro pop',
        note: '波普/像素怀旧电子气质，适合街机与复古潮流话题。',
        themes: ['memphis-pop', 'orbit-neon', 'vaporwave'],
      },
    ],
  },
  {
    id: 'editorial',
    label: '杂志编辑',
    labelEn: 'Editorial',
    note: '衬线标题、杂志/报刊排版、编辑式层级与留白。',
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
        ],
      },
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
          'night-editorial',
          'noir-brass',
          'pinned-paper',
          'press-fire',
          'trend-bulletin',
        ],
      },
      {
        id: 'academic',
        label: '学术档案',
        labelEn: 'Academic & archive',
        note: '学术/档案质感，衬线正文与克制配色，适合论文、研究与成果汇报。',
        themes: [
          'advisory-review',
          'cobalt-trace',
          'heritage-brief',
          'ink-vellum',
          'research-brief',
          'research-debrief',
          'sage-paper',
          'stone-monograph',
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
          'editorial-essay',
          'founder-demo-day',
          'grotesk-bone',
          'leadership-review',
          'lemon-grid',
          'pine-blush',
          'sage-grain',
          'studio-readout',
        ],
      },
      {
        id: 'art',
        label: '艺术海报',
        labelEn: 'Art & poster',
        note: '大字与强对比版式，适合展览、宣言与作品展示。',
        themes: [
          'agency-showreel',
          'biennale-sun',
          'brand-manifesto',
          'manifesto-poster',
          'rawgrid-offset',
          'stencil-earth',
          'studio-volt',
          'vermilion-poster',
        ],
      },
    ],
  },
  {
    id: 'retro',
    label: '复古',
    labelEn: 'Retro',
    note: '复古印刷/显像管/千禧铬金属、怀旧配色与年代感。',
    tiers: [
      {
        id: 'print',
        label: '复古印刷',
        labelEn: 'Retro print',
        note: '油墨色与衬线排版，年代印刷 / 孔版的质感。',
        themes: ['bauhaus', 'retro-print', 'riso-khaki'],
      },
      {
        id: 'screen',
        label: '显像管像素',
        labelEn: 'Screen & pixel',
        note: '显像管 / 像素屏 / 千禧铬金属的电子怀旧。',
        themes: ['pixel-desktop', 'retro-tv', 'y2k-chrome'],
      },
      {
        id: 'handmade',
        label: '手作怀旧',
        labelEn: 'Handmade nostalgia',
        note: '中期现代与便签纸感，温和的怀旧手作气质。',
        themes: ['midcentury', 'sticky-notes'],
      },
    ],
  },
  {
    id: 'handdrawn',
    label: '手绘自然',
    labelEn: 'Hand-drawn & organic',
    note: '水墨/素描/牛皮纸、自然与手作温度、柔和有机形。',
    tiers: [
      {
        id: 'board',
        label: '白板便签',
        labelEn: 'Board & notes',
        note: '白板与便签拼贴，工作坊协作与头脑风暴感。',
        themes: ['corkboard-pastel', 'workshop-board'],
      },
      {
        id: 'craft',
        label: '纸感手作',
        labelEn: 'Paper craft',
        note: '牛皮纸与柔和色块，手作市集与生活记录温度。',
        themes: ['craft-market', 'soft-pastel'],
      },
      {
        id: 'ink',
        label: '水墨',
        labelEn: 'Ink wash',
        note: '宣纸留白与墨色，东方水墨气质。',
        themes: ['ink-wash'],
      },
    ],
  },
  {
    id: 'warm',
    label: '暖色调',
    labelEn: 'Warm',
    note: '暖木/橘/珊瑚/琥珀，餐饮生活与需要亲和力的场景。',
    tiers: [
      {
        id: 'food',
        label: '餐饮款待',
        labelEn: 'Food & hosting',
        note: '暖木、铁锈与食欲色，适合餐饮、菜单与款待场景。',
        themes: ['longtable-rust', 'menu-food', 'supper-table', 'sunset-warm'],
      },
      {
        id: 'launch',
        label: '发布品牌',
        labelEn: 'Launch & brand',
        note: '暖底加一抹强调色，适合独立发布与品牌叙事。',
        themes: ['brand-launch', 'coral-poster', 'indie-launch', 'peach-indie'],
      },
      {
        id: 'pastel',
        label: '柔和粉彩',
        labelEn: 'Soft pastel',
        note: '粉彩底与醒目提示色，轻松日常与需要一眼看懂的提醒。',
        themes: ['chalk-pastel', 'pastel-capsule', 'safety-review'],
      },
    ],
  },
  {
    id: 'social',
    label: '社交图文',
    labelEn: 'Social',
    note: '小红书/朋友圈图文、高亮度白底、适配竖屏与社媒封面。',
    tiers: [
      {
        id: 'xhs',
        label: '小红书风',
        labelEn: 'Xiaohongshu',
        note: '暖红与衬线标题，小红书图文气质。',
        themes: ['xiaohongshu-white'],
      },
      {
        id: 'white',
        label: '白底杂志',
        labelEn: 'White editorial',
        note: '白底杂志风社媒图文，干净克制。',
        themes: ['social-note-white'],
      },
      {
        id: 'life',
        label: '生活记录',
        labelEn: 'Daily life',
        note: '暖桃粉彩大色块，生活记录与种草图文。',
        themes: ['lifestyle-notes'],
      },
    ],
  },
  {
    id: 'business',
    label: '商务专业',
    labelEn: 'Business',
    note: '企业蓝/数据报告、克制专业的中性底色，汇报与融资。',
    tiers: [
      {
        id: 'pitch',
        label: '融资路演',
        labelEn: 'Pitch',
        note: '大字主张与干净底色，适合融资与产品发布路演。',
        themes: ['business-case', 'investor-pitch', 'launch-keynote', 'pitch-deck-vc'],
      },
      {
        id: 'report',
        label: '数据汇报',
        labelEn: 'Data report',
        note: '等宽标签与冷静图表色，适合数据与业绩汇报。',
        themes: ['data-report', 'data-story', 'market-outlook', 'weekly-status'],
      },
      {
        id: 'briefing',
        label: '情报简报',
        labelEn: 'Briefing',
        note: '机构感配色与紧凑信息层级，适合竞品、情报与快讯。',
        themes: ['competitive-teardown', 'gilt-briefing', 'intelligence-brief', 'news-broadcast'],
      },
      {
        id: 'corporate',
        label: '企业惯例',
        labelEn: 'Corporate',
        note: '中性蓝与规整版面，适合周报、方案与系统蓝图。',
        themes: ['blueprint', 'cobalt-paper', 'corporate-clean', 'system-blueprint'],
      },
    ],
  },
]

function flattenTiers(category: CategoryDef): ThemeCategory {
  return { ...category, themes: category.tiers.flatMap((t) => t.themes).sort() }
}

/** The visual-style taxonomy over all 128 themes, each category partitioned into 3–5 tiers. */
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
