# 工具链检测与自动安装（bootstrap）

> 本文件是 `fatiao-slides` 技能的**工具链手册**。技能职责 = **检测 → 自动安装 → 自验 → 脚手架 → 依赖安装 / 失败降级**。
> 本技能**不携带**任何运行时或依赖：不含 node、不含包管理器、不含 `node_modules`、不含工作台底层实现的离线副本。
>
> **用户定版（R2）**：缺 node / npm|pnpm / git 时，**不要问用户、不要给选项菜单、不要「暂不装稍后继续」**；
> 按下面的顺序**自己装好、自己验证，再继续**。只有全部自动方式都失败，才把「报错原文 + 最后可手动执行的命令」给用户。
>
> 配套脚本（相对技能根，路径不要写死机器绝对路径）：
> - `scripts/detect-toolchain.mjs` —— 只读探测 + 版本门 + 退出码。
> - `scripts/toolchain-guide.mjs` —— 按平台顺序**自动安装**并自验（`--install`）；`--dry-run` 只打印将执行什么。
> - `scripts/scaffold-workspace.mjs` / `scripts/doctor.mjs` —— 脚手架与校验（见 `references/workspace-contract.md`）。

---

## 1. 何时做安装（先探测，别盲跑 npx）

**触发条件**：用户要「做幻灯片 / 演示 / 讲稿」但当前会话目录下**没有 fatiao Slides 工程**。

工程判据（唯一，见 `references/workspace-contract.md`）：同目录下同时存在 `open-slide.config.ts` **且**存在 `slides/` 目录。

**第一步永远是探测**（只读、不安装、不联网）：

```bash
node scripts/detect-toolchain.mjs --json ; echo "exit=$?"
```

按退出码分流：

| 退出码 | 含义 | 下一步 |
|---|---|---|
| 0 | 全部满足 | 继续脚手架（`references/workspace-contract.md`） |
| 3 | 缺 node | 走本文件 §2；**先自动装好 node，再继续**；**不要**硬跑 `npx` |
| 4 | node 版本太低 | 走本文件 §2；先自动升级再继续 |
| 5 | 有 node 但缺 npm+pnpm | 走本文件 §3（自动装） |
| 6 | 其余必需项缺失 | 看 JSON 明细后按提示补（git 缺失不阻塞） |

三平台差异：探测命令相同；差异只在**安装顺序**（§2）与**权限模型**（§7）。

---

## 2. 自动安装 node（按顺序，用户级优先）

版本门（与工作台底层的 `engines` 完全一致）：**`^20.19.0 || >=22.12.0`**。
推荐版本：**22 LTS**。注意 `21.x` 不在门内。

**一键自动装（推荐，脚本自己按平台顺序试）**：

```bash
node scripts/toolchain-guide.mjs --install
# 只想看会执行什么（不真正装）：node scripts/toolchain-guide.mjs --install --dry-run
```

`--install` 的规则：
- 按下面「平台顺序」**逐种尝试**；每种装完**立即自验** `node -v`，没到门限就换下一种，直到可用；
- **不问用户**、不打印「请选择」菜单、不要求用户回复；
- 全部自动方式都失败才打印报错原文 + 手动兜底命令（这仍不是选项菜单，是兜底）；
- 系统包管理（apt / dnf / pacman）**只在用户级方式都失败后**才作为最后一种尝试。

**为什么「用户级优先」**：nvm / 官方 tar 把 node 与全局包装在用户目录 —— ① 免提权，② 不污染系统目录，
③ 卸载/切版本干净，④ 避免「root 拥有的 `node_modules`」这类后续灾难（见 §7）。

### 平台顺序

**Windows（win32）**
```bash
# 1) winget（用户级；非交互场景可能 Access is denied → 自动换下一种）
winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
# 2) nvm-windows
winget install --id CoreyButler.NVMforWindows -e --silent --accept-source-agreements --accept-package-agreements
nvm install 22 && nvm use 22
# 3) 官方 zip 直接解压到用户目录并设 PATH（winget 被拒时最可靠）
#    脚本内实现：下载 https://nodejs.org/dist/v22.12.0/node-v22.12.0-win-x64.zip
#    → tar -xf 解压到 %USERPROFILE%\.local\share\fatiao-slides\node\ → 把 bin 目录前置到 PATH
```

**macOS（darwin）**
```bash
# 1) brew（存在则优先）
brew install node
# 2) 官方 tar.gz 解压到用户目录并设 PATH
#    下载 https://nodejs.org/dist/v22.12.0/node-v22.12.0-darwin-<arch>.tar.gz → 解压 → export PATH="<dir>/bin:$PATH"
# 3) nvm（用户级）
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm install 22
# 4) 官方 pkg（装到当前用户目录，无需 sudo）
curl -fL -o /tmp/node.pkg https://nodejs.org/dist/v22.12.0/node-v22.12.0.pkg && installer -pkg /tmp/node.pkg -target CurrentUserHomeDirectory
```

