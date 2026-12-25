<p align="center">
  <img src="apps/desktop/build/icon.png" alt="Fatiao ロゴ" width="96" height="96" />
</p>

<h1 align="center">Fatiao (発条 / 发条)</h1>

<p align="center">
  <strong>Electron・React・TypeScript で構築されたローカルファーストのデスクトップ AI エージェント。</strong><br/>
  自然言語でタスクを伝えるだけで、ツール選択・OS サンドボックス内実行から、編集・エクスポート可能なドキュメント／表計算／スライド生成まで完結します。
</p>

<p align="center">
  <a href="https://github.com/haoyiyin/fatiaoagent/releases/latest"><img src="https://img.shields.io/github/v/release/haoyiyin/fatiaoagent?display_name=tag&style=flat-square" alt="最新リリース" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 ライセンス" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey?style=flat-square" alt="Windows and macOS" />
  <img src="https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20TypeScript-3178c6?style=flat-square" alt="技術スタック" />
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <strong>日本語</strong> ·
  <a href="README.ko.md">한국어</a>
</p>

---

## ダウンロード

ビルド済みの **Windows (x64)** および **macOS (Apple Silicon)** インストーラーは [**GitHub Releases**](https://github.com/haoyiyin/fatiaoagent/releases/latest) から入手できます。

| プラットフォーム | パッケージ | 備考 |
|---|---|---|
| **Windows (x64)** | `windows-x64-Fatiao-Setup-*.exe` / `.zip` | ユーザー単位の NSIS インストーラー（`asInvoker`、管理者権限不要）またはポータブル `.zip`。 |
| **macOS (Apple Silicon)** | `macos-arm64-Fatiao-*.dmg` / `.zip` | macOS 13 以降対応。オープンソースビルドはアドホック署名のため、初回起動時に Gatekeeper でブロックされた場合は `xattr -cr /Applications/Fatiao.app` を実行してください。 |
| **チェックサム** | `SHA256SUMS.txt` | ダウンロードしたファイルの SHA-256 検証用。 |

---

## スクリーンショット

<p align="center">
  <img src="docs/images/workspace-dark.png" alt="Fatiao ワークスペース" width="92%" /><br/>
  <em>タスク履歴・アクティビティヒートマップ・ファイル添付・承認モードを備えたミニマルなワークスペース。</em>
</p>

<p align="center">
  <img src="docs/images/plugins-dark.png" alt="Fatiao プラグイン一覧" width="92%" /><br/>
  <em>ブラウザ操作・Computer Use・ローカルナレッジベース・ファイル検索・自動化・9言語パックなどのプラグインエコシステム。</em>
</p>

<p align="center">
  <img src="docs/images/oauth-models-dark.png" alt="Fatiao モデル・OAuth 設定" width="92%" /><br/>
  <em>公式 API キー設定およびローカル PKCE OAuth によるサブスクリプション連携とクォータ監視。</em>
</p>

<p align="center">
  <img src="docs/images/about-dark.png" alt="Fatiao ライセンス・OSS 通知" width="92%" /><br/>
  <em>AGPL-3.0 ライセンス表示と組み込みのサードパーティ OSS 表記。</em>
</p>

---

## アーキテクチャ

<p align="center">
  <img src="docs/images/architecture.svg" alt="Fatiao アーキテクチャ図" width="96%" />
</p>

- **レンダラー分離**: `contextIsolation`・`sandbox` 有効、`nodeIntegration` 無効。型付きプリロード IPC のみ許可し、認証情報は一切レンダラーへ渡しません。
- **暗号化認証ストアとローカル OAuth ゲートウェイ**: API キーおよび OAuth トークンはメインプロセス内の暗号化ストア（`credentials.enc`）で管理し、ゲートウェイは `127.0.0.1` のみにバインドします。
- **OS サンドボックス実行**: エージェントワーカー（`@earendil-works/pi-coding-agent`）を Windows Restricted Token + Job Object または macOS Seatbelt 下で隔離実行します（フェイルクローズ設計）。

---

## 主な機能

- **マルチプロバイダー対応**: OpenAI / Anthropic / Google / DeepSeek / Moonshot / Groq / Mistral / Qwen / MiniMax / xAI / Azure / OpenRouter などの公式 API キー、カスタム互換エンドポイント、ならびに個人サブスクリプション向け OAuth ログインに対応（*各プロバイダーの利用規約に従ってご利用ください*）。
- **アーティファクト編集＆オフライン Office / PDF 出力**: `.docx` / `.xlsx` / `.pptx` / HTML / PDF をアプリ内で編集し、同梱 LibreOffice エンジン（MPL-2.0）でローカル変換できます。
- **プラグイン＆35種類の組み込みスキル**: ブラウザ操作、デスクトップ操作（`cua-driver`）、ローカル RAG（ONNX Runtime）、オフライン音声入力（Whisper）、文書・表計算・PDF・図解スキルを標準搭載。
- **9言語 UI**: 英語、簡体字中国語、繁体字中国語、日本語、韓国語、スペイン語、ロシア語、ベトナム語、アラビア語。

---

## ソースからのビルド

```bash
git clone https://github.com/haoyiyin/fatiaoagent.git
cd fatiaoagent
pnpm install

pnpm dev:desktop             # 開発モード起動
pnpm typecheck:desktop       # 型チェック
pnpm build:desktop           # 本番バンドル生成
node apps/desktop/scripts/run-selfchecks.mjs
```

詳細な設計とコントリビューション規約は [AGENTS.md](AGENTS.md) を参照してください。

---

## ライセンス

Copyright (C) 2026 **haoyiyin**.

本プロジェクトは **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** の下で公開されています。詳細は [LICENSE](LICENSE) および [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) をご覧ください。クローズドソースでの商用ライセンスが必要な場合は **haoyiyin** までお問い合わせください。
