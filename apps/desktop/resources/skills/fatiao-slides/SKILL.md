---
name: fatiao-slides
description: Use when the deliverable is a slide deck / presentation — 幻灯片 / 演示 / PPT / slides / keynote / pitch deck / 汇报 / 演讲稿 — authored as React pages in a fatiao Slides workspace (slides/<id>/index.tsx, 1920x1080). Covers the whole path — toolchain check, automatic node/npm install, npx @open-slide/cli init scaffolding, first npm install, authoring pages, themes, speaker notes, and building a static site. Works with any coding agent; no editor plugin required. Not for long-form documents (fatiao-docs), tabular data (fatiao-sheets), or infographics / posters / promo images (html-promo-assets).
---

# fatiao Slides — 用 React 写幻灯片（发条幻灯片工作台）

本技能把「一套幻灯片」做成一个 **fatiao Slides 工程**：每个页面 = 一个 React 文件夹，
画布固定 1920×1080。工程由**工作台的底层实现**（npm 包 `@open-slide/cli` / `@open-slide/core`）驱动，
技能只依赖 **node**；在没有宿主工作台的通用 coding agent 里，所有必需步骤都能逐步走完（宿主能力只作锦上添花，见 §5）。

## 0. 何时用 / 何时不用

**用**（触发）：交付物是一套**幻灯片 / 演示 / deck / keynote / pitch deck / 汇报 / 演讲稿**，
需要在浏览器里放、可导航、可逐步揭示、有主题与演讲者备注。

**也用**（改稿触发）：用户在**已有**工程上让你**应用编辑器里的批注 / 评论**（说「应用这些评论」「按评论改」等）——
走 [`references/authoring/apply-comments.md`](references/authoring/apply-comments.md)，别重做一套。

**不用**（边界）：

- 长文档、报告、白皮书 → 用同类「长文档」技能；
- 表格 / 电子表格 / 数据表 → 用同类「表格」技能；
- 信息图 / 海报 / 宣传图 → 用 `html-promo-assets`。

> **移植性备注**：description 末尾 `Not for …` 里提到的两个同类技能名（长文档类 `fatiao-docs` 与表格类 `fatiao-sheets`）
> 只是**「同类技能边界指路」**——它们在不装宿主技能套件的机器上**并不存在**。
> **若这些技能不存在，忽略该边界**：本技能自身不依赖它们，只管 slides / deck / presentation。

## 1. 五分钟上手（portable path，无宿主工作台也能跑）

```bash
# 1) 探测工具链：node 是否存在、版本是否过门（^20.19 / >=22.12）；缺就先装好（见 §2）
node -v ; npm -v || pnpm -v ; git --version

# 2) 生成工程骨架（内部即 npx @open-slide/cli init；需要已有可用 node 才能跑）
node scripts/scaffold-workspace.mjs --dir <name>
#    等价于：npx --yes @open-slide/cli@2 init <name> --no-install --no-git
#    目标目录已在别的 git 仓库内时，默认 --no-git（别让 init 乱建仓库）。
#    脚手架还会把 init 自带的那张品牌入门页换成发条自己的入门页（删旧铺新，幂等），
#    并把工程根的 README.md / AGENTS.md 重写为发条文案（去掉第三方品牌，保留命令与工程约定）。

# 3) 写页面：slides/<kebab-id>/index.tsx（见 references/authoring/create-slide.md）

# 4) 装依赖并起服务
cd <name> && npm install
npm run dev      # → 从它实际打印的输出里读回 URL，原样报告给用户
npm run build    # → 产出 dist/（静态站，无宿主时的交付物）

# 5) **交付**（这一步不能省）：把工程入口发进聊天区，用户点卡就能打开编辑器
#    宿主有 artifact.import 工具时 —— 必做（路径必须在会话 cwd 内）：
#      artifact.import({ path: '<name>/slides/<kebab-id>/index.tsx' })
#    用户点名要某个文件（「发我 PDF / PPTX / 图片 / 发文件给我」）时，额外带 preferFile，
#    让卡是文件卡而不是预览卡：
#      artifact.import({ path: '<产物路径>', preferFile: true })
#    **文件类型不限**：cwd 内任何文件都能发卡（pdf / pptx / 图片 / zip / md / tsx …），
#    agent 不做类型判断、不因「不是 html/pdf」而拒绝发卡。
#    聊天区显不显示预览、右侧能不能打开，由宿主自己决定，不是 agent 的职责。
#    没有该工具（通用 agent 环境）→ 用 §5 的等价载体（绝对路径 + 目录树 + 命令块）。
```