**Linux**
```bash
# 1) nvm（用户级，推荐）
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm install 22
# 2) 官方 tar.xz 解压到用户目录并设 PATH
#    下载 https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-<arch>.tar.xz → 解压 → export PATH="<dir>/bin:$PATH"
# 3) 发行版包管理（最后手段；用户级方式都失败时才用）
apt-get install -y nodejs npm        # Debian/Ubuntu
dnf install -y nodejs npm            # Fedora/RHEL
pacman -S --noconfirm nodejs npm     # Arch
```

> 官方 tar/zip 装完后，把脚本打印的 `export PATH=...`（Windows 为 `set PATH=...`）用于**后续命令**；
> 需要长期生效就写进用户的 shell 配置 / Windows 用户环境变量。脚本会把该路径前置到本次进程 PATH 以便自验。

### 装完自验（必须）

```bash
node -v && npm -v && git --version   # 三条都要能跑出真实版本
node scripts/detect-toolchain.mjs ; echo "exit=$?"   # 期望 0
```

把「已验证：node=<实测版本>  npm=<实测版本>  git=ok」这一行写进进度，然后继续；
**没到门限就换下一种方式继续装，不允许静默跳过。**

---

## 3. pnpm 怎么来（corepack 优先，自动装）

npm 与 pnpm **二选一**即可；若 `npm_config_user_agent` 前缀含 `pnpm`，技能优先用 pnpm。

```bash
corepack enable && corepack prepare pnpm@latest --activate    # 首选：用户级，随 node 自带
npm i -g pnpm                                                  # 备选（corepack 失败时才用）
```

- `corepack` 由 Node 16.9+ 自带，**免安装、免提权**，是首选；它失败再自动试 `npm i -g pnpm`。
- 工程内可用 `package.json` 的 `packageManager` 字段锁定版本（例如 `"packageManager": "pnpm@9.x"`），corepack 会据此取用对应版本。
- 失败处理：`corepack` 命令不存在 → node 太老，回到 §2 自动升级；`corepack prepare` 网络失败 → 见 §4 换 registry。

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
- ✅ 正解：用 nvm / 官方 tar 装**用户级** node（§2）；或 `npm config set prefix ~/.npm-global`。
- ✅ Windows：**不要**用管理员终端装，避免生成的 `node_modules` 需要提权；也不要装在 `Program Files` 下。

**超时**：见 §6 的四步；宿主硬超时 120s，命令要短、要能续。

**杀毒 / 安全软件**（Windows 常见）：`node_modules` 的实时扫描会导致 `npm install` 极慢或 `EPERM`。处理：把工程目录加入杀软排除项，或换更快的镜像。

**企业代理 / 私有 registry**：设置 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，或 `npm config set proxy`；私有源与 `registry.npmmirror.com` 二选一，别混。

**其它**：`ENOSPC` → 磁盘满（清临时目录）；`file watcher error: ENOSPC` → inotify 配额，dev server 仍能跑。

---

## 8. 工具链与依赖的降级阶梯

工具链（node / pm / git）**默认一路自动装到可用**（§2 / §3）；只有自动方式全失败才兜底。
依赖安装（`npm install`）失败时的降级见下表 L1–L4。

| 级 | 触发 | 技能行为 | 用户看到 |
|---|---|---|---|
| L0 | 有 node（≥门限）+ npm/pnpm | 正常：scaffold → install → dev/build | URL + 产物路径 |
| L1 | 有 node，但 `npm install` 超时（120s） | 重跑同命令（幂等续装）→ 加 `--no-audit --no-fund --prefer-offline` | 「正在续装（第 N 次）」 |
| L2 | 仍超时 / 网络错误 | 换 registry：`--registry=https://registry.npmmirror.com` | 「正在用国内镜像重试」 |
| L3 | 仍失败（权限/锁） | `npm install --package-lock-only` → `npm ci`；权限问题改用户级 node | 明确报错 + 原因 |
| L4 | 装不上，但模板已落盘 | **交付工程源文件 + 可复制命令**；技能明确「已生成 `slides/`，请在你自己的终端跑 `cd <dir> && npm install && npm run dev`」 | 工程路径 + 命令块 |
| T1 | 缺 node / node 太老 | **自动装**：Windows winget → nvm-windows → 官方 zip；macOS brew → 官方 tar → nvm → 官方 pkg；Linux nvm → 官方 tar → 发行版包管理；每种装完自验 | 安装进度 + 实测版本 |
| T2 | 有 node 但**无** npm/pnpm | **自动装**：`corepack enable && corepack prepare pnpm@latest --activate` → `npm i -g pnpm` | 安装进度 + `npm -v` |
| T3 | 缺 git（可选） | 自动装；**git 缺失不阻塞**工程搭建 | 提示 |
| T4 | 自动方式全失败 | 打印**报错原文 + 最后可手动执行的命令**（兜底，不是选项菜单） | 明确原因 + 可复制命令 |

典型 L4 降级输出：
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

**红线**：L1–L4 全部**不得**静默失败；工具链 T1–T4 每种方式的自验结果都要可见。
