---
name: open-slide
description: Use when the deliverable is a slide deck / presentation — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 演讲稿 — authored as React pages in an open-slide workspace (slides/<id>/index.tsx, 1920x1080). Covers the whole path — toolchain check, npx @open-slide/cli init scaffolding, first npm install, authoring pages, themes, speaker notes, and open-slide build. Works with any coding agent; no editor plugin required. Not for long-form documents (fatiao-docs), tabular data (fatiao-sheets), or infographics / posters / promo images (html-promo-assets).
---

# open-slide — 用 React 写幻灯片（可移植，无宿主依赖）

本技能把「一套幻灯片」做成一个 **open-slide 工程**：每个页面 = 一个 React 文件夹，
画布固定 1920×1080。技能只依赖 **node**；在没有宿主工作台的通用 coding agent
里，所有必需步骤都能逐步走完（宿主能力只作锦上添花，见 §5）。

## 0. 何时用 / 何时不用

**用**（触发）：交付物是一套**幻灯片 / 演示 / deck / keynote / pitch deck / 演讲稿**，
需要在浏览器里放、可导航、可逐步揭示、有主题与演讲者备注。

**不用**（边界）：

- 长文档、报告、白皮书 → 用同类「长文档」技能；
- 表格 / 电子表格 / 数据表 → 用同类「表格」技能；
- 信息图 / 海报 / 宣传图 → 用 `html-promo-assets`。

> **移植性备注**：description 末尾 `Not for …` 里提到的两个同类技能名（长文档类 `fatiao-docs` 与表格类 `fatiao-sheets`）
> 只是**「同类技能边界指路」**——它们在不装宿主技能套件的机器上**并不存在**。
> **若这些技能不存在，忽略该边界**：本技能自身不依赖它们，只管 slides / deck / presentation。

## 1. 五分钟上手（portable path，无宿主工作台也能跑）

```bash
# 1) 探测工具链：node / npm|pnpm / git 各是什么版本，缺什么会直接告诉你
node scripts/detect-toolchain.mjs

# 2) 生成工程骨架（内部即 npx @open-slide/cli init）
node scripts/scaffold-workspace.mjs --dir <name>
#    等价于：npx --yes @open-slide/cli@2 init <name> --no-install --no-git
#    目标目录已在别的 git 仓库内时，默认 --no-git（别让 init 乱建仓库）。

# 3) 写页面：slides/<kebab-id>/index.tsx（见 references/authoring/create-slide.md）

# 4) 装依赖并起服务
cd <name> && npm install
npm run dev      # → 从它实际打印的输出里读回 URL，原样报告给用户
npm run build    # → 产出 dist/（静态站，无宿主时的交付物）
```

要点：**不要猜端口**。`npm run dev` 启动后会由 CLI 打印实际地址，技能**必须把该地址原样读回并报告**。

## 2. 工具链引导（缺 node / 缺 npm / 装不上时怎么办）

详见 `references/bootstrap.md`。要点：

- **版本门**（与 open-slide 的 `engines` 一致）：`node` 满足 **`^20.19.0 || >=22.12.0`**；可用 `npm` 或 `pnpm`（二选一），必要时需要 `git`（缺失不阻塞）。
- 本技能负责**检测 → 引导安装 → 脚手架 → 安装校验 / 失败降级**。
- **不静默安装**；**无用户明示不跑 `sudo`**。含 `sudo` 的命令由**用户在自己终端**手动执行，技能不代跑。

## 3. 工程契约（marker / 端口 / 命令 / 失败提示）

详见 `references/workspace-contract.md`。以下是硬口径：

- **工程判据（唯一）**：会话目录下**同时**存在 `open-slide.config.ts` **且** `slides/` 目录，才算一个 open-slide 工程。
  **不要**加别的判据，也不要用「目录名像不像」「有没有 dist」之类去猜。
- **端口不得假设**：地址由 open-slide CLI 决定，技能**不得硬编码任何端口**。正确做法：起 `npm run dev` →
  从输出里**读回实际 URL**（形如 `http://localhost:<port>/`）→ **原样**报给用户；**每轮重新读**，不复用上一轮的地址。
- **启动方式**：用 `npm run dev`；**绝不传 `--host`**（那会把 dev server 暴露到网络，默认只监听 loopback 才是对的）；
  **绝不传 `--open`**（视图由宿主 / 用户自己开）。端口冲突时用 `npm run dev -- -p <free>`。
- **skills drift 检查**：首装 / 升级后跑一次 `npm run sync:skills`（可先 `--dry-run` 预览），把 `@open-slide/core`
  的上游技能同步到 `.agents/skills/`，保持不漂移。
- **命令表**：
  | 命令 | 作用 |
  |---|---|
  | `npm run dev` | 起 dev server + 热重载；CLI 打印实际地址。 |
  | `npm run build` | 产出静态站 `dist/`（无宿主时的交付物）。 |
  | `npm run preview` | 本地预览已 build 的产物。 |
  | `npm run sync:skills` | 同步上游技能，检查 drift。 |
- **导出归属**：**可编辑 PPTX + PDF 由宿主（工作台）实现**——在有宿主的桌面应用里由工作台导出；
  **在没有宿主的环境里用 `open-slide build`（即 `npm run build`）出静态站**。
  本技能**绝不声称自己会产 PPTX**（open-slide 自带的是整页图片版 PPTX，不可接受，且不归本技能）。
- **失败提示**：L1–L4 各降级级**不得静默失败**，每一步都要让用户看到「现在做到哪、下一步是什么」。

## 4. 编写参考

完整映射见 `references/index.md`。上游五个技能 + 7 个 Primitive 参考：

- 工作流：`references/authoring/{create-slide,slide-authoring,create-theme,apply-comments,current-slide}.md`
- Primitives：`references/authoring/{design-system,assets,webfonts,page-numbers,steps,transitions,morph}.md`

## 5. 可选宿主增强（有则更强，没有也完整）

详见 `references/host-adapters.md`。**纪律（硬规则）**：宿主能力（选择卡、产物导入卡、内置浏览器…）
**不得**出现在任何**必需步骤**里；没有宿主时用等价载体替代（编号选项代替选择卡、绝对路径 + 目录树代替交付卡、
让用户自己开 URL 代替内置浏览器）。

## 6. 降级阶梯（装不上时还能交付什么）

| 情形 | 技能行为 | 用户看到 |
|---|---|---|
| 有 node（≥门限）+ npm/pnpm | 正常：scaffold → install → dev/build | URL + 产物路径 |
| 装不上依赖，但模板已落盘 | 交付**工程源文件 + 可复制命令块**：「已生成 `slides/`，请在你自己的终端跑 `cd <dir> && npm install && npm run dev`」 | 工程路径 + 命令块 |
| 有 node 但**无** npm/pnpm | 引导装 `pnpm`（corepack 优先，用户级、免 sudo）；或提示用系统包管理器装 npm | 安装命令 |
| 无 node / node 太老 | **停下**并打印提示；**不**尝试自动安装（除用户明示授权） | 提示 |

## 7. 硬规则

- **只写 `slides/<id>/`**（及其 `assets/`）；**不动** `package.json`、`open-slide.config.ts`、别的 slide。
- **不加依赖**：不往工程里加 npm 包。
- 画布固定 **1920×1080，不滚动**，用绝对像素设计。
- 不静默安装；无用户明示不跑 `sudo`。
