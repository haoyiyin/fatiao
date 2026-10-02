# Themes catalog

Every theme is a **design-system card**, not a palette swap. A theme is a short
CSS file in `assets/themes/` that declares, as a whole:

* a palette (backgrounds, surfaces, ink, accents, semantic colours);
* an **explicit** `--font-display` / `--font-body` pair—never only `--font-sans`;
* a type scale (`--fs-h1` …), line-heights (`--lh-*`) and tracking
  (`--tracking-display`, `--tracking-kicker`);
* the surface voice (radius / shadow);
* a chart palette (`--chart-1` … `--chart-4`);
* one `Strictly avoid:` line in the header comment naming what makes *this*
  theme ugly—the trap to walk around when filling slides with content.

Switch themes by re-scaffolding with `--theme` (the scaffolder inlines the theme
into the deck's single `<style>` block) or by replacing that inlined block. A
slides can only carry one theme at a time.

There are **52 themes**; **38 of the 52 themes carry their own display face**
(a `--font-display` that is not `var(--font-sans)`), and the other 14 inherit
the body face. `deck.py stats` prints both numbers (`themes=52 display_face=38`),
so the catalog below and the code cannot drift apart.

## Card fields

| field | meaning |
|---|---|
| theme | the id used by `--theme` and stored in a deck's JSON |
| 中文名 | short Chinese name |
| 语气 | the voice / register to pick it for |
| display face | the headline typeface (`(body face)` = quiet themes that reuse the body face) |
| audience | which `--audience` rotation picks it by default; all themes are always selectable with `--theme` |
| Strictly avoid | the theme's own anti-pattern, copied from its header comment |

### tech-share

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `tokyo-night` | 东京夜 | 冷蓝夜色，偏冷技术分享 | (body face) | tech-share | warm whites, heavy saturation, serif display |
| `dracula` | 德古拉 | 高饱和暗紫，代码密集 | (body face) | tech-share | light backgrounds, low-saturation greys, serif display |
| `gruvbox-dark` | 温暖复古 | 暖褐暗色，terminal 怀旧 | (body face) | tech-share | cool blues, pure white text, tiny type |
| `catppuccin-mocha` | 摩卡 | 柔和暗色，长时间观看 | (body face) | tech-share | pure black background, neon overload, light body text on light surfaces |
| `nord` | 北欧夜 | 清冷蓝灰，云与基础设施 | (body face) | tech-share | warm oranges, pure black, high-saturation accents |
| `rose-pine` | 玫瑰松 | 柔粉暗色，设计+开发交界 | (body face) | tech-share | neon saturation, pure black, generic corporate blue |
| `terminal-green` | 绿屏终端 | 磷光绿 CRT，黑客复古 | JetBrains Mono | tech-share | non-mono body type, warm hues, anything that is not phosphor-toned |
| `blueprint` | 蓝图 | 工程网格，系统架构 | JetBrains Mono | tech-share | warm colour, serif type, soft rounded corners |
| `deep-tech` | 深空科技 | 冷蓝紫光，克制的未来感 | Space Grotesk | tech-share | pure black + pure white body text, stacked neon glows, decorative grid lines |
| `night-editorial` | 夜刊 | 暖黑底 + 衬线，深夜阅读 | Playfair Display | tech-share | bright white backgrounds, fluorescent clashes, sans-serif headlines |
| `retro-tv` | 复古显像管 | 暖奶油 + 扫描线，怀旧叙事 | Playfair Display | tech-share | cool modern blues, flat white, sharp sans headlines |

### exec

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `corporate-clean` | 企业净色 | 海军蓝，董事会级保守 | Inter | exec | playful display faces, saturated gradients, oversized radii |
| `swiss-grid` | 瑞士网格 | 12 栏理性排版 | Inter | exec | decorative colour, rounded cards, centred symmetric layouts |
| `arctic-cool` | 极地冷 | 蓝青石板灰，冷静分析 | (body face) | exec | warm hues, heavy saturation, dark backgrounds |
| `catppuccin-latte` | 拿铁 | 柔和浅色，轻松技术 | (body face) | exec | neon accents, pure black text, heavy shadows |
| `solarized-light` | 日光 | 低眩光，长时间工作坊 | (body face) | exec | pure white, pure black, neon accents |
| `civic-service` | 公共服务 | 稳重清晰，政务民生 | Noto Sans SC | exec | decorative illustration, playful display faces, low-contrast grey-on-grey |
| `clinical-calm` | 医疗薄荷 | 清新温和，健康医疗 | Inter | exec | red-cross motifs, fear-marketing colours, icon clutter |
| `paper-ink` | 纸墨 | 暖白 + 衬线，克制的极简白 | Playfair Display | exec | grey text on grey fill, more than three weights, decorative shadows |
| `data-report` | 数据报告 | 等宽标签 + 冷静表格色 | IBM Plex Mono | exec | source-less fake precision, rainbow chart series, decorative full-bleed imagery |
| `minimal-white` | 极简白 | 强层级，不抢内容 | Inter | exec | decorative borders, colour accents, heavy shadows |
| `engineering-whiteprint` | 工程白图 | 坐标纸 + 等宽，架构白皮书 | JetBrains Mono | exec | decorative serif type, colour accents, rounded corners |
| `y2k-chrome` | 千禧铬 | 银面 + 彩虹，时尚复古 | Space Grotesk | exec | matte flat surfaces, muted palettes, zero gloss |

### pitch

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `pitch-deck-vc` | 融资路演 | 白底蓝紫，YC 风 | Inter | pitch | busy decoration, dark backgrounds, more than one gradient accent |
| `aurora` | 极光 | 深空光晕，封面级 | (body face) | pitch | flat single-colour backgrounds, hard opaque borders, more than three accent hues |
| `glassmorphism` | 毛玻璃 | 多色光斑，Apple 式 | (body face) | pitch | opaque flat cards, hard borders, more than three glow hues |
| `vaporwave` | 蒸汽波 | 紫粉青，A E S T H E T I C | Space Grotesk | pitch | muted neutrals, sharp corners, corporate blues |
| `craft-market` | 手作市集 | 牛皮纸 + 大地色 | Space Grotesk | pitch | industrial cold grey, hard right angles, electronic blue |
| `menu-food` | 餐饮菜单 | 暖木 + 深底，食欲感 | Playfair Display | pitch | cold fluorescent colour, dense small type, cheap gold foil |
| `midcentury` | 世纪中期 | 芥末青橙，锐利几何 | Playfair Display | pitch | neon colour, glassmorphism, futuristic mono type |
| `soft-pastel` | 马卡龙 | 柔和三色，轻松发布 | (body face) | pitch | hard black outlines, saturated neon, heavy shadows |

### editorial

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `editorial-serif` | 杂志衬线 | 奶油底 Playfair | Playfair Display | editorial | sans-serif headlines, neon accents, rounded cards |
| `magazine-bold` | 杂志大标题 | 超大衬线 + 橙色 spot | Playfair Display | editorial | small headlines, muted palette, symmetric safe layouts |
| `japanese-minimal` | 和风极简 | 象牙白 + 朱红 | Noto Serif SC | editorial | saturated colour blocks, heavy shadows, western display faces |
| `noir-brass` | 深夜古典 | 高对比衬线 + 黄铜 | Playfair Display | editorial | bright white surfaces, neon colour, sans-serif display |
| `cjk-editorial` | 中文杂志体 | 宋体标题 + 黑体正文 | Noto Serif SC | editorial | sans-serif CJK headlines, gold-on-gold fuss, rounded cards |
| `retro-print` | 复古印刷 | 赭石 / 墨绿 / 油墨红 | Playfair Display | editorial | modern geometric sans mixed in, fluorescent saturation, rounded corners or soft shadows |
| `ink-wash` | 水墨 | 墨黑宣纸 + 朱砂点题 | Noto Serif SC | editorial | full-bleed heavy ink blocks, colour gradients, western display faces stealing the show |
| `news-broadcast` | 新闻播报 | 红条 + 大写标题 | Oswald | editorial | calm colours, sentence-case headlines, rounded cards |

### social

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `xiaohongshu-white` | 小红书白 | 暖红 + 衬线标题 | Noto Serif SC | social | cold greys, heavy shadows, dark backgrounds |
| `rainbow-gradient` | 彩虹渐变 | 白底流动彩虹 | (body face) | social | monochrome restraint, dark backgrounds, heavy shadows |
| `sticky-notes` | 手写便签 | 便签黄 + 手写体标题 | Comic Sans MS | social | formal corporate navy, sharp right angles, dense small type |

### academic

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `academic-paper` | 学术论文 | 衬线正文 + 黑墨 | Latin Modern Roman | academic | sans-serif display type, colour beyond ink blue/red, drop shadows |
| `lecture-notes` | 教育讲义 | 清晰层级 + 板书感重点 | Space Grotesk | academic | wall-to-wall formulas with no margin, low-contrast yellow-on-white, more than two highlight colours |

### cyber

| theme | 中文名 | 语气 | display face | audience | Strictly avoid |
|---|---|---|---|---|---|
| `cyberpunk-neon` | 赛博霓虹 | 霓虹粉青 + 发光 | JetBrains Mono | cyber | pale pastels, soft serif type, anything that does not glow |
| `poster-acid` | 海报酸 | Archivo Black + 荧光黄 | Archivo Black | cyber | pastel tints, rounded corners, soft drop shadows, sentence-case headlines |
| `memphis-pop` | 孟菲斯 | 点阵背景 + 大字标题 | Archivo Black | cyber | muted greys, rounded glass, thin type |
| `neo-brutalism` | 新粗野 | 厚描边 + 硬阴影 | Archivo Black | cyber | soft shadows, pastel tints, thin hairlines |
| `bauhaus` | 包豪斯 | 几何 + 红黄蓝原色 | Archivo Black | cyber | gradients, rounded corners, low-contrast pastel palettes |
| `grotesk-bone` | 骨白 | Space Grotesk + 朱红 | Space Grotesk | cyber | filled accent cards, gradients, cream-on-cream text |
| `sunset-warm` | 暖阳 | 橘 / 珊瑚 / 琥珀 | (body face) | cyber | cool blues, muted greys, harsh contrast |
| `sharp-mono` | 锐利黑白 | 高对比 + 硬阴影 | Archivo Black | cyber | colour accents, rounded corners, gradients, thin type |

## Two axes, not one

Colour is the obvious axis and the least important one. What makes a set of
slide sets look like each other is the **type**: 38 of the 52 themes carry their
own display face (Archivo Black / Playfair Display / JetBrains Mono / Space
Grotesk / IBM Plex Mono / Noto Serif SC), while the 14 quiet themes reuse the
body face and differ only through scale, tracking and palette. When the brief
wants slides that do not look generic, pick from the themes whose display face
is distinct; the quiet ones are the safe options.

## How to apply

The scaffolder inlines the theme's tokens into the deck's single `<style>`
block, so a finished file carries no stylesheet link:

```bash
# set once per shell: this skill's own folder
SKILL="$APPDATA/Fatiao/agent/skills/fatiao-slides"   # PowerShell: $env:SKILL = "$env:APPDATA\Fatiao\agent\skills\fatiao-slides"

bash "$SKILL/deck.sh" scaffold --theme aurora --out slides.html
bash "$SKILL/deck.sh" themes          # every theme id, sorted
```

Themes only override the `:root` tokens in `assets/base.css`. Never edit a theme
to adjust one page—change the page's markup instead.

## How to extend

Copy an existing theme, rename it, and set the whole card: palette,
`--font-display`/`--font-body`, `--fs-h1` and the rest of the scale,
`--tracking-display`, radius/shadow, `--chart-1`…`--chart-4`, plus a header
`Strictly avoid:` line. Only use a face that `assets/fonts.css` imports or a
system family. Keep each theme under ~120 lines and prefer tokens to new
selectors.
