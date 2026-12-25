<p align="center">
  <img src="apps/desktop/build/icon.png" alt="Fatiao 图标" width="96" height="96" />
</p>

<h1 align="center">发条 (Fatiao)</h1>

<p align="center">
  <strong>基于 Electron + React + TypeScript 构建的本地优先桌面 AI Agent。</strong><br/>
  用自然语言描述任务——发条会自动选择工具、在操作系统沙箱内执行，并直接产出可编辑、可导出的文档、表格、演示文稿与文件。
</p>

<p align="center">
  <a href="https://github.com/haoyiyin/fatiaoagent/releases/latest"><img src="https://img.shields.io/github/v/release/haoyiyin/fatiaoagent?display_name=tag&style=flat-square" alt="最新版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 协议" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey?style=flat-square" alt="Windows 与 macOS" />
  <img src="https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20TypeScript-3178c6?style=flat-square" alt="技术栈" />
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

---

## 下载安装

打包好的 **Windows (x64)** 与 **macOS (Apple Silicon)** 桌面安装包均发布在 [**GitHub Releases**](https://github.com/haoyiyin/fatiaoagent/releases/latest)：

| 平台 | 安装包 | 说明 |
|---|---|---|
| **Windows (x64)** | `windows-x64-Fatiao-Setup-*.exe` / `.zip` | 用户级 NSIS 安装包（`asInvoker`，无需管理员权限）或免安装 `.zip` 压缩包。 |
| **macOS (Apple Silicon)** | `macos-arm64-Fatiao-*.dmg` / `.zip` | 需 macOS 13 及以上。开源构建采用临时签名（ad-hoc）；如首次打开被 Gatekeeper 拦截，在终端执行 `xattr -cr /Applications/Fatiao.app` 即可。 |
| **校验文件** | `SHA256SUMS.txt` | 可用于核对下载文件的 SHA-256 完整性。 |

---

## 应用截图

<p align="center">
  <img src="docs/images/workspace-dark.png" alt="发条桌面主工作区" width="92%" /><br/>
  <em>极简桌面工作区：任务历史、活跃热力图、文件附件上传与执行审批模式。</em>
</p>

<p align="center">
  <img src="docs/images/plugins-dark.png" alt="发条内置插件体系" width="92%" /><br/>
  <em>模块化插件生态：内置浏览器控制、Computer Use 桌面操作、本地知识库、原生文件检索、自动化调度、记忆系统与 9 国语言包。</em>
</p>

<p align="center">
  <img src="docs/images/oauth-models-dark.png" alt="发条模型与订阅登录配置" width="92%" /><br/>
  <em>支持接入自有官方 API Key，或通过本地 PKCE OAuth 登录个人订阅账号并实时查看额度。</em>
</p>

<p align="center">
  <img src="docs/images/about-dark.png" alt="关于发条与开源声明" width="92%" /><br/>
  <em>AGPL-3.0 协议声明与完整的第三方开源组件归属清单。</em>
</p>

---

## 系统架构

<p align="center">
  <img src="docs/images/architecture.svg" alt="发条桌面端架构图" width="96%" />
</p>

发条在渲染界面、宿主权限策略、凭据存储与 Agent 运行时之间实行严格隔离：

- **渲染进程隔离**：强制启用 `contextIsolation`、`sandbox` 并禁用 `nodeIntegration`。渲染层仅通过类型化白名单 IPC 与主进程通信，**任何密钥绝不下发到渲染层**。
- **加密凭据库与本地环回 OAuth 网关**：API Key 与订阅 OAuth Token 仅保存在主进程加密库（`credentials.enc`）。本地网关仅监听 `127.0.0.1`，校验单次进程 Bearer Token 并在转发上游前剥离敏感请求头。
- **操作系统级沙箱 Worker**：Agent 运行时（`@earendil-works/pi-coding-agent`）运行在独立 Node 子进程中，Windows 下受限 Token + Job Object 约束、macOS 下受 Seatbelt 配置约束；沙箱不可用时直接失败停机（`E_SANDBOX_UNAVAILABLE`），绝不静默降级为无沙箱运行。

---

## 核心能力

- **自带模型与多厂商接入**：支持 OpenAI、Anthropic、Google、DeepSeek、Moonshot/Kimi、Groq、Mistral、Qwen、MiniMax、xAI、Azure、OpenRouter 及任意 OpenAI 兼容自定义接口；同时支持通过浏览器 OAuth 登录个人订阅账号（ChatGPT、Claude、Google Antigravity、GitHub Copilot、Grok、Kimi、Nous）。
  > *免责声明：订阅账号 OAuth 登录仅从用户本机直连第三方服务商接口，仅供个人订阅接入，请遵守各服务商自身的服务条款。*
- **原生交付物编辑与本地 Office / PDF 导出**：内置文档（`.docx`）、表格（`.xlsx`）、演示文稿（`.pptx`）、HTML 与 PDF 编辑器，结合随包 LibreOffice 引擎（MPL-2.0）与原生 OOXML 管线离线完成转换与导出。
- **可扩展插件包体系**：基于显式能力白名单的 ESM 插件架构，开箱提供浏览器控制（13 项内置 CDP 工具）、Computer Use（`cua-driver`）、纯 Node 本地知识库（ONNX Runtime + 向量检索）、离线语音输入（Whisper）、原生文件检索（`fff`）、记忆、定时自动化、多 Bot 协作及外部消息通道。
- **35 项内置 Agent 技能**：涵盖文档/表格/幻灯片制作、PDF 处理、OCR 识别、网页搜索、架构图绘制、前端设计以及插件/技能编写规范。
- **内置 9 种界面语言**：简体中文、English、繁體中文、日本語、한국어、Español、Русский、Tiếng Việt、العربية。

---

## 从源码构建

### 环境要求

- **Node.js 22+**
- **pnpm 9.15.0**（可通过 `corepack enable` 或 `npm i -g pnpm@9.15.0` 安装）
- **Python 3.10+**（仅用于部分可选 Python 技能脚本与自检）

### 开发与校验

```bash
git clone https://github.com/haoyiyin/fatiaoagent.git
cd fatiaoagent
pnpm install

# 启动开发模式
pnpm dev:desktop

# 类型检查与生产构建（主进程 + Preload + 渲染层 + 沙箱 Worker）
pnpm typecheck:desktop
pnpm build:desktop

# 运行自动化自检与隐私扫描门禁
node apps/desktop/scripts/run-selfchecks.mjs
node apps/desktop/scripts/privacy-scan.mjs
```

### 本地打包安装包

进入 `apps/desktop/` 目录执行打包脚本，将自动拉取离线引擎载荷（Office 引擎、知识库运行时、托管 Node.js、语音模型）并调用 `electron-builder`：

```bash
cd apps/desktop
pnpm package:desktop:x64   # 构建 Windows x64 NSIS 安装包
pnpm package:mac           # 构建 macOS arm64 应用包
pnpm package:linux         # 构建 Linux AppImage / deb
```

更多架构约定、插件与技能开发规范请查阅 [AGENTS.md](AGENTS.md)。

---

## 开源协议与商业授权

Copyright (C) 2026 **haoyiyin**。

本项目采用 **GNU Affero General Public License v3.0**（`AGPL-3.0-only`）开源协议发布。完整协议正文见 [LICENSE](LICENSE)，第三方开源组件、字体与技能归属说明见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。

- 你可以在遵守 **AGPL-3.0-only** 条款的前提下自由使用、学习、修改与分发发条（若分发修改版本或对外提供修改后的网络服务，须按 AGPL-3.0 公开全部对应源码）。
- 如需闭源集成或专有商业授权，请联系版权持有人 **haoyiyin**。
