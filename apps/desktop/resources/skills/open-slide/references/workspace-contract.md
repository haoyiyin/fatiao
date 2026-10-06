# open-slide 工程契约（冻结）

本文件是「一个目录算不算 open-slide 工程」「端口/地址谁说了算」「命令分别干什么」的**唯一权威口径**。
任何技能正文、脚本、宿主适配都必须遵守本文件；与上游模板注释冲突时，以本文件为准。

本文件不依赖任何宿主：只用 `node` + 本技能树内的 `scripts/*.mjs` 即可复现全部结论。

---

## 1. 工程布局（scaffold 之后长什么样）

用 `scripts/scaffold-workspace.mjs` 脚手架后，目标目录形如：

```
my-deck/
├── package.json              # 含 dependencies["@open-slide/core"] 与 scripts(dev/build/preview/sync:skills)
├── open-slide.config.ts      # 工程配置（可选字段 slidesDir / port）
├── tsconfig.json
├── slides/
│   ├── .folders.json
│   └── getting-started/index.tsx   # 模板自带的一页
├── themes/                   # 主题（markdown），可为空
├── assets/                   # 跨页复用的全局资产，可为空
├── .agents/skills/           # `npm run sync:skills` 同步下来的上游技能
│   ├── create-slide/
│   ├── slide-authoring/
│   ├── create-theme/
│   ├── apply-comments/
│   └── current-slide/
├── AGENTS.md / CLAUDE.md      # 模板自带的上游 agent 说明（CLAUDE.md 是 AGENTS.md 的软链）
├── README.md
├── netlify.toml / vercel.json # 模板自带的部署样例，可忽略
└── (node_modules/)            # 只有装过依赖才有
```

### 1.1 marker（判定性，全部满足才算工程）

一个目录是「open-slide 工程」**当且仅当**：

1. `<root>/package.json` 存在，且其 `dependencies["@open-slide/core"]` 存在；
2. `<root>/open-slide.config.ts` 存在；
3. `<root>/slides/` 存在。

> 宿主侧（RULING R4.1）另有更严的口径（只认 2 + 3）。本技能的 `doctor.mjs` 查的是**超集**（1 + 2 + 3），
> 因此「doctor 全绿」一定是两者都认的工程；反过来，一个只有 2 + 3 的目录在本技能里会被判 `E_NOT_WORKSPACE`。

### 1.2 非判定性信号（有用，但缺失不算错）

| 路径 | 含义 | 缺失时 |
|---|---|---|
| `<root>/node_modules/@open-slide/core/package.json` | 依赖已安装 | 报 `E_DEPS_MISSING`（error） |
| `<root>/.agents/skills/`（≥1 个目录） | 上游技能已同步 | 报 `E_SKILLS_MISSING`（**警告**） |
| `<root>/node_modules/.open-slide/current.json` | dev server **运行时**游标 | 只警告 |

校验命令：

```bash
node scripts/doctor.mjs --dir <dir> --json ; echo "exit=$?"     # 0 全绿（警告不算错）/ 1 有 error
```

`doctor.mjs` 的 JSON 形状固定为：`{ root, ok, checks:[{id, level, ok, detail}], actions:[...] }`。
`level` 只有 `error` / `warn` 两种；`actions` 是**可直接复制**的下一步命令。

---

## 2. 目录约定

| 路径 | 约定 |
|---|---|
| `slides/<kebab-id>/index.tsx` | 一页幻灯片 = 一个文件夹；入口固定是 `index.tsx`，`default export` 一个「Page 组件数组」。id 用 **kebab-case**。 |
| `slides/<id>/assets/` | 该页专属的图片/视频/字体，直接 `import` 使用。 |
| `themes/<id>.md` | 主题定义，markdown 文件；`create-slide` 在写作前会先读它。 |
| `assets/` | **跨页复用**的全局资产（logo/头像等），用 `@assets/...` 别名导入。 |
| `.agents/skills/` | `npm run sync:skills` 从 `@open-slide/core` 同步下来的技能；**不要手改**，升级 `@open-slide/core` 后重新同步。 |

**硬规则**（写进 SKILL.md 的必备步骤）：

- 只允许写 `slides/<id>/`（及其 `assets/`）；**不要动** `package.json`、`open-slide.config.ts`、别的 slide。
- **不要加依赖**；只用 `react` 与标准 Web API。
- 画布固定 **1920 × 1080**，不滚动；用绝对像素设计。

---

## 3. 命令（`package.json` scripts 各自的职责）

