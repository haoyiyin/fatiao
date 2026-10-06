# 工具链检测与引导安装（bootstrap）

> 本文件是 `open-slide` 技能的**工具链引导手册**。技能职责 = **检测 → 引导安装 → 脚手架 → 安装校验 / 失败降级**。
> 本技能**不携带**任何运行时或依赖：不含 node、不含包管理器、不含 `node_modules`、不含 open-slide 的离线副本。
> 技能只负责「看见什么、给什么命令、失败退到哪一步」，**绝不静默安装全局工具链**。
>
> 配套脚本（相对技能根，路径不要写死机器绝对路径）：
> - `scripts/detect-toolchain.mjs` —— 只读探测 + 版本门 + 退出码。
> - `scripts/toolchain-guide.mjs` —— 按平台打印「可直接复制」的安装命令。
> - `scripts/scaffold-workspace.mjs` / `scripts/doctor.mjs` —— 脚手架与校验（见 `references/workspace-contract.md`）。

---

## 1. 何时做引导（先探测，别盲跑 npx）

**触发条件**：用户要「做幻灯片 / 演示 / 讲稿」但当前会话目录下**没有 open-slide 工程**。

工程判据（唯一，见 `references/workspace-contract.md`）：同目录下同时存在 `open-slide.config.ts` **且**存在 `slides/` 目录。

**第一步永远是探测**（只读、不安装、不联网）：

```bash
node scripts/detect-toolchain.mjs --json ; echo "exit=$?"
```

按退出码分流：

| 退出码 | 含义 | 下一步 |
|---|---|---|
| 0 | 全部满足 | 继续脚手架（`references/workspace-contract.md`） |
| 3 | 缺 node | 走本文件 §2；**不要**硬跑 `npx` |
| 4 | node 版本太低 | 走本文件 §2；先升级再继续 |
| 5 | 有 node 但缺 npm+pnpm | 走本文件 §3 |
| 6 | 其余必需项缺失 | 看 JSON 明细后按提示补（git 缺失不阻塞） |

三平台差异：探测命令相同；差异只在**安装方式**（§2）与**权限模型**（§7）。

---

## 2. 三个平台分别怎么装 node（用户级优先）

版本门（与 open-slide 的 `engines` 完全一致）：**`^20.19.0 || >=22.12.0`**。
推荐版本：**22 LTS**。注意 `21.x` 不在门内。

**为什么「用户级优先」**：nvm / volta 把 node 与全局包装在用户目录，① 免 `sudo`，② 不污染系统目录，③ 卸载/切版本干净，④ 避免「root 拥有的 `node_modules`」这类后续灾难（见 §7）。

### Windows（win32）
```bash
winget install OpenJS.NodeJS.LTS                                        # 推荐，用户级
winget install CoreyButler.NVMforWindows && nvm install 22 && nvm use 22
scoop install nodejs-lts
winget install Volta.Volta && volta install node@22
```
失败处理：`winget` 不存在时用 Microsoft Store 版 `App Installer` 或去官网下载 `.msi`（**不要**用管理员终端装，见 §7）。
nvm-windows 注意：`nvm use` 需要当前 shell 有管理员权限才建符号链接是旧版行为；新版用户级安装即可。

### macOS（darwin）
```bash
brew install node
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22
curl https://get.volta.sh | bash && volta install node@22
```
失败处理：`brew` 不存在先装 Homebrew；Apple Silicon 不要用 `sudo` 装 node（会装到 `/usr/local` 造成权限混乱）。

