/**
 * deck/categories — the visual-style taxonomy over the 52 themes.
 *
 * Frozen contract (Lane L2/L3 import these shapes; do not rename/re-shape):
 *   ThemeCategory, THEME_CATEGORIES, categoryForTheme, themesInCategory,
 *   scoreCategoriesForBrief.
 *
 * The split axis is LOOK (visual style), not subject matter: a deck about AI
 * can be `minimal-light` or `cyber-neon`. Every one of the 52 theme slugs
 * belongs to exactly ONE category — `categories.selfcheck.mjs` verifies that
 * against the real `assets/themes/*.css` directory (coverage + no dup + no
 * unknown slug).
 *
 * `scoreCategoriesForBrief` is PURE: no I/O, no RNG, no clock. The same
 * (brief, audience) always yields the same ranking, which is what lets
 * `pickTheme` be deterministic across processes.
 */

/** One visual-style bucket. `themes` is the exhaustive membership list. */
export interface ThemeCategory {
  id: string
  label: string
  labelEn: string
  note: string
  themes: string[]
}

/**
 * Categories, in canonical order. This order is also the tie-break order for
 * `scoreCategoriesForBrief`, so equal scores resolve deterministically.
 */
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

const CATEGORY_IDS = THEME_CATEGORIES.map((c) => c.id)

/** Keyword hints per category. Chinese keywords match by substring; ASCII ones by word boundary. */
const KEYWORD_TABLE: { id: string; keywords: string[] }[] = [
  {
    id: 'minimal-light',
    keywords: [
      '极简', '简约', '留白', '白底', '黑白', '清爽', '论文', '学术', '学术报告', '答辩', '期刊',
      '严谨', '正式文档', '白皮书',
      'paper', 'academic', 'minimal', 'minimalist', 'monochrome', 'grid', 'swiss', 'whiteprint', 'lofi', 'lo-fi',
    ],
  },
  {
    id: 'dark-tech',
    keywords: [
      '黑底', '暗色', '深色', '暗黑', '暗底', '科技', '科技风', '代码', '终端', '极客', '程序员',
      '工程师', '黑客', '命令行', '黑客松', '黑客马拉松', '架构', '系统设计', '运维', '日志', '监控',
      'dark', 'tech', 'code', 'coding', 'terminal', 'hacker', 'engineer', 'geek', 'geeky',
      'developer', 'dev', 'linux', 'server',
    ],
  },
  {
    id: 'cyber-neon',
    keywords: [
      '赛博', '赛博朋克', '霓虹', '未来', '未来感', '科幻', '游戏', '电竞', '发光', '荧光',
      '潮玩', '元宇宙', '虚拟', '电音', '蒸汽波',
      'cyber', 'cyberpunk', 'neon', 'future', 'futur', 'sci-fi', 'scifi', 'glow', 'gaming',
      'esports', 'vaporwave', 'synth', 'hologram',
    ],
  },
  {
    id: 'editorial',
    keywords: [
      '杂志', '编辑', '排版', '封面', '专栏', '刊物', '深度报道', '纪实', '特稿', '访谈', '采访',
      '书籍', '书单', '文学', '文化',
      'magazine', 'editorial', 'journal', 'feature', 'column', 'publish', 'serif', 'typography',
      'article', 'blog', 'essay', 'news',
    ],
  },
  {
    id: 'retro',
    keywords: [
      '复古', '复古风', '怀旧', '千禧', '港风', '老派', '年代感', '胶片',
      'retro', 'vintage', 'y2k', 'nostalgia', 'nostalgic', 'midcentury', 'mid-century', '80s', '90s',
    ],
  },
  {
    id: 'handdrawn',
    keywords: [
      '手绘', '手写', '自然', '户外', '旅行', '生活记录', '便签', '素描', '植物', '生态',
      '田园', '农业', '手账', '手作',
      'sketch', 'hand', 'handdrawn', 'hand-drawn', 'organic', 'nature', 'outdoor', 'travel',
      'craft', 'handmade', 'doodle', 'notebook', 'plant',
    ],
  },
  {
    id: 'warm',
    keywords: [
      '暖', '温柔', '暖色', '温馨', '日落', '晚霞', '夕阳', '春夏', '美食', '甜', '家居', '婚礼',
      '治愈', '健康', '医疗', '轻松', '亲民',
      'warm', 'cozy', 'coral', 'amber', 'sunset', 'sunrise', 'gentle', 'lifestyle', 'food',
      'wedding', 'pastel',
    ],
  },
  {
    id: 'social',
    keywords: [
      '小红书', '社交', '图文', '种草', '博主', '朋友圈', '笔记', '短视频', '动态', '话题',
      '涨粉', '内容运营', '测评', '带货',
      'tiktok', 'instagram', 'social', 'influencer', 'feed', 'xiaohongshu', 'rednote', 'meme', 'vlog',
    ],
  },
  {
    id: 'business',
    keywords: [
      '商务', '商业', '企业', '公司', '融资', '路演', '投资', '方案', '汇报', '年报', '财报',
      '业绩', '季度总结', '战略', '销售', '产品发布', '发布会', '招聘', '培训', '合规', '政企',
      '业务',
      'business', 'corporate', 'enterprise', 'startup', 'funding', 'investor', 'deck', 'report',
      'quarterly', 'kpi', 'strategy', 'sales', 'consulting', 'brand', 'b2b', 'pitch',
    ],
  },
]