| 命令 | 作用 | 备注 |
|---|---|---|
| `npm run dev` | 启动 **dev server + 热重载**，用户在浏览器里看/导航；同时把「当前所在页」写进运行时游标。 | 启动后由 CLI 打印实际地址；技能**必须读回并报告该地址**。 |
| `npm run build` | 出一个**静态产物**（`dist/`），可部署。 | 这是「没有宿主时」的交付物（静态站）。 |
| `npm run preview` | 本地预览已 build 的产物。 | 只读预览，不参与编辑。 |
| `npm run sync:skills` | 把 `@open-slide/core` 里的上游技能同步到 `.agents/skills/`。 | 首装/升级后跑一次；`--dry-run` 可先预览。 |

> 导出 PDF/PPTX **不属于本技能**：在带宿主的桌面应用里由工作台导出；在没有宿主的裸环境里用 `npm run build` 出静态站。
> 本技能**不产 `.pptx`**，也不要声称会产。

---

## 4. 端口 / 地址由谁决定

**结论：由 open-slide CLI 决定，不是在技能里写死。**

- dev server 默认监听 **loopback**；`--host` 才会暴露到网络 —— **绝不传 `--host`**。
- 视图由宿主/用户自己开 —— **绝不传 `--open`**。
- 端口冲突时：`npm run dev -- -p <free>`。
- 技能**不得**硬编码端口（例如 `5173`）。正确做法：

  1. 起 `npm run dev`；
  2. 从它的输出里**读回实际 URL**（形如 `http://localhost:<port>/` 或 `http://127.0.0.1:<port>/`）；
  3. 把**原样**的 URL 报告给用户；
  4. 每次起服务都重新读，**不要复用上一轮的地址**。

`scaffold-workspace.mjs --json` 会把 init 输出里出现的 URL 收进 `urls[]`，并据此生成 `nextSteps`；
它**不猜测**端口，只报告「CLI 实际打印了什么」。

---

## 5. dev 运行时产物：`node_modules/.open-slide/current.json`

- **用途**：dev server 每次导航 / 在 inspector 里选元素时写下的「用户此刻在哪」的游标。字段包括
  `slideId` / `pageIndex` / `pageNumber` / `totalPages` / `view` / `pagePath` / `selection{line,column,tagName,text}` / `updatedAt`。
- **只在 dev 跑过之后才存在**；缺失是**正常**的，`doctor.mjs` 只给警告。
- **纪律**：**每轮重新读**。它是实时游标，不是关于对话的事实——用户会在两轮之间自由导航/选元素，
  上一轮读到的值**几乎必然已经过期**。凡是「这一页 / 这个元素 / 我刚在看的」这类指代，都要在**每轮开头**重新读一次。

解析「当前页」的完整方法见 `.agents/skills/current-slide/SKILL.md`（同步下来后）。

---

## 6. 多工程：一个会话可以有多个工程

一个会话目录下可能并存**多个** open-slide 工程。因此：

- 技能**不许**假设「当前目录就是唯一工程」，也**不许**盲目向上/向下搜索后取第一个。
- 所有涉及工程的命令都必须**显式指定** `--dir`（或先 `cd` 到明确的工程根）。
- 选择歧义时：把候选路径列出来，用**编号选项**问用户（纯文本即可，见 `host-adapters.md`）。
- `doctor.mjs` 只校验**你明确指定**的那一个 root，不做任何猜测。

---

## 7. 失败时给用户的可见提示（PLAN §7.4 模板，中英各一，原文照抄）

无 node / node 太老时的用户可见提示必须**同时**给出：① 判定（缺什么 + 实测版本/门限）；② 三平台复制即用命令；③ 装好之后怎么继续。

```
⚠️ 这台机器上没有可用的 Node.js（幻灯片技能需要 ^20.19 或 >=22.12）。
   请任选一种方式安装，然后回复「已安装」，我会继续搭建工程：
   · Windows: winget install OpenJS.NodeJS.LTS
   · macOS:   brew install node
   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22
   已验证：node=(not found)  npm=(not found)  git=(ok)
```

```
⚠️ No usable Node.js found (this skill needs ^20.19 or >=22.12).
   Install one of the following, then reply "installed" and I'll continue:
   · Windows: winget install OpenJS.NodeJS.LTS
   · macOS:   brew install node
   · Linux:   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22
   Probed: node=(not found)  npm=(not found)  git=(ok)
```

`scaffold-workspace.mjs` 与 `doctor.mjs` 都会打印这段（前者在缺 node 时**立即停下**并 exit 3，**绝不**再去跑 npx）。
