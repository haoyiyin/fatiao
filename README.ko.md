<p align="center">
  <img src="apps/desktop/build/icon.png" alt="Fatiao 로고" width="96" height="96" />
</p>

<h1 align="center">Fatiao (발조 / 发条)</h1>

<p align="center">
  <strong>Electron, React, TypeScript로 제작된 로컬 우선(Local-First) 데스크톱 AI 에이전트.</strong><br/>
  자연어로 작업을 지시하면 도구를 선택해 OS 샌드박스 안에서 실행하고, 편집·내보내기가 가능한 문서, 스프레드시트, 슬라이드 및 파일을 직접 생성합니다.
</p>

<p align="center">
  <a href="https://github.com/haoyiyin/fatiaoagent/releases/latest"><img src="https://img.shields.io/github/v/release/haoyiyin/fatiaoagent?display_name=tag&style=flat-square" alt="최신 릴리스" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 라이선스" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey?style=flat-square" alt="Windows and macOS" />
  <img src="https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20TypeScript-3178c6?style=flat-square" alt="기술 스택" />
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <strong>한국어</strong>
</p>

---

## 다운로드

사전 빌드된 **Windows (x64)** 및 **macOS (Apple Silicon)** 설치 파일은 [**GitHub Releases**](https://github.com/haoyiyin/fatiaoagent/releases/latest)에서 다운로드할 수 있습니다.

| 플랫폼 | 패키지 | 참고 |
|---|---|---|
| **Windows (x64)** | `windows-x64-Fatiao-Setup-*.exe` / `.zip` | 사용자 단위 NSIS 설치 프로그램(`asInvoker`, 관리자 권한 불필요) 또는 포터블 `.zip`. |
| **macOS (Apple Silicon)** | `macos-arm64-Fatiao-*.dmg` / `.zip` | macOS 13 이상 지원. 오픈소스 빌드는 ad-hoc 서명되어 있으므로 Gatekeeper 차단 시 터미널에서 `xattr -cr /Applications/Fatiao.app` 실행 후 여세요. |
| **체크섬** | `SHA256SUMS.txt` | 다운로드 무결성 확인용 SHA-256 해시 목록. |

---

## 스크린샷

<p align="center">
  <img src="docs/images/workspace-dark.png" alt="Fatiao 데스크톱 워크스페이스" width="92%" /><br/>
  <em>작업 기록, 활동 히트맵, 파일 첨부 및 실행 승인 모드를 갖춘 미니멀한 워크스페이스.</em>
</p>

<p align="center">
  <img src="docs/images/plugins-dark.png" alt="Fatiao 내장 플러그인" width="92%" /><br/>
  <em>브라우저 제어, Computer Use, 로컬 지식 베이스, 파일 검색, 자동화, 메모리 및 9개 언어 팩으로 구성된 모듈형 플러그인 생태계.</em>
</p>

<p align="center">
  <img src="docs/images/oauth-models-dark.png" alt="Fatiao 모델 및 OAuth 설정" width="92%" /><br/>
  <em>공식 API 키 연결 및 로컬 PKCE OAuth 구독 계정 로그인과 실시간 사용량 모니터링.</em>
</p>

<p align="center">
  <img src="docs/images/about-dark.png" alt="Fatiao 정보 및 오픈소스 고지" width="92%" /><br/>
  <em>AGPL-3.0 라이선스 및 내장된 서드파티 오픈소스 고지 화면.</em>
</p>

---

## 아키텍처

<p align="center">
  <img src="docs/images/architecture.svg" alt="Fatiao 아키텍처 다이어그램" width="96%" />
</p>

- **렌더러 격리**: `contextIsolation`과 `sandbox`를 활성화하고 `nodeIntegration`을 차단하여 타입이 지정된 프리로드 IPC만 허용하며, 민감한 키는 렌더러에 노출되지 않습니다.
- **암호화 자격 증명 저장소 및 로컬 OAuth 게이트웨이**: 모든 API 키와 OAuth 토큰은 메인 프로세스의 암호화 저장소(`credentials.enc`)에 보관되며, 로컬 게이트웨이는 `127.0.0.1`에만 바인딩됩니다.
- **OS 샌드박스 워커**: Windows Restricted Token + Job Object 및 macOS Seatbelt 프로필로 격리된 별도 Node 워커에서 에이전트를 실행하며, 샌드박스를 사용할 수 없으면 fail-closed로 중단합니다.

---

## 주요 기능

- **다양한 모델 제공자**: OpenAI, Anthropic, Google, DeepSeek, Moonshot/Kimi, Groq, Mistral, Qwen, MiniMax, xAI, Azure, OpenRouter 및 사용자 정의 호환 엔드포인트와 개인 구독 OAuth 로그인을 지원합니다(*각 서비스 제공자의 이용약관을 준수해 주세요*).
- **네이티브 아티팩트 편집 및 오프라인 Office / PDF 내보내기**: 번들 LibreOffice 엔진(MPL-2.0)과 네이티브 OOXML 파이프라인을 통해 `.docx`, `.xlsx`, `.pptx`, HTML, PDF를 로컬에서 생성·변환합니다.
- **플러그인 팩 및 35개 내장 스킬**: 브라우저 제어, 데스크톱 자동화(`cua-driver`), 로컬 벡터 지식 베이스(ONNX Runtime), 오프라인 음성 입력(Whisper), 문서/표/슬라이드/PDF/OCR 스킬을 기본 제공합니다.
- **9개 언어 UI 기본 지원**: 영어, 중국어(간체/번체), 일본어, 한국어, 스페인어, 러시아어, 베트남어, 아랍어.

---

## 소스에서 빌드하기

```bash
git clone https://github.com/haoyiyin/fatiaoagent.git
cd fatiaoagent
pnpm install

pnpm dev:desktop             # 개발 모드 실행
pnpm typecheck:desktop       # 타입 체크
pnpm build:desktop           # 프로덕션 번들 빌드
node apps/desktop/scripts/run-selfchecks.mjs
```

상세한 아키텍처와 기여 가이드는 [AGENTS.md](AGENTS.md)를 참고하세요.

---

## 라이선스

Copyright (C) 2026 **haoyiyin**.

이 프로젝트는 **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** 라이선스 하에 배포됩니다. 전문은 [LICENSE](LICENSE)에서, 서드파티 고지는 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)에서 확인할 수 있습니다. 비공개 상업적 라이선스가 필요한 경우 **haoyiyin**에게 문의하세요.