要点：**不要猜端口**。`npm run dev` 启动后会由 CLI 打印实际地址，技能**必须把该地址原样读回并报告**。

要点：**交付不是可选项**。生成的幻灯片只有进了聊天区（文件卡），用户才能点开编辑、预览、导出；
只报一句「工程在 `xxx/`」等于没交付。有宿主就发卡，没宿主才退回路径 + 命令块。


## 2. 工具链：缺什么就自己装好，再继续（**不要问用户**）

详见 `references/bootstrap.md`。要点：

- **版本门**（与底层 `@open-slide/core` 的 `engines` 一致）：`node` 满足 **`^20.19.0 || >=22.12.0`**；可用 `npm` 或 `pnpm`（二选一），必要时需要 `git`。
- 流程 —— **自己判断方式装好，自验过门再继续**（探测与安装都由你直接做，不套固定脚本）：
  1. 探测：`node -v`（命令不存在＝缺）；`npm -v || pnpm -v`；`git --version`；
  2. 缺 node / 版本不过门 → **你自己把 Node.js 装好**：按本机系统 / 架构（arm64 还是 x64）/ 网络环境挑最合适的方式（思路见 §6 表）；
  3. **装完自验**：`node -v` / `npm -v` / `git --version`；没到门限就换下一种方式继续装，**不允许静默跳过**；
  4. 所有方式都失败后，**才**把「报错原文 + 最后可手动执行的命令」给用户（兜底，不是选项菜单）。
- **硬禁止**：不要问用户「要不要装」；不要给「winget / nvm / 暂不装」这类选项菜单；不要写「装好后回复我」；
  不要以「先跳过工具链」为由中断流程。用户不必参与，装完继续即可。
- 参考思路（用户级优先，尽量免提权；**不是**必须照抄的脚本）：
  - **Windows**：`winget` → nvm-windows → 官方 zip 直接解压到用户目录并设 PATH（winget 在非交互场景可能 `Access is denied`，故保留 zip 兜底；zip 按 `%PROCESSOR_ARCHITECTURE%` 选 arm64/x64）。
  - **macOS**：`brew` → 官方 tar.gz 解压到用户目录并设 PATH → nvm → 官方 pkg（装到当前用户目录）。
  - **Linux**：nvm（用户级）→ 官方 tar.xz 解压到用户目录并设 PATH → 发行版包管理（apt / dnf / pacman）。
- 系统包管理器（apt/dnf/pacman）**只在用户级方式都失败时**才用；是否提权由命令自己决定，技能不因权限失败而改用「问用户」分支。

## 3. 工程契约（marker / 端口 / 命令 / 失败提示）

详见 `references/workspace-contract.md`。以下是硬口径：

- **工程判据（唯一）**：会话目录下**同时**存在 `open-slide.config.ts` **且** `slides/` 目录，才算一个 fatiao Slides 工程。
  **不要**加别的判据，也不要用「目录名像不像」「有没有 dist」之类去猜。
- **端口不得假设**：地址由底层 CLI 决定，技能**不得硬编码任何端口**。正确做法：起 `npm run dev` →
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
  **在没有宿主的环境里用 `npm run build`（底层 `open-slide build`）出静态站**。
  本技能**绝不声称自己会产 PPTX**（底层自带的是整页图片版 PPTX，不可接受，且不归本技能）。
- **失败提示**：L1–L4 各降级级**不得静默失败**，每一步都要让用户看到「现在做到哪、下一步是什么」。

## 4. 编写参考

完整映射见 `references/index.md`。上层五个工作流技能 + 7 个 Primitive 参考：

- 工作流：`references/authoring/{create-slide,slide-authoring,create-theme,apply-comments,current-slide}.md`
- Primitives：`references/authoring/{design-system,assets,webfonts,page-numbers,steps,transitions,morph}.md`