### Linux
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22
# 以下需 sudo，必须由用户在自己的终端手动执行：
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs   # Debian/Ubuntu
sudo dnf install nodejs          # Fedora/RHEL
sudo pacman -S nodejs npm        # Arch
```
失败处理：**优先 nvm 那条（用户级、免 sudo）**。只有当用户明确要求系统级安装时才走 apt/dnf/pacman；含 `sudo` 的命令由**用户自己**执行，技能不代跑。

### 装完怎么继续
```bash
node scripts/detect-toolchain.mjs ; echo "exit=$?"   # 期望 0
```
把「已验证：node=<实测版本>  npm=<实测版本>  git=ok」这一行回报给用户后再继续。

---

## 3. pnpm 怎么来（corepack 优先）

npm 与 pnpm **二选一**即可；若 `npm_config_user_agent` 前缀含 `pnpm`，技能优先用 pnpm。

```bash
corepack enable && corepack prepare pnpm@latest --activate    # 推荐：用户级，随 node 自带
npm i -g pnpm                                                  # 备选：写全局前缀，请用户手动执行
```

- `corepack` 由 Node 16.9+ 自带，**免安装、免 sudo**，是首选。
- 工程内可用 `package.json` 的 `packageManager` 字段锁定版本（例如 `"packageManager": "pnpm@9.x"`），corepack 会据此取用对应版本。
- 失败处理：`corepack` 命令不存在 → node 太老，回到 §2 升级；`corepack prepare` 网络失败 → 见 §4 换 registry。

---

## 4. 国内网络 / registry 镜像

**症状**：`ETIMEDOUT` / `ECONNRESET` / `ENOTFOUND registry.npmjs.org`，或用户处于中国大陆网络。

**优先只对本次命令加 flag**（不改用户全局配置）：
```bash
npm install --registry=https://registry.npmmirror.com --no-audit --no-fund
```

或仅在**本工程**写 `.npmrc`：
```ini
# <工程根>/.npmrc
registry=https://registry.npmmirror.com
```

- 只有用户**明确要求**时才 `npm config set registry ...`（那会改用户全局配置，技能默认不动）。
- `npx` 自身可用环境变量 `npm_config_registry` 指定镜像。
- 失败处理：镜像也不通 → 换 `--prefer-offline` 走本地缓存，或直接走 §8 降级。

---

## 5. `npx @open-slide/cli init` 的引导

脚手架命令（在本会话 workspace 内执行）：
```bash
npx --yes @open-slide/cli@2 init <dir> [--use-npm|--use-pnpm|--use-yarn|--use-bun] [--no-install] [--no-git]
```

要点：
- 目录名必须是安全名（`[a-z0-9._/-]`）；**含空格/引号会直接抛错**，先归一化（空格 → `-`）。
- 目标目录非空需 `--force`；`--use-<pm>` 一次只能给一个。
- 工程在已有仓库内时，**默认传 `--no-git`**，别让 init 乱建仓库（`skipped-nested` / `skipped-no-git` 都不是失败）。
- 三平台差异：`spawnSync` 在 Windows 上要 `shell: true`；路径分隔符交给 node 处理。

失败处理：
- 网络超时 → `env: { npm_config_registry: 'https://registry.npmmirror.com' }` 重试（§4）。
- 装不上依赖但模板已落盘 → 走 §8 降级，交付源文件 + 命令块。

---

## 6. 首次 `npm install` 的引导与失败处理

推荐命令（quiet + 可续装）：
```bash
npm install --no-audit --no-fund --prefer-offline --loglevel=error
```

**超时规则（宿主 bash 硬超时 120s）**：
1. 先跑上面那条；
2. 超时后**重跑同一条**（`npm install` 幂等可续装）；
3. 仍不行 → `npm install --package-lock-only` 再 `npm ci`；
4. 再不行 → 走 §8 降级（把命令交给用户自己的终端）。

**禁止**用「无限等待 / 后台常驻」绕过硬超时 —— 宿主不会给。

失败处理：
- 网络错误 → §4 换 registry。
- 权限错误 → §7（**禁止 `sudo npm`**）。
- 校验：装完跑 `node scripts/doctor.mjs --dir <dir> --json`；缺依赖它会提示 `cd <dir> && npm install`。

---

## 7. 权限 / 超时 / 杀毒 / 企业代理的常见坑

**权限（`EACCES` / `EPERM`）**
- ❌ **不要 `sudo npm install`** —— 会把 root 拥有的文件写进工程，后续用户读写都出问题。
- ✅ 正解：用 nvm / volta 装**用户级** node（§2）；或 `npm config set prefix ~/.npm-global`。
- ✅ Windows：**不要**用管理员终端装，避免生成的 `node_modules` 需要提权；也不要装在 `Program Files` 下。

**超时**：见 §6 的四步；宿主硬超时 120s，命令要短、要能续。

**杀毒 / 安全软件**（Windows 常见）：`node_modules` 的实时扫描会导致 `npm install` 极慢或 `EPERM`。处理：把工程目录加入杀软排除项，或换更快的镜像。

**企业代理 / 私有 registry**：设置 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，或 `npm config set proxy`；私有源与 `registry.npmmirror.com` 二选一，别混。

**其它**：`ENOSPC` → 磁盘满（清临时目录）；`file watcher error: ENOSPC` → inotify 配额，dev server 仍能跑。

---

## 8. 不能做成的样子（降级：交付源文件 + 命令块）

当本机装不上依赖（超时 / 网络 / 权限），技能**不许直接失败**；必须**继续到能到的那一步**（模板落盘、`slides/` 源文件生成），然后打印「已经做到哪一步 + 请在你自己的终端跑这几条命令」。

典型降级输出：
```
✅ 已生成工程源文件：<dir>/
   · open-slide.config.ts
   · slides/
   · package.json
⚠️ 本机依赖未安装成功（原因：<网络超时 / EACCES / ...>）。
   请在你自己的终端执行：
     cd <dir>
     npm install --no-audit --no-fund
     npm run dev        # 用打印出来的 URL 打开预览
```

**失败降级阶梯（照抄规格 §9）**

| 级 | 触发 | 技能行为 | 用户看到 |
|---|---|---|---|
| L0 | 有 node（≥门限）+ npm/pnpm | 正常：scaffold → install → dev/build | URL + 产物路径 |
| L1 | 有 node，但 `npm install` 超时（120s） | 重跑同命令（幂等续装）→ 加 `--no-audit --no-fund --prefer-offline` | 「正在续装（第 N 次）」 |
| L2 | 仍超时 / 网络错误 | 换 registry：`--registry=https://registry.npmmirror.com` | 「正在用国内镜像重试」 |
| L3 | 仍失败（权限/锁） | `npm install --package-lock-only` → `npm ci`；权限问题改用户级 node（nvm/volta） | 明确报错 + 原因 |
| L4 | 装不上，但模板已落盘 | **交付工程源文件 + 可复制命令**；技能明确「已生成 `slides/`，请在你自己的终端跑 `cd <dir> && npm install && npm run dev`」 | 工程路径 + 命令块 |
| L5 | 有 node，但**无** npm/pnpm | 引导装 pnpm（corepack 优先）；或提示用系统包管理器装 npm | 安装命令 |
| L6 | 无 node / node 太老 | **停下**，打印 §7.4 模板；**不**尝试自动装（除用户明示） | §7.4 提示 |
| L7 | 用户明示授权安装 | `toolchain-guide.mjs --run --yes`，**只允许用户级**命令 | 安装日志 |

**红线**：L1–L4 全部**不得**静默失败；每一步都要让用户看到「现在做到哪、下一步是什么」。
