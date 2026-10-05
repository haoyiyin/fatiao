# Themes catalog

Every theme is a **design-system card**, not a palette swap. A theme is a short
CSS file in `assets/themes/` that declares, as a whole:

* a palette (backgrounds, surfaces, ink, accents, semantic colours);
* an **explicit** `--font-display` / `--font-body` pair—never only `--font-sans`;
* a type scale (`--fs-h1` …), line-heights (`--lh-*`) and tracking
  (`--tracking-display`, `--tracking-kicker`);
* the surface voice (radius / shadow);
* a chart palette (`--chart-1` … `--chart-4`);
* a **layout language**: the four non-colour axes in the next section, plus the
  six `data-variant` overrides of them;
* one `Strictly avoid:` line in the header comment naming what makes *this*
  theme ugly—the trap to walk around when filling slides with content.

Switch themes by re-scaffolding (the tool inlines the chosen theme into the deck's
single `<style>` block) or by replacing that inlined block. A slides can only carry
one theme at a time.

There are **128 themes**; **114 of the 128 themes carry their own display face**
(a `--font-display` that is not `var(--font-sans)`), and the other 14 inherit
the body face. The tool catalog prints both numbers (`themes=128 display_face=114`),
so the catalog below and the code cannot drift apart.

## A theme is a language, not only a palette

Colour was the visible axis and the least important one: 54 palettes that change
nothing else are 52 ways to say "different hex, same page". Since P3 every theme
also declares **four or more non-colour axes**, each one a `--vp-*` token plus a
rule that consumes it, so the axis moves real pixels rather than merely existing:

| axis | token(s) | what it changes |
|---|---|---|
| **density** | `--vp-pad-y`, `--vp-pad-x` | the `.slide` safe area: how much canvas the content may use. Tight padding = dense, busy page; loose padding = calm, editorial page. |
| **rhythm** | `--vp-gap` | the vertical rhythm between stacked blocks (`.stack > * + *`). Small gaps bind a block together; large gaps split the page into statements. |
| **measure** | `--vp-measure` | the max line length of a `.lede` in px, i.e. how wide body copy runs. 960–1240px keeps 20–28 Chinese characters per line. |
| **card form** | `--vp-card-rule`, `--vp-card-ink`, `--vp-card-pad`, `--vp-radius` | the card's edge: heavy ink rule / hairline / no border, plus its internal padding. |
| **decoration** | `--vp-rule-w`, `--vp-rule-ink` | the accent rule (`.divider-accent`): a wide banner, a hairline, or a short tick. |
| **image treatment** | `--vp-scrim` | the opacity of the `.img-scrim` gradient over a photo — how strongly the image is veiled under text. |

A theme that sets no axis but colour still passes lint, but it will look like
every other theme in the catalog: prefer the ones whose default axis values are
distinct (wide density + tight measure is a completely different page from tight
density + wide measure, at the same hex).

## Variants — one theme, six design languages

`data-variant` on the deck root (`<div class="deck" data-variant="…">`)
re-tunes the axes for one deck, without touching the palette's identity. The
vocabulary is **frozen**: exactly these six values, no others.

