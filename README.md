<p align="center">
  <img src="apps/desktop/build/icon.png" alt="Fatiao Logo" width="96" height="96" />
</p>

<h1 align="center">Fatiao (发条)</h1>

<p align="center">
  <strong>A local-first desktop AI agent built with Electron, React, and TypeScript.</strong><br/>
  Describe a task in natural language — Fatiao selects tools, runs them inside an OS sandbox, and produces editable documents, spreadsheets, decks, and files.
</p>

<p align="center">
  <a href="https://github.com/haoyiyin/fatiaoagent/releases/latest"><img src="https://img.shields.io/github/v/release/haoyiyin/fatiaoagent?display_name=tag&style=flat-square" alt="Latest Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 License" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey?style=flat-square" alt="Windows and macOS" />
  <img src="https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20TypeScript-3178c6?style=flat-square" alt="Electron React TypeScript" />
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

---

## Download

Pre-built installers for **Windows (x64)** and **macOS (Apple Silicon)** are published on [**GitHub Releases**](https://github.com/haoyiyin/fatiaoagent/releases/latest):

| Platform | Package | Notes |
|---|---|---|
| **Windows (x64)** | `windows-x64-Fatiao-Setup-*.exe` / `.zip` | Per-user NSIS installer (`asInvoker`, no admin required) or portable `.zip`. |
| **macOS (Apple Silicon)** | `macos-arm64-Fatiao-*.dmg` / `.zip` | Requires macOS 13+. Open-source builds are ad-hoc signed; if Gatekeeper blocks first launch, run `xattr -cr /Applications/Fatiao.app`. |
| **Checksums** | `SHA256SUMS.txt` | Verify download integrity against the published SHA-256 digests. |

---

## Screenshots

<p align="center">
  <img src="docs/images/workspace-dark.png" alt="Fatiao Desktop Workspace" width="92%" /><br/>
  <em>Minimalist desktop workspace with task history, activity heatmap, file attachments, and execution approval modes.</em>
</p>

<p align="center">
  <img src="docs/images/plugins-dark.png" alt="Fatiao Bundled Plugin Packs" width="92%" /><br/>
  <em>Modular plugin ecosystem: Browser Control, Computer Use, Local Knowledge Base, File Search, Automation, Memory, and 9 UI language packs.</em>
</p>

<p align="center">
  <img src="docs/images/oauth-models-dark.png" alt="Fatiao Model and OAuth Subscription Setup" width="92%" /><br/>
  <em>Bring your own official API keys or sign in to supported subscription accounts via local PKCE OAuth with live quota tracking.</em>
</p>

<p align="center">
  <img src="docs/images/about-dark.png" alt="Fatiao About and Open-Source Notices" width="92%" /><br/>
  <em>Transparent licensing (AGPL-3.0) and built-in third-party open-source attributions.</em>
</p>

---

## Architecture

<p align="center">
  <img src="docs/images/architecture.svg" alt="Fatiao Architecture Diagram" width="96%" />
</p>

Fatiao enforces strict separation between UI, privileged host policies, credentials, and agent execution:

- **Renderer Isolation**: Runs with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`. Communicates with main exclusively through a typed preload IPC allowlist; secrets are never exposed to the renderer.
- **Sealed Credentials & Loopback OAuth Gateway**: API keys and subscription OAuth tokens live in an OS-sealed credential store (`credentials.enc`) inside the main process. The local gateway binds strictly to `127.0.0.1` with a per-process bearer token and strips sensitive headers before forwarding upstream.
- **OS-Sandboxed Agent Worker**: Runs `@earendil-works/pi-coding-agent` in an isolated Node worker constrained by a Windows Restricted Token + Job Object or a macOS Seatbelt profile. Fails closed (`E_SANDBOX_UNAVAILABLE`) rather than silently downgrading to unsandboxed execution.

---

## Core Features

- **Bring Your Own Model (BYOM)**: Connect official API keys (OpenAI, Anthropic, Google, DeepSeek, Moonshot/Kimi, Groq, Mistral, Qwen, MiniMax, xAI, Azure, OpenRouter, or custom OpenAI-compatible endpoints) or sign in with supported subscription OAuth accounts (ChatGPT, Claude, Google Antigravity, GitHub Copilot, Grok, Kimi, Nous).
  > *Disclaimer: Subscription OAuth sign-in connects directly from your machine to third-party provider endpoints using your personal account and is subject to each provider's Terms of Service.*
- **Editable Artifacts & Offline Office / PDF Export**: Create, inspect, edit, and export Documents (`.docx`), Spreadsheets (`.xlsx`), Presentations (`.pptx`), HTML, and PDFs locally using the bundled LibreOffice engine (MPL-2.0) and native OOXML pipelines.
- **Extensible Plugin Packs**: Ships with allowlisted ESM plugin packs including Browser Control (13 built-in CDP tools), Computer Use (`cua-driver`), Local Knowledge Base (pure-Node ONNX Runtime + vector retrieval), Offline Voice Input (Whisper), File Search (`fff` native index), Memory, Automation/Scheduling, Multi-Bot A2A, and external messaging channels.
- **35 Built-in Agent Skills**: Prompt-side domain workflows covering documents, spreadsheets, slide decks, PDFs, OCR, web search, diagramming, UI design, and skill/plugin authoring.
- **9 Built-in Languages**: Simplified Chinese, English, Traditional Chinese, Japanese, Korean, Spanish, Russian, Vietnamese, and Arabic.

---

## Build from Source

### Prerequisites

- **Node.js 22+**
- **pnpm 9.15.0** (`corepack enable` or `npm i -g pnpm@9.15.0`)
- **Python 3.10+** (only required for optional Python skill scripts and selfchecks)

### Develop & Verify

```bash
git clone https://github.com/haoyiyin/fatiaoagent.git
cd fatiaoagent
pnpm install

# Run in development mode
pnpm dev:desktop

# Typecheck & production bundle (main + preload + renderer + sandboxed worker)
pnpm typecheck:desktop
pnpm build:desktop

# Run automated selfcheck suite & privacy gate
node apps/desktop/scripts/run-selfchecks.mjs
node apps/desktop/scripts/privacy-scan.mjs
```

### Package Locally

From `apps/desktop/`, the packaging scripts stage offline engines (`office`, `kb-node`, managed `node`, `voice-input`) and invoke `electron-builder`:

```bash
cd apps/desktop
pnpm package:desktop:x64   # Windows x64 NSIS installer
pnpm package:mac           # macOS arm64 bundle
pnpm package:linux         # Linux AppImage / deb
```

See [AGENTS.md](AGENTS.md) for architecture details, plugin/skill contracts, and contributor guidelines.

---

## License & Commercial Licensing

Copyright (C) 2026 **haoyiyin**.

This project is licensed under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) for third-party software, font, and skill attributions.

- You may freely use, study, modify, and redistribute Fatiao under the terms of **AGPL-3.0-only** (including disclosing complete corresponding source code if you distribute modified versions or operate a modified network service).
- For closed-source or proprietary commercial licensing inquiries, please contact **haoyiyin**.
