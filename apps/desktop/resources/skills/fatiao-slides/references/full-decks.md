# Full-Slides Templates

Self-contained multi-slide HTML slides under `templates/full-decks/<name>/`. Each folder contains:

- `index.html` — complete multi-slides (cover / section / content / code / chart or diagram / CTA / thanks, 7+ slides)
- `style.css` — scoped with `.tpl-<name>` class prefix so multiple templates can coexist
- `README.md` — short rationale, inspiration, and use guidance

All templates pull the shared `assets/fonts.css`, `assets/base.css`, and `assets/runtime.js` from the skill root.

Use these when you want a coherent, opinionated look for an entire slides — not a mix-and-match of layouts. Each template is visually distinctive enough to be identified at a glance.

---

## 1. social-note-white — 白底杂志风

- **Source inspiration:** `20260409 升级版知识库/小红书图文/v2-白底版/slide_01_cover.html` + `20260412-AI测试与安全/html/xhs-ai-testing-safety-v2.html`
- **Key visual traits:** pure-white background, top 10-color rainbow bar, 80-110px display headlines, purple→blue→green→orange→pink gradient text, macaron soft-card set (soft-purple/pink/blue/green/orange), black-on-white `.focus` pills, hero quote box.
- **When to use:** dual-purpose XHS image + horizontal slides; dense text with strong emphasis; Chinese-first audience.
- **Path:** `templates/full-decks/social-note-white/index.html`

## 2. graph-explainer — 暗底知识图谱

- **Source inspiration:** `20260413-graphify/ppt/graphify.html`
- **Key visual traits:** `#06060c→#0e1020` deep-night gradient, drifting blur orbs, SVG force-directed graph overlay on cover, rainbow-shift gradient headlines, JetBrains Mono command-line glow, glass-morphism cards (warm/blue/green/purple/danger). Accent palette: amber `#e8a87c`, mint `#7ed3a4`, mist-blue `#7eb8da`, lilac `#b8a4d6`.
- **When to use:** dev-tool / CLI / knowledge-graph / data-viz launches; live-demo slides that want an "AI-native + sci-fi + warm" vibe.
- **Path:** `templates/full-decks/graph-explainer/index.html`

## 3. system-blueprint — 奶油蓝图架构

- **Source inspiration:** `20260405-Karpathy-知识库/20260405 架构图v2.html`
- **Key visual traits:** cream paper `#F0EAE0` base, single rust accent `#B5392A`, 48px blueprint grid mask, hard 2px black border cards, pipeline step-boxes with one hero raised, right-side rust insight callout, Playfair serif big numbers, SVG dashed feedback-loop arrows. Zero gradients, zero soft shadows.
- **When to use:** system architecture diagrams, data-flow maps, engineering white-papers; you want a serious, printable, README-friendly feel.
- **Path:** `templates/full-decks/system-blueprint/index.html`

## 4. terminal-review — 暗终端 honest-review

- **Source inspiration:** `20260414-hermes-agent/ppt/hermes-record.html` + `hermes-vs-openclaw.html`
- **Key visual traits:** `#0a0c10` black, 56px cyber grid + CRT vignette + scanlines, window traffic-light chrome, `$ prompt` command-line headlines, mint-green `#7ed3a4` glow big text, JetBrains Mono throughout, stroke-only bar charts, blinking cursor, amber/green/red tag hierarchy, dark code box.
- **When to use:** reviews of CLI / agent / dev tools with trace, diff, and benchmarks; when you want the "honest technical reviewer" voice.
- **Path:** `templates/full-decks/terminal-review/index.html`

## 5. developer-guide — GitHub 暗紫渐变

- **Source inspiration:** `20260406-obsidian-claude/slides.html`
- **Key visual traits:** GitHub-dark `#0d1117`, purple+blue radial ambient plus 60px masked grid, center-aligned layout, purple pill tags, three-stop gradient text `#a855f7→#60a5fa→#34d399`, GitHub-ish code palette (`#010409` bg + purple/blue/orange/green tokens), purple-left-border highlight block.
- **When to use:** developer workflow / MCP / Agent / dev-tool tutorials; feels like GitHub Blog / Linear Changelog; config + steps heavy content.
- **Path:** `templates/full-decks/developer-guide/index.html`

## 6. safety-review — 红琥珀警示

- **Source inspiration:** `20260412-AI测试与安全/html/xhs-ai-testing-safety-v2.html`
- **Key visual traits:** top and bottom 45° red-black hazard stripes, red strike-through negation headlines, L1/L2/L3 green/amber/red tier cards, alert-box with circular status dot, policy-yaml code block with red left border and `bad` keyword highlighting, red/green checklist, Q1 incident stacked bar chart.
- **When to use:** safety / risk / incident post-mortem / red-team / pre-launch AI review / policy-as-code; when the audience needs to feel "this is serious, don't skim".
- **Path:** `templates/full-decks/safety-review/index.html`