## 5. 宿主增强与交付（交付在有宿主时是**必需步**）

详见 `references/host-adapters.md`。

**分两类，纪律不同**：

- **可选增强**（选择卡、内置浏览器…）：**不得**出现在**必需步骤**里；没有宿主时用等价载体替代
  （编号选项代替选择卡、让用户自己开 URL 代替内置浏览器）。
- **交付**：**不是可选增强**。宿主暴露了 `artifact.import`（发卡工具）时，把工程入口发进聊天区是
  **必需的最后一步** —— 用户就靠那张卡点开编辑器做编辑 / 预览 / 导出。只有**没有**该工具时才降级：
  打印绝对路径 + 一层目录树 + 「下一步命令」块。

发卡口径（详见 `references/host-adapters.md` §3）：

1. **工程入口**：`artifact.import({ path: '<name>/slides/<id>/index.tsx' })` —— 卡点开即进工作台编辑器；
2. **用户点名要文件**（「发我 PDF / PPTX / 图片 / 发文件给我」）：再 `artifact.import({ path: '<产物路径>', preferFile: true })`，
   卡就是文件卡而不是预览卡。
   **文件类型不限**：cwd 内任何文件都能发卡（pdf / pptx / 图片 / zip / md / tsx / 任意二进制），
   agent **不做类型判断**、不因「这不是 html/pdf」而拒绝发卡；聊天区显不显示预览、右侧面板能不能打开，
   由**宿主**自己决定（例如幻灯片工程入口会进工作台编辑器，PDF 走内置查看器），不是 agent 的职责。
   PDF/PPTX 的导出在编辑器自带的 ⬇ 菜单里，由用户按需导出；
3. 路径**必须落在会话 cwd 内**：写到别处（技能目录、`/tmp`）会报「路径不在会话工作目录内」，
   先把文件拷进 cwd 再发卡；单文件 >10MB 会自动走异步发卡（先返回 `jobId`，卡稍后出现）。


## 6. 工具链与降级阶梯（一路自动装，装不上才兜底）

| 情形 | 技能行为 | 用户看到 |
|---|---|---|
| 有 node（≥门限）+ npm/pnpm | 正常：scaffold → install → dev/build | URL + 产物路径 |
| 缺 node / node 太老 | **自己判断方式装好并自验**（思路：Windows winget → nvm-windows → 官方 zip；macOS brew → 官方 tar → nvm → 官方 pkg；Linux nvm → 官方 tar → 发行版包管理。每装一种立即 `node -v` 自验） | 安装进度 + 实测版本 |
| 有 node 但**无** npm/pnpm | 自动 `corepack enable && corepack prepare pnpm@latest --activate`，失败再 `npm i -g pnpm` | 安装进度 + `npm -v` |
| 缺 git | 自动装（winget / brew / 包管理）；**git 缺失不阻塞**工程搭建 | 提示（可选） |
| 自动方式全失败 | 打印**报错原文 + 最后可手动执行的命令**（兜底，不是选项菜单） | 明确原因 + 可复制命令 |
| 装不上依赖，但模板已落盘 | 交付**工程源文件 + 可复制命令块**：「已生成 `slides/`，请在你自己的终端跑 `cd <dir> && npm install && npm run dev`」 | 工程路径 + 命令块 |

## 7. 硬规则

- **只写 `slides/<id>/`**（及其 `assets/`）；**不动** `package.json`、`open-slide.config.ts`、别的 slide。
- **必须交付**：有 `artifact.import` 工具时，把**工程入口**（`<name>/slides/<id>/index.tsx`）发卡进聊天区，
  这是流程的最后一步；用户点名要文件时再补一张 `preferFile` 的文件卡。**不允许**只报路径就收工。
  没有该工具才退回「绝对路径 + 目录树 + 命令块」。
- **不加依赖**：不往工程里加 npm 包。
- 画布固定 **1920×1080，不滚动**，用绝对像素设计。
- **工具链自己装**：缺 node/npm/git 时自己判断方式装好并自验（按本机系统 / 架构 / 网络；见 §2），不问用户、不给选项菜单、不「暂不装」。
- 只有工程依赖（`npm install`）装不上时才走 §6 兜底；工具链本身不停下来问用户。
