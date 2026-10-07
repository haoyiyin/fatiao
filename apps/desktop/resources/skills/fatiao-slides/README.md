# fatiao Slides 技能包（可移植，无宿主依赖）

这套技能教一个 coding agent「用 React 写幻灯片」。它**不是**某个编辑器的专属插件的附庸：
把 `fatiao-slides/` 整个目录拷到任何有 `node` 的机器上，agent 都能照 `SKILL.md` 走完全流程。

## 前置条件：node（缺了会自动装）

- **必需**：`node`，满足 `^20.19.0 || >=22.12.0`（与工作台底层的 `engines` 一致）。
- **随 node 自带**：`npm`（也可用 `pnpm`）。
- **可选**：`git`（缺失不阻塞）。

除 `node` 外**没有别的前置条件**——不需要某个桌面工作台、不需要编辑器插件、不需要任何宿主环境变量。
本机缺 node / npm / git 时，技能**自己按平台顺序自动安装并自验**（`scripts/toolchain-guide.mjs --install`），
**不问用户、不给选项菜单**（见 `references/bootstrap.md`）。

## 怎么把技能拷走

整个 `fatiao-slides/` 目录是自包含的（纯文本 + 纯 Node 脚本，零第三方依赖）。拷到任一标准技能目录即可：

```bash
# 用户级（对所有项目生效）
cp -r fatiao-slides ~/.agents/skills/fatiao-slides

# 或项目级（只对该项目生效）
mkdir -p .agents/skills && cp -r fatiao-slides .agents/skills/fatiao-slides
```

> 这里的 `.agents/skills/` 是**通用约定**的「agent 技能目录」，与任何特定宿主无关。

## 拷走之后怎么验证可用

```bash
node fatiao-slides/scripts/detect-toolchain.mjs   # 探测 node / npm|pnpm / git
node fatiao-slides/fatiao-slides.selfcheck.mjs     # 跑本技能全部自检（纯 Node，零依赖）
```

## 目录结构

```
fatiao-slides/
├── SKILL.md                      # 主入口（何时用 / 上手 / 契约 / 参考 / 硬规则）
├── README.md                     # 本文件：可移植性说明
├── references/
│   ├── index.md                  # 参考地图（哪个文件什么时候读）
│   ├── bootstrap.md              # 工具链检测与自动安装（自己装好再继续）
│   ├── workspace-contract.md     # 工程契约（marker / 端口 / 命令）
│   ├── host-adapters.md          # 可选宿主增强（有则更强，没有也完整）
│   └── authoring/*.md            # 编写参考（工作流 + Primitive）
├── scripts/*.mjs                 # 检测 / 脚手架 / 医生 / 移植性守门器（零依赖）
├── assets/onboarding/getting-started/index.tsx   # 发条自带入门页（init 后铺进工程，替换底层模板）
├── assets/workspace/{README.md,AGENTS.md}         # init 后重写工程根说明（去第三方品牌）
├── tests/*.mjs                   # 自跑自断言单测（零依赖）
└── fatiao-slides.selfcheck.mjs      # 自检入口（收集 tests/*.mjs）
```

## 有宿主 vs. 无宿主

- **有宿主**（某个桌面工作台）：能用选择卡提问、把产物做成交付卡、内置浏览器预览——**更顺手**。
- **无宿主**（裸 agent）：每一步都用通用载体完成——编号选项代替选择卡、绝对路径 + 目录树代替交付卡、
  让用户自己在终端开 URL。**信息等价，一步都不少。**

两者对照见 `references/host-adapters.md`。硬规则：**宿主能力绝不进必需步骤**，技能的正确性只依赖「有 node」。

## 纪律

- 只写 `slides/<id>/`；不动 `package.json` / `open-slide.config.ts` / 别人的 slide。
- 缺工具链**自己装**（按平台顺序自动装并自验），不问用户、不给选项菜单。
- 不硬编码 dev server 端口：报告 CLI 实际打印的地址。