## 7. lifestyle-notes — 柔和马卡龙慢生活

- **Source inspiration:** `20260412-obsidian-skills/html/xhs-obsidian-skills.html` + pastel patterns shared with `20260409` v2-白底版
- **Key visual traits:** cream `#fef8f1` base, three soft blurred blobs, Playfair italic serif display headlines mixed with sans body, full-color 28px rounded macaron cards (peach / mint / sky / lilac / lemon / rose), italic Playfair `01-04` numerals, SVG donut chart, chip+page topbar.
- **When to use:** lifestyle / personal-growth / slow-living / emotional content; when you want a "magazine, handmade, not-so-techy" feel; themes like rest, pause, softness.
- **Path:** `templates/full-decks/lifestyle-notes/index.html`

## 8. keynote-minimal — 8 色极简

- **Source inspiration:** `20260405-Karpathy-知识库/20260405 演示幻灯片【方向键版】.html`
- **Key visual traits:** 8 slides each on its own mono background (indigo / cream / crimson / emerald / slate / violet / white / charcoal), each with its own accent color, 160px display headline + 4px stubby accent line divider, arrow `→` prefixed Mono list, bottom-left `← →` kbd hint plus bottom-right page label, huge breathing negative space.
- **When to use:** keynote-style minimalist talk where you have something to say and not much to show; one idea per slide; talks / launches / public presentations.
- **Path:** `templates/full-decks/keynote-minimal/index.html`

---

## Scenario slides (generic, reusable)

These are not extracted from a single source — they are generic scaffolds for the most common presentation jobs. Each is visually distinctive and content-rich out of the box.

| # | Name | Slides | Feel | When to use |
|---|---|---|---|---|
| 9  | `investor-pitch`       | 10 | White + blue→purple gradient, YC/VC vibe, big numbers, traction chart | Fundraising, startup pitch, investor meeting |
| 10 | `launch-keynote`   | 8  | Dark hero + light content, warm orange→peach, feature cards, pricing tiers, CTA | Announcing a product, launch keynote |
| 11 | `tech-talk`     | 8  | GitHub-dark, JetBrains Mono, terminal code blocks, agenda + Q&A | 技术分享, internal tech talk, conference talk |
| 12 | `weekly-status`    | 7  | Corporate clarity, 8-cell KPI grid, shipped list, 8-week bar chart, next-week table | 周报, team status update, business review |
| 13 | `course-lesson`    | 7  | Warm paper + Playfair serif, persistent left sidebar of learning objectives, MCQ self-check | 教学模块, online course, workshop module |
| 14 | `data-story`            | 8  | White + a single blue accent (#2f5bff), oversized figures, 5 inline SVG figures | 数据分析汇报, 增长复盘, metrics readout |
| 15 | `research-brief`        | 8  | Warm paper + dark-oxide serif (Playfair / Noto Serif SC), restrained 1px-grid figures | 白皮书摘要, 调研报告, 用户研究 |
| 16 | `business-case`         | 8  | Corporate white + blue (#1d4ed8), KPI cells, comparison table, breakeven line | 立项评审, 预算申请, 商业提案 |
| 17 | `case-study`            | 9  | Editorial warm paper + terracotta serif, hero KPI results, a full-bleed pull quote | 客户案例, 成功故事, battlecard 长版 |
| 18 | `competitive-teardown`  | 9  | Black/white research-page, verdict red + win green, 7-row feature table | 竞品分析, 市场对标, 定价评审 |
| 19 | `roadmap-plan`          | 9  | Near-white grid, cool-blue timeline, one amber flag for public commitments | 年度/季度路线图, 产品规划, 跨团队排期 |

This catalog is **slides only** (16:9, `1920×1080`); a portrait page (3:4, e.g. an 小红书 图文 card) is
**not** a slide and must not be used here (SKILL.md §Scope).

Each folder: `index.html`, scoped `style.css` (prefixed `.tpl-<name>`), `README.md`.


---

## Authoring notes

- Every template scopes its CSS under `.tpl-<name>` so two or more templates can load on the same page without collisions.
- Swap demo content, but keep the structural classes — they are what gives each template its identity.
- The shared runtime (`assets/runtime.js`) is inlined into the single file, so you don't need to add any JS: it fits the canvas to the viewport, keeps `.slide.is-active` in sync with the URL hash `#/N`, and manages the progress bar.
- Charts are native inline `<svg>` built from the data (H7), with the real number in a `<text>` node or in a `<table>` beside the figure. Do **not** swap them for `chart.js` / `echarts` (or any other CDN library): they render to `<canvas>`, which H2 rejects and the export cannot serialize — the numbers would reach neither the PDF nor the PPTX.
