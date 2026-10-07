# 参考地图（fatiao-slides）

本文件是 `fatiao-slides` 技能的**参考地图**：每个参考文件「什么时候读、一句话作用」。
`SKILL.md` 只放主干；细节按需读下面这些。

> 纪律：`SKILL.md` 的**必需步骤**只能依赖 `node` + 普通文件读写。下表中「宿主增强」那一行是**可选**的。

## 1. 工具链与工程契约

| 文件 | 什么时候读 | 作用 |
|---|---|---|
| `bootstrap.md` | 开始前探测工具链、或 node/npm 缺失 / 装不上时 | 检测 → 自动安装 → 自验 → 脚手架 → 安装校验 / 失败降级的完整手册。 |
| `workspace-contract.md` | 判断「某目录算不算 fatiao Slides 工程」、要起服务 / 打包时 | 工程 marker、端口归属、各 npm 命令职责、失败提示的**唯一权威口径**。 |
| `host-adapters.md` | 运行在带宿主的桌面应用里，想知道「能多做点什么」时 | 可选宿主增强 vs. 无宿主等价做法的逐条对照。 |

## 2. 编写参考 —— 工作流（上游五个技能）

| 文件 | 什么时候读 | 作用 |
|---|---|---|
| `authoring/create-slide.md` | 要**起草**一套新幻灯片时 | 从零到第一版页面的工作流。 |
| `authoring/slide-authoring.md` | 要**撰写 / 修改**具体页面时 | fatiao Slides 工程里写页面的技术参考。 |
| `authoring/create-theme.md` | 要做 / 改**主题包**时 | theme bundle 的结构与做法。 |
| `authoring/apply-comments.md` | 要应用**批注 marker** 时 | 按用户批注改稿。 |
| `authoring/current-slide.md` | 用户说「这一页 / 这个元素」时 | 解析「用户此刻在看哪一页 / 哪个元素」。 |

## 3. 编写参考 —— Primitive（7 个）

| 文件 | 什么时候读 | 作用 |
|---|---|---|
| `authoring/design-system.md` | 要用设计令牌时 | `design` const + `var(--osd-X)`。 |
| `authoring/assets.md` | 要放图片 / 视频 / 图片占位时 | Assets 与图片占位。 |
| `authoring/webfonts.md` | 要引字体时 | Webfonts 的引入方式。 |
| `authoring/page-numbers.md` | 要页码时 | `useSlidePageNumber`。 |
| `authoring/steps.md` | 要做逐步揭示时 | `<Steps>` / `<Step>`。 |
| `authoring/transitions.md` | 要做页间转场时 | `SlideTransition`。 |
| `authoring/morph.md` | 要做形变转场时 | `MorphElement`。 |

## 4. 技能自带的脚本（`../scripts/*.mjs`，纯 Node 零依赖）

| 文件 | 什么时候跑 | 作用 |
|---|---|---|
| `../scripts/detect-toolchain.mjs` | 每次开工第一步 | 探测 node / npm\|pnpm / git 与版本门。 |
| `../scripts/toolchain-guide.mjs` | 缺工具链、要自动装好时 | 三平台顺序安装 + 自验（`--install`）；`--dry-run` 只打印将执行什么。 |
| `../scripts/scaffold-workspace.mjs` | 生成工程骨架时 | `npx @open-slide/cli init` 的封装 + 校验 + 把自带品牌入门模板换成发条入门页。 |
| `../scripts/doctor.mjs` | 工程起不来 / 要体检时 | 检查工程 marker、依赖、运行时游标。 |
| `../scripts/portability-audit.mjs` | 改动技能树后 | 可移植性守门器：扫宿主耦合 token。 |

## 5. 测试（`../tests/*.mjs`，纯 Node 零依赖）

| 文件 | 作用 |
|---|---|
| `../tests/detect.test.mjs` | `detect-toolchain.mjs` 的自跑自断言单测。 |
| `../tests/toolchain.test.mjs` | `toolchain-guide.mjs` 的自动安装计划 / 自验语义单测。 |
| `../tests/scaffold.test.mjs` | `scaffold-workspace.mjs` 的自跑自断言单测（含 init 后品牌模板被换掉）。 |
| `../tests/onboarding.test.mjs` | 发条入门页资产：TSX 解析 + 页约定 + 铺设/删品牌模板的判据。 |
| `../tests/portability.test.mjs` | 可移植性门（含负向对照）+ SKILL.md 元数据断言。 |
| `../fatiao-slides.selfcheck.mjs` | 自检入口：收集并逐个跑 `tests/*.mjs`。 |