`data-variant` is not a spacing preset. **P3 shipped six variants that an
independent visual review could not tell apart** ("mostly the same layout with
subtle tonal/spacing modifications; editorial vs brutalist you could not tell
apart without labels"). P3-bis re-cut them so each is a *design language* — a
combination of safe area, rhythm, sortable type scale, card form, decoration and
image treatment — and `tests/test_themes.py` asserts the spread, not merely that
"some axis changed":

| variant | design language | safe area (y/x) | rhythm (gap/measure) | display | body | card form | decoration | image |
|---|---|---|---|---|---|---|---|---|
| *(unset)* | the theme's own voice | theme default | theme default | `var(--fs-h1)` | theme default | theme default | theme default | theme default |
| set `editorial` | magazine / long-form argument | 48/160 | 32 / 1152 | **1.30×** | 20px | hairline bottom rule, radius 0, `space-between` | hairline top **and** bottom + long 140px accent rule | .74 |
| set `brutalist` | manifesto / loud statement | 48/64 | 16 / 1504 | **1.55×** | 24px | 4px ink border, radius 0, `flex-start` | 16px full-width top **bar** + 12px accent block | .90 |
| set `soft` | friendly product / onboarding | 96/128 | 32 / 960 | **1.00×** | 26px | borderless, radius **32**, `center` | **none** (accent tick 48px only) | .76 |
| set `paper` | report / print-like document | 80/128 | 24 / 1120 | **1.12×** | 22px | hairline, radius 4, `center` | double hairline top rule (5px band) | .78 |
| set `boardroom` | executive update / decision memo | 64/96 | 16 / 1280 | **0.85×** | 18px | 1px strong border, radius 8, `flex-start` | **none** (full-width hairline rule) | .82 |
| set `signal` | data / alert / "look here" | 48/80 | 16 / 1400 | **1.40×** | 20px | 3px accent border, radius 0, `space-between` | 16px full-height left band **and** 16px top band | .86 |

(pad/measure in px; the display multiplier is `calc(var(--fs-h1) × k)` so a theme
whose headlines run large keeps that voice; `--vp-body` is an absolute px floor,
never below the Q2 legibility floor of 16px. The numbers are the same in every
theme by design: the variant is the *vocabulary*, the theme's own defaults are
its *voice* — a variant moves geometry, type scale and decoration, never colour.)

Six axes, measured across the six variants (this is the table the test asserts):

| axis | token(s) | the span the six must clear |
|---|---|---|
| density | `--vp-pad-y`, `--vp-pad-x` | max − min of `--vp-pad-x` ≥ **96px** |
| scale | `--vp-h1`, `--vp-body` | display max/min ≥ **1.15×**, body ≥ **1.10×**, body ≥ 16px |
| card form | `--vp-radius` | one variant ≤ **4px** and one ≥ **20px** |
| decoration | `.slide::before/::after` rules | one variant adds ≥1, one adds **none** |
| density (rendered) | real blank band | max blank% spread ≥ **25%** |
| vocabulary | any two variants | differ on ≥ **3** of the six axes |

How the contract behaves:

* **unset is exactly today.** Every `--vp-*` default is the value the theme
  already shipped (the theme's own `.slide` padding, its own divider width, its
  own `--radius`), so omitting `data-variant` renders the pre-P3 file unchanged —
  proven by rendering the same scaffold twice and comparing the PNG **hashes**
  (byte-identical, not just "same size").
* **all six degrade.** A variant the theme does not specially tune still resolves
  through the `:root` defaults and the `[data-variant]` rules, so no variant is
  ever an empty stylesheet.
* **a variant never declares a colour.** No `[data-variant=…]` rule sets `color`
  or a colour-valued property to a literal: the decorative bands read
  `var(--vp-rule-ink)` / `var(--vp-card-ink)`. That is why the Q1 contrast gate
  cannot move because of a variant, and the assertion that proves it stays.
* **the spread is measured, not asserted by proxy.** `tests/test_themes.py`
  renders `quote-large` in all six variants, for three temperaments, and requires
  the max blank-band spread ≥ 25%. If the six ever collapse back into six
  spacings, that render assertion goes red even though "each overrides ≥1 axis"
  still passes.

```text
# one theme, two species — the deck-level attribute is the only difference
deck.scaffold({ path: "a.html", brief: "…", theme: "swiss-grid" })   # the user's picked theme
# then set data-variant on the deck root and re-render
#   <div class="deck" data-variant="brutalist">
```

## Card fields

| field | meaning |
|---|---|
| theme | the id used by `--theme` and stored in a deck's JSON |
| 中文名 | short Chinese name |
| 语气 | the voice / register to pick it for |
| display face | the headline typeface (`(body face)` = quiet themes that reuse the body face) |
| Strictly avoid | the theme's own anti-pattern, copied from its header comment |

### tech-share

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `tokyo-night` | 东京夜 | 冷蓝夜色，偏冷技术分享 | (body face) | warm whites, heavy saturation, serif display |
| `dracula` | 德古拉 | 高饱和暗紫，代码密集 | (body face) | light backgrounds, low-saturation greys, serif display |
| `gruvbox-dark` | 温暖复古 | 暖褐暗色，terminal 怀旧 | (body face) | cool blues, pure white text, tiny type |
| `catppuccin-mocha` | 摩卡 | 柔和暗色，长时间观看 | (body face) | pure black background, neon overload, light body text on light surfaces |
| `nord` | 北欧夜 | 清冷蓝灰，云与基础设施 | (body face) | warm oranges, pure black, high-saturation accents |
| `rose-pine` | 玫瑰松 | 柔粉暗色，设计+开发交界 | (body face) | neon saturation, pure black, generic corporate blue |
| `terminal-green` | 绿屏终端 | 磷光绿 CRT，黑客复古 | JetBrains Mono | non-mono body type, warm hues, anything that is not phosphor-toned |
| `blueprint` | 蓝图 | 工程网格，系统架构 | JetBrains Mono | warm colour, serif type, soft rounded corners |
| `deep-tech` | 深空科技 | 冷蓝紫光，克制的未来感 | Space Grotesk | pure black + pure white body text, stacked neon glows, decorative grid lines |
| `night-editorial` | 夜刊 | 暖黑底 + 衬线，深夜阅读 | Playfair Display | bright white backgrounds, fluorescent clashes, sans-serif headlines |
| `retro-tv` | 复古显像管 | 暖奶油 + 扫描线，怀旧叙事 | Playfair Display | cool modern blues, flat white, sharp sans headlines |

### exec

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `corporate-clean` | 企业净色 | 海军蓝，董事会级保守 | Inter | playful display faces, saturated gradients, oversized radii |
| `swiss-grid` | 瑞士网格 | 12 栏理性排版 | Inter | decorative colour, rounded cards, centred symmetric layouts |
| `arctic-cool` | 极地冷 | 蓝青石板灰，冷静分析 | (body face) | warm hues, heavy saturation, dark backgrounds |
| `catppuccin-latte` | 拿铁 | 柔和浅色，轻松技术 | (body face) | neon accents, pure black text, heavy shadows |
| `solarized-light` | 日光 | 低眩光，长时间工作坊 | (body face) | pure white, pure black, neon accents |
| `civic-service` | 公共服务 | 稳重清晰，政务民生 | Noto Sans SC | decorative illustration, playful display faces, low-contrast grey-on-grey |
| `clinical-calm` | 医疗薄荷 | 清新温和，健康医疗 | Inter | red-cross motifs, fear-marketing colours, icon clutter |
| `paper-ink` | 纸墨 | 暖白 + 衬线，克制的极简白 | Playfair Display | grey text on grey fill, more than three weights, decorative shadows |
| `data-report` | 数据报告 | 等宽标签 + 冷静表格色 | IBM Plex Mono | source-less fake precision, rainbow chart series, decorative full-bleed imagery |
| `minimal-white` | 极简白 | 强层级，不抢内容 | Inter | decorative borders, colour accents, heavy shadows |
| `engineering-whiteprint` | 工程白图 | 坐标纸 + 等宽，架构白皮书 | JetBrains Mono | decorative serif type, colour accents, rounded corners |
| `y2k-chrome` | 千禧铬 | 银面 + 彩虹，时尚复古 | Space Grotesk | matte flat surfaces, muted palettes, zero gloss |
| `cobalt-paper` | 钴蓝纸 | 奶油纸 + 电光钴蓝，咨询级克制 | Space Grotesk | a second accent hue, cobalt headlines, opaque cobalt borders, drop shadows on content |

### pitch

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `pitch-deck-vc` | 融资路演 | 白底蓝紫，YC 风 | Inter | busy decoration, dark backgrounds, more than one gradient accent |
| `aurora` | 极光 | 深空光晕，封面级 | (body face) | flat single-colour backgrounds, hard opaque borders, more than three accent hues |
| `glassmorphism` | 毛玻璃 | 多色光斑，Apple 式 | (body face) | opaque flat cards, hard borders, more than three glow hues |
| `vaporwave` | 蒸汽波 | 紫粉青，A E S T H E T I C | Space Grotesk | muted neutrals, sharp corners, corporate blues |
| `craft-market` | 手作市集 | 牛皮纸 + 大地色 | Space Grotesk | industrial cold grey, hard right angles, electronic blue |
| `menu-food` | 餐饮菜单 | 暖木 + 深底，食欲感 | Playfair Display | cold fluorescent colour, dense small type, cheap gold foil |
| `midcentury` | 世纪中期 | 芥末青橙，锐利几何 | Playfair Display | neon colour, glassmorphism, futuristic mono type |
| `soft-pastel` | 马卡龙 | 柔和三色，轻松发布 | (body face) | hard black outlines, saturated neon, heavy shadows |

### editorial

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `editorial-serif` | 杂志衬线 | 奶油底 Playfair | Playfair Display | sans-serif headlines, neon accents, rounded cards |
| `magazine-bold` | 杂志大标题 | 超大衬线 + 橙色 spot | Playfair Display | small headlines, muted palette, symmetric safe layouts |
| `japanese-minimal` | 和风极简 | 象牙白 + 朱红 | Noto Serif SC | saturated colour blocks, heavy shadows, western display faces |
| `noir-brass` | 深夜古典 | 高对比衬线 + 黄铜 | Playfair Display | bright white surfaces, neon colour, sans-serif display |
| `cjk-editorial` | 中文杂志体 | 宋体标题 + 黑体正文 | Noto Serif SC | sans-serif CJK headlines, gold-on-gold fuss, rounded cards |
| `retro-print` | 复古印刷 | 赭石 / 墨绿 / 油墨红 | Playfair Display | modern geometric sans mixed in, fluorescent saturation, rounded corners or soft shadows |
| `ink-wash` | 水墨 | 墨黑宣纸 + 朱砂点题 | Noto Serif SC | full-bleed heavy ink blocks, colour gradients, western display faces stealing the show |
| `news-broadcast` | 新闻播报 | 红条 + 大写标题 | Oswald | calm colours, sentence-case headlines, rounded cards |
| `ink-vellum` | 墨纸鹅绒 | 深蓝底 + 暖黄衬线，安静学术 | Cormorant Garamond | neon saturation, pure-black backgrounds, rounded pill cards, gradients used as decoration |

### social

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `xiaohongshu-white` | 小红书白 | 暖红 + 衬线标题 | Noto Serif SC | cold greys, heavy shadows, dark backgrounds |
| `rainbow-gradient` | 彩虹渐变 | 白底流动彩虹 | (body face) | monochrome restraint, dark backgrounds, heavy shadows |
| `sticky-notes` | 手写便签 | 便签黄 + 手写体标题 | Comic Sans MS | formal corporate navy, sharp right angles, dense small type |

### academic

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `academic-paper` | 学术论文 | 衬线正文 + 黑墨 | Latin Modern Roman | sans-serif display type, colour beyond ink blue/red, drop shadows |
| `lecture-notes` | 教育讲义 | 清晰层级 + 板书感重点 | Space Grotesk | wall-to-wall formulas with no margin, low-contrast yellow-on-white, more than two highlight colours |

### cyber

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `cyberpunk-neon` | 赛博霓虹 | 霓虹粉青 + 发光 | JetBrains Mono | pale pastels, soft serif type, anything that does not glow |
| `poster-acid` | 海报酸 | Archivo Black + 荧光黄 | Archivo Black | pastel tints, rounded corners, soft drop shadows, sentence-case headlines |
| `memphis-pop` | 孟菲斯 | 点阵背景 + 大字标题 | Archivo Black | muted greys, rounded glass, thin type |
| `neo-brutalism` | 新粗野 | 厚描边 + 硬阴影 | Archivo Black | soft shadows, pastel tints, thin hairlines |
| `bauhaus` | 包豪斯 | 几何 + 红黄蓝原色 | Archivo Black | gradients, rounded corners, low-contrast pastel palettes |
| `grotesk-bone` | 骨白 | Space Grotesk + 朱红 | Space Grotesk | filled accent cards, gradients, cream-on-cream text |
| `sunset-warm` | 暖阳 | 橘 / 珊瑚 / 琥珀 | (body face) | cool blues, muted greys, harsh contrast |
| `sharp-mono` | 锐利黑白 | 高对比 + 硬阴影 | Archivo Black | colour accents, rounded corners, gradients, thin type |
| `biennale-sun` | 双年展暖黄 | 暖羊皮纸 + 一抹日光黄，荷兰编辑式 | Instrument Serif | a second saturated hue, rounded corners, drop shadows, gradient text, bordered cards |
| `candy-block` | 糖果积木 | 糖果荧光 + 黑框硬影，创意工作室 | Archivo Black | rounded corners, blurred shadows, coloured borders, a sixth pastel |
| `cassette-cream` | 磁带奶油 | 奶油纸 + 六色缎带，复古日式目录 | Archivo Black | cold blue-grey surfaces, pure black ink, rounded pill cards, gradients as decoration |
| `chalk-pastel` | 粉笔糖霜 | 奶油底粉彩 + 墨线圆角，轻松友好 | Space Grotesk | sharp corners, hard flat shadows, neon saturation, a cold grey canvas |
| `civic-riso` | 民声胶印 | 奶油纸 + 钴蓝/信号红，民声海报 | Archivo Black | muted corporate blues, rounded pill cards, thin grey hairlines, drop shadows |
| `cobalt-trace` | 描图钴蓝 | 奶油描图纸 + 电光钴蓝，研究型杂志 | Playfair Display | a second ink hue, filled/rounded cards, drop shadows, colour used for emphasis instead of size or opacity |
| `coral-poster` | 珊瑚海报 | 奶油纸底 + 珊瑚红大字，杂志海报式品牌宣言 | Archivo Black | a second accent hue, tinted greys, drop shadows, timid type sizes |
| `corkboard-pastel` | 便签板 | 米白纸 + 六色便签，白板工作坊 | Playfair Display | dark grounds, neon saturation, dense data tables, hard geometric grids |
| `cream-riot` | 奶油海报 | 奶油底 + 四色硬边框，新粗野编辑 | Archivo Black | gradients, rounded cards, drop shadows, soft pastel restraint |
| `evergreen-press` | 常青印社 | 森林墨绿底 + 骨白衬线 + 单点锈红，双语报告 | Playfair Display | neon energy, pure-black canvases, rounded pill cards, gradients used as decoration |
| `gilt-briefing` | 金线情报 | 深海军蓝 + 暖奶油 + 古董金，克制的机构感 | Source Serif 4 | pure white text on navy, gold body text, rounded chrome, a second accent hue |
| `ivory-ledger` | 象牙账本 | 象牙纸全墨字，无彩学术 | Jost | colour accents, rounded pills, shadows, decorative gradients |
| `lemon-grid` | 柠檬网格 | 纸白 + 荧光柠檬，编辑式新粗野 | Space Grotesk | rounded corners, soft shadows, a second accent hue, sentence-case display |
| `longtable-rust` | 长桌铁锈 | 奶油纸 + 一抹铁锈红，温暖款待 | Archivo Black | a second accent hue, cold greys, sharp sans body type, glossy or elevated cards |
| `orbit-neon` | 像素轨道 | 深空蓝底 + 青/粉/黄霓虹，像素街机产品发布 | Archivo Black | flat pastel fills, soft shadows, two competing accents, rounded pill cards |
| `peach-indie` | 蜜桃独立 | 暖桃底 + 墨黑结构，独立创作者发布 | Archivo Black | cold institutional blues, hairline grey-on-grey, drop shadows, sterile white backgrounds |
| `pine-blush` | 松绿绯粉 | 奶油纸 + 森林绿 / 绯粉，克制社论 | Cormorant Garamond | neon saturation, blue accents, urgent sales energy, heavy drop shadows |
| `pinned-paper` | 别针纸页 | 黄纸 + 钴蓝墨 + 安全别针，田野笔记 | Caveat | flat cartoon yellow, blurred shadows, red outside the stamp and negative pill, radius above 4px |
| `pixel-desktop` | 像素桌面 | 银灰窗口 + 深蓝标题栏 + 青绿，90 年代桌面季度汇报 | Archivo Black | soft shadows, rounded pill cards, gradients as decoration, a second accent hue |
| `press-fire` | 油墨橙报 | 近黑油墨 + 一发橙，抗议海报大字 | (body face) | a second accent hue, cream headlines on orange, rounded cards, drop shadows on content |
| `rawgrid-offset` | 生格子 | 白底墨黑粗框 + 粉/鼠尾草色块，直给 | Space Grotesk | soft shadows, rounded corners, muted pastel-only palettes, thin hairlines where a hard rule belongs |
| `riso-khaki` | 孔版卡其 | 卡其纸 + 森林绿，孔版印刷 | Bebas Neue | digital gloss, neon saturation, translucent glass, rounded cards |
| `sage-grain` | 鼠尾草纹 | 深鼠尾草绿底 + 骨白纸 + 焦橙，材质感中世现代 | Space Grotesk | cool greys, neon saturation, pure black, glossy gradients, hard shadows |
| `stencil-earth` | 刻版土色 | 骨纸 + 六色大地块面，档案级刻版 | Archivo Black | digital-native gloss, neon saturation, soft rounded pastels, thin delicate hairlines |
| `stone-monograph` | 石印档案 | 暖砂岩纸 + 石墨五阶，古典衬线档案 | Playfair Display | a populist accent hue, bold Playfair, rounded rectangles, drop shadows, more than two compass rings per page |
| `studio-volt` | 伏特工作室 | 近黑底 + 电光黄，时装大片式 | Archivo Black | mid greys, a second bright hue, rounded cards, quiet low-contrast body text |
| `tritone-blush` | 三色深酒 | 勃艮第底 + 腮红粉/奶油黄三色，文学刊物 | Instrument Serif | a fourth colour, neutrals or greys, sans display headlines, rounded content blocks |
| `vermilion-poster` | 朱红海报 | 白纸 + 单一火红，海报级大字宣言 | Archivo Black | a second display weight, blue accents, rounded cards, drop shadows on content |
| `emerald-masthead` | 祖母绿刊头 | 纸底 + 海军蓝 + 祖母绿，杂志封面级 | Playfair Display | a second saturated hue, emerald headlines, rounded cards, soft pastel tints, decorative gradients |
| `midnight-rose` | 午夜玫瑰 | 近黑底 + 热粉 + 珍珠纸，深夜奢华 | Playfair Display | a second accent hue, light backgrounds, pure-white text, rounded pill cards, gradient decoration |
| `pastel-capsule` | 软糖胶囊 | 暖骨白 + 全谱马卡龙，模块化胶囊形 | Playfair Display | a second metallic accent, hard black borders, drop shadows on content, more than three pastel pops on one page |
| `sage-paper` | 鼠尾草纸 | 暖纸底 + 鼠尾草/腮红/柠檬，周日别刊 | Playfair Display | high-saturation accents, pure black ink, sharp industrial corners, a second warm hue competing with the sage |

### Promoted full-deck skins

Forty-two of the 53 skins extracted from the full-deck library (retired in D13, lane D2,
2026-10-05; 11 palette-and-display twins were dropped in lane D7) join the
catalogue as ordinary themes: same contract, same `--vp-*` layer, same six variants.
They are grouped here by the visual-style category they were filed under.

Those 11 dropped twins were exact palette + display-face copies of an older theme; their
decks now point at the kept theme (`deck → theme`): `agency-pitch` → `candy-block`,
`biennale-sun`'s twin `exhibition-programme` → `biennale-sun`, `classroom-planner` →
`chalk-pastel`, `venture-update` → `coral-poster`, `studio-credential` → `cream-riot`,
`research-synthesis` → `ivory-ledger`, `product-pitch` → `lemon-grid`, `product-retro` →
`orbit-neon`, `pixel-review` → `pixel-desktop`, `zine-profile` → `riso-khaki`,
`studio-brief` → `sage-grain` (see `THIRD-PARTY.md` for the upstream source of each).

**minimal-light**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `course-lesson` | 课程讲义 | 极简白 · 纸白底 + 墨绿/琥珀，友好学术讲义 | Playfair Display | cold greys, heavy saturation, dark backgrounds, more than two accents |
| `roadmap-plan` | 路线图 | 极简白 · 白底清爽网格 + 高亮，产品路线图 | Inter | decorative colour, rounded cards, centred symmetric layouts, heavy shadows |

**dark-tech**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `developer-guide` | 开发者指南 | 暗色科技 · 深色底 + 紫渐层，开发者文档 | Inter | light backgrounds, low-saturation greys, warm hues, serif display |
| `graph-explainer` | 图谱讲解 | 暗色科技 · 深空底 + 青/橙/绿霓虹，知识图谱 | Inter | flat single-colour backgrounds, hard opaque borders, more than three accent hues |
| `keynote-minimal` | 极简主题演讲 | 暗色科技 · 多背景单色，大字极简 | Inter | decorative borders, colour accents, heavy shadows, a second display face |
| `tech-talk` | 技术分享 | 暗色科技 · 深色底代码前倾，技术分享 | Inter | light backgrounds, low-saturation greys, warm hues, serif display |
| `terminal-review` | 终端复盘 | 暗色科技 · 暗终端 + 霓虹绿青 + 扫描线 | JetBrains Mono | non-mono body type, warm hues, anything that is not phosphor-toned |

**cyber-neon**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|

**editorial**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `advisory-review` | 咨询评审 | 杂志编辑 · 暖砂岩纸 + 石墨灰，古典衬线咨询报告 | Playfair Display | cold greys, loud accents, rounded corners, drop shadows |
| `after-hours-editorial` | 夜班社论 | 杂志编辑 · 近黑底 + 热粉，深夜编辑刊物 | Playfair Display | light grounds, muted pinks, pure-white text, rounded pill cards |
| `agency-showreel` | 工作室片单 | 杂志编辑 · 近黑底 + 电光黄，作品集放映 | Archivo Black | mid greys, a second bright hue, rounded cards, quiet body text |
| `brand-manifesto` | 品牌宣言 | 杂志编辑 · 墨黑底 + 一发橙，宣言海报大字 | Archivo Black | a second accent hue, cream headlines on orange, rounded cards, drop shadows |
| `brand-narrative` | 品牌叙事 | 杂志编辑 · 森林墨绿底 + 骨白衬线，品牌叙事 | Playfair Display | neon saturation, pure-black canvases, rounded pill cards, decorative gradients |
| `case-study` | 客户案例 | 杂志编辑 · 暖白纸 + 锈红点缀，编辑感案例 | Inter | cold greys, loud saturated accents, rounded cards, flat hierarchy |
| `civic-platform` | 民声平台 | 杂志编辑 · 奶油纸 + 钴蓝/信号红，民声宣言 | Archivo Black | muted corporate blues, rounded pill cards, thin grey hairlines, drop shadows |
| `editorial-essay` | 长文社论 | 杂志编辑 · 深蓝底 + 暖黄衬线，论文式随笔 | Cormorant Garamond | neon saturation, pure-black backgrounds, rounded pill cards, decorative gradients |
| `field-report` | 田野记录 | 杂志编辑 · 黄纸 + 钴蓝墨 + 别针，田野笔记 | Space Grotesk | flat cartoon yellow, blurred shadows, red outside the stamp, radius above 4px |
| `founder-demo-day` | 创始路演 | 杂志编辑 · 白底墨黑结构 + 粉/鼠尾草块，Demo Day | Space Grotesk | soft shadows, rounded corners, muted pastel-only palettes, thin hairlines |
| `heritage-brief` | 遗产档案 | 杂志编辑 · 骨纸 + 大地色块，档案刻版 | Archivo Black | digital-native gloss, neon saturation, soft rounded pastels, delicate hairlines |
| `leadership-review` | 领导评审 | 杂志编辑 · 纸底 + 海军蓝 + 祖母绿，管理层复盘 | Playfair Display | a second saturated hue, emerald headlines, rounded cards, soft pastel tints |
| `magazine-issue` | 杂志专号 | 杂志编辑 · 酒红底 + 腮红/奶油黄，文学专号 | Playfair Display | a fourth colour, neutrals or greys, sans display headlines, rounded blocks |
| `manifesto-poster` | 宣言海报 | 杂志编辑 · 白纸 + 单一火红，宣言大字 | Archivo Black | a second display weight, blue accents, rounded cards, drop shadows on content |
| `product-catalogue` | 产品目录 | 杂志编辑 · 暖奶油纸 + 深棕墨缎带，复古目录 | Archivo Black | cold blue-grey surfaces, pure black ink, rounded pill cards, decorative gradients |
| `research-brief` | 研究简报 | 杂志编辑 · 纸质底衬线，白皮书摘要 | Playfair Display | sans-serif headlines, neon accents, rounded cards, decorative shadows |
| `research-debrief` | 研究复盘 | 杂志编辑 · 暖纸底 + 鼠尾草/腮红/柠檬，编辑式复盘 | Playfair Display | high-saturation accents, pure black ink, sharp industrial corners, a second warm hue |
| `studio-readout` | 季度复盘 | 杂志编辑 · 暖纸底 + 森林绿/绯粉，编辑式复盘 | Cormorant Garamond | neon saturation, blue accents, urgent sales energy, heavy drop shadows |
| `trend-bulletin` | 趋势简报 | 杂志编辑 · 奶油描图纸 + 电光钴蓝，研究型杂志 | Playfair Display | a second ink hue, filled/rounded cards, drop shadows, colour used for emphasis |

**retro**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|

**handdrawn**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `workshop-board` | 工作坊白板 | 手绘自然 · 米白纸 + 六色便签，白板工作坊 | Playfair Display | dark grounds, neon saturation, dense data tables, hard geometric grids |

**warm**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `brand-launch` | 品牌发布 | 暖色调 · 暖骨白 + 马卡龙色块，轻松品牌发布 | Playfair Display | hard black outlines, saturated neon, heavy shadows, two competing accents |
| `indie-launch` | 独立发布 | 暖色调 · 暖桃底 + 墨黑，独立创作者发布 | Archivo Black | cold institutional blues, hairline grey-on-grey, drop shadows, sterile white |
| `safety-review` | 安全警示 | 暖色调 · 白底红/琥珀，警示高对比 | Inter | cold institutional blues, decoration that buries the warning, low-contrast grey |
| `supper-table` | 长桌晚宴 | 暖色调 · 奶油纸 + 铁锈红，温暖款待 | Archivo Black | a second accent hue, cold greys, sharp sans body type, glossy or elevated cards |

**social**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `lifestyle-notes` | 生活方式图文 | 社交图文 · 暖桃粉彩大色块，社媒图文 | Playfair Display | cold greys, heavy shadows, dark backgrounds, high-saturation clashes |
| `social-note-white` | 白底图文 | 社交图文 · 白底杂志风，社媒图文 | Inter | cold greys, heavy shadows, dark backgrounds, dense small type |

**business**

| theme | 中文名 | 语气 | display face | Strictly avoid |
|---|---|---|---|---|
| `business-case` | 商业提案 | 商务专业 · 白底 + 蓝绿商务，立项提案清晰层级 | Inter | playful display faces, saturated gradients, oversized radii, low-contrast grey |
| `competitive-teardown` | 竞品拆解 | 商务专业 · 白底高对比红绿，竞品分析 | Inter | decorative colour, rounded cards, centred symmetric layouts, soft shadows |
| `data-story` | 数据叙事 | 商务专业 · 白底 + 强强调色，数据故事 | Inter | source-less fake precision, rainbow chart series, decorative full-bleed imagery |
| `intelligence-brief` | 情报简报 | 商务专业 · 深海军蓝 + 暖奶油 + 古董金，机构简报 | Playfair Display | pure white text on navy, gold body text, rounded chrome, a second accent hue |
| `investor-pitch` | 融资路演 | 商务专业 · 白底蓝紫，YC 风路演 | Inter | busy decoration, dark backgrounds, more than one gradient accent, small type |
| `launch-keynote` | 产品发布 | 商务专业 · 白底 + 橙渐层，产品发布会 | Inter | busy decoration, dark backgrounds, more than one gradient accent, timid type |
| `market-outlook` | 市场展望 | 商务专业 · 奶油纸 + 电光钴蓝，咨询展望 | Space Grotesk | a second accent hue, cobalt headlines, opaque cobalt borders, drop shadows |
| `system-blueprint` | 系统蓝图 | 商务专业 · 奶油纸 + 建筑蓝图网格，架构白皮书 | Inter | decorative serif type, colour accents, rounded corners, faint low-contrast rules |
| `weekly-status` | 周报 | 商务专业 · 白底商务清晰，周报汇报 | Inter | playful display faces, saturated gradients, oversized radii, low-contrast grey |

## Two axes, not one

Colour is the obvious axis and the least important one. What makes a set of
slide sets look like each other is the **type**: 114 of the 128 themes carry their
own display face (Archivo Black / Playfair Display / JetBrains Mono / Space
Grotesk / IBM Plex Mono / Noto Serif SC), while the 14 quiet themes reuse the
body face and differ only through scale, tracking and palette. When the brief
wants slides that do not look generic, pick from the themes whose display face
is distinct; the quiet ones are the safe options.

## How to apply

The tool inlines the theme's tokens into the deck's single `<style>`
block, so a finished file carries no stylesheet link:

```text
deck.themes()                              # no argument -> the visual-style categories (id/label/note/count/sample)
deck.themes({ category: "editorial" })     # -> that category's tiers (id/label/note/count/sample)
deck.themes({ category: "editorial", tier: "magazine" })  # -> that tier's themes (slug/note)
deck.preview({ themes: ["japanese-minimal", "editorial-serif"] })   # one self-contained cover HTML per theme (default), shown as a card
deck.scaffold({ path: "slides.html", theme: "japanese-minimal", emphasis: "data" })  # uses the picked slug verbatim
```

**Show the whole tier; the user chooses.** Call `deck.themes { category }` to list the category's
**tiers**, choose one with the user, then `deck.themes { category, tier }` lists **every** theme in
that tier and `deck.preview` renders them all — each becomes an HTML card the user opens in the
slides editor. There is **no hard-coded word list and no scoring to consult**; if the user described
what they
want, say which cover you would suggest and why, but the choice is the user's. When the user hands
the choice back (「你决定 / 随便」) draw one theme **uniformly at random** out of all 128, render that one
cover, and build with it — it is your pick, not the user's, and you say so.

A theme is a **combination**, not a frozen deck: the picker locks the **skin**
(one of the 128 themes) and the **narrative emphasis**, while `deck.scaffold`'s
`planPages` composes the page sequence live from all 37 families — so the same
skin yields thousands of different layouts. That is why the picker previews are
covers (the look) and never whole decks (a layout that is not yours). The
`deck.themes` → `deck.themes {category}` → `deck.themes {category,tier}` → `deck.preview` →
user-confirm flow is in SKILL.md §Style;
handing the choice back still goes through `deck.preview` — choose **one** theme
**uniformly at random out of all 128**, render that one theme's cover,
`artifact.import` the HTML, build with that slug, and say which you picked (it is
your pick, not the user's — say so). Only an
unattended run may omit `theme` and let the engine pick. List the
categories and tiers in the catalogue's own order
with their neutral notes — never rank a favourite first. When nobody is present
(a scheduled / background run) do not invent a theme and never claim the user chose
one: omit `theme` and let the engine auto-pick, then state 「这套自动挑了 <theme>，要换风格说一声」.
Passing `theme` reports `themeSource: 'picker'` only after `deck.preview` rendered that slug in
this session and the user confirmed it; an un-previewed slug is refused with `E_THEME_NOT_CHOSEN`
(SKILL.md §Style hard rules). A theme remembered from an earlier deck is not such a cover.

Themes only override the `:root` tokens in `assets/base.css`. Never edit a theme
to adjust one page—change the page's markup instead (or set `data-variant`, which
is a per-deck knob rather than a per-page one).

## How to write a new theme

A new theme is a copy of an existing file plus its own decisions, in this order:

1. **Copy a neighbour, rename it.** `cp assets/themes/grotesk-bone.css
   assets/themes/my-theme.css`. The file name (minus `.css`) is the id used by
   `--theme`, the tool's theme catalog and the column this catalog checks, so no other
   registry needs touching. `tests/test_themes.py` picks it up by globbing.
2. **Set the palette.** Every token: backgrounds/surfaces/ink, accents, semantic
   colours, `--grad`/`--grad-soft` (two stops and an angle only — a 3-stop
   gradient silently flattens in the PPTX export), radius and shadow.
3. **Set the type.** An explicit `--font-display` (distinct from `--font-body`
   if you want the theme to read as designed rather than quiet), `--font-body`
   ending in a CJK family, `--fs-h1`, `--tracking-display`, and the
   `--chart-1`…`--chart-4` series.
4. **Set the layout language.** The `--vp-*` block must (a) keep the theme's own
   `.slide` padding / divider width / radius as the **defaults**, so an unset
   deck is unchanged, and (b) give each of the six frozen variants its own
   values. Copy the six `[data-variant=…]` lines and re-tune them to the theme's
   temperament. A variant must be a *design language*, not a nudge: across the
   six, `--vp-pad-x` spans ≥96px, the display scale spans ≥1.15× (body ≥1.10×,
   never below 16px), a radius reaches ≤4px and ≥20px, at least one variant adds
   a decoration and one adds none, and the rendered blank-band spread is ≥25%.
   `tests/test_themes.py` measures all of that on `quote-large`, so a theme
   whose six variants only differ by padding fails the render assertion. Do not
   add a seventh value, rename one, or let a variant declare a colour — the
   vocabulary is frozen and linted.
5. **Write the `Strictly avoid:` line.** One line in the header comment naming
   the trap this theme must not fall into.
6. **Run the gates.** The theme file must pass the dev/CI oracle's lint plus
   `tests/test_themes.py`. `tests/test_themes.py` proves the axes,
   the six variants, the unchanged palette digest, the safe-area/scale/radius/
   decoration spans and the rendered density spread.
   Two different variants of the new theme must render to measurably different
   `review render` geometry; if they do not, the axis you tuned is not wired.

Keep each theme under ~120 lines and prefer tokens to new selectors. Only use a
face that `assets/fonts.css` imports or a system family.