/** Audience -> category affinity, applied as a small additive bonus (never a hard filter). */
const AUDIENCE_CATEGORY_BONUS: Record<string, string[]> = {
  'tech-share': ['dark-tech', 'cyber-neon'],
  exec: ['business', 'minimal-light'],
  pitch: ['business'],
  editorial: ['editorial', 'minimal-light'],
  social: ['social', 'warm'],
  academic: ['minimal-light', 'editorial'],
  cyber: ['cyber-neon', 'dark-tech'],
}

/** A keyword hit is worth more than the audience nudge, so the brief still leads. */
const KEYWORD_WEIGHT = 1
/** The audience's PRIMARY affinity; secondary affinities get half of it. */
const AUDIENCE_BONUS = 0.5

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(text)
}

/**
 * Match one keyword against an already-lowercased brief. CJK and very short
 * tokens match by substring; longer ASCII tokens need a word boundary so that
 * e.g. `dev` does not fire inside `device`.
 */
function matchesKeyword(text: string, keyword: string): boolean {
  const kw = keyword.toLowerCase()
  if (!kw) return false
  if (hasCjk(kw) || kw.length <= 2) return text.includes(kw)
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text)
}

/**
 * Rank visual-style categories for a brief (+ optional audience).
 *
 * Pure and deterministic: keyword hits accumulate per category, the audience
 * adds a small bonus, and the result is sorted by score desc with the canonical
 * category order as tie-break. Categories with no signal are omitted, so an
 * empty array means "the brief carries no style signal".
 */
export function scoreCategoriesForBrief(
  brief: string,
  audience?: string,
): { id: string; score: number }[] {
  const text = (brief ?? '').toLowerCase()
  const scores = new Map<string, number>()
  const bump = (id: string, by: number): void => {
    scores.set(id, (scores.get(id) ?? 0) + by)
  }

  if (text) {
    for (const { id, keywords } of KEYWORD_TABLE) {
      for (const keyword of keywords) {
        if (matchesKeyword(text, keyword)) bump(id, KEYWORD_WEIGHT)
      }
    }
  }

  if (audience) {
    const affinities = AUDIENCE_CATEGORY_BONUS[audience] ?? []
    affinities.forEach((id, i) => bump(id, i === 0 ? AUDIENCE_BONUS : AUDIENCE_BONUS / 2))
  }

  return [...scores.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || CATEGORY_IDS.indexOf(a[0]) - CATEGORY_IDS.indexOf(b[0]))
    .map(([id, score]) => ({ id, score }))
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
