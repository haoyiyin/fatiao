# AGENTS.md

Operating guide for contributors (human or agent) working on **Fatiao / 发条**, a desktop AI agent.

This document describes the repository **as it is today**: layout, commands, architecture, the
contracts you must not break, and the gates a change has to pass. Keep it present-tense and
traceable — every claim here should point at a file that enforces it. Do not turn it into a
changelog; history belongs in git commits and pull requests.

---

## 1. What the product is

Fatiao is an Electron + React + TypeScript desktop app. A user describes a task in a chat, the
agent picks tools, runs them on the desktop, and produces **artifacts** (documents, spreadsheets,
decks, HTML, plain files). Artifacts are editable in-app and exportable to `docx` / `xlsx` /
`pptx` / `pdf`.

```
chat (natural language)
  → agent selects tools (built-in tools + host bridge + plugin tools)
  → tools execute on the desktop (missing arguments ⇒ the agent asks the user)
  → result becomes an artifact card in the library
  → the user edits / exports it
```

Automation is the same loop on a timer: the `automation` pack owns a goal and a schedule and calls
the same agent entry point. The host has **no scheduler** of its own — each pack owns its timers.

There is **no second product path**. No workflow graph, no visual flow editor, no event-source DSL.
If you feel you need one, open an issue first; do not reintroduce it.

## 2. Repository layout

```
apps/desktop/            Electron app (the product)
  src/main/              main process: windows, IPC, agent, artifacts, sessions, plugins
  src/preload/           the only IPC surface exposed to the renderer (typed allowlist)
  src/renderer/          React 18 + antd 5 UI
  resources/plugins/     bundled plugin packs (see §5)
  resources/skills/      bundled skills (see §6)
  resources/office/      Office engine launchers + per-platform payload
  resources/workshop/    workshop catalog
  e2e/                   Electron end-to-end harnesses
  scripts/               build, staging, selfcheck runner, gates
packages/shared/         @fatiao/shared: path constants, error codes, artifact models
scripts/                 repo-level helpers (KB fixtures, desktop smoke checklist)
agent/                   static fixture data used by agent selfchecks
```

`@fatiao/shared` is consumed as source (`packages/shared/src/index.ts`); there is no build step for
it. Anything that both main and renderer need (error codes, session projection, office models)
belongs there rather than being duplicated.

Inside `apps/desktop/src/main/` the important directories are:

| Path | Responsibility |
|---|---|
| `agent/` | agent session, prompts, model selection, approvals, compaction, sandboxing |
| `agent/credentials/` | sealed credential store (see §7) |
| `agent/oauth/` | subscription-account OAuth gateways and quota tracking |
| `agent/sandbox/` | sandboxed worker, filesystem jail, per-OS isolation |
| `artifact/` | artifact store, parsing, rendering, OOXML export, PDF |
| `session/` | on-disk session store, transcripts, uploads |
| `plugins/` | plugin host bridge (the pack API) |
| `tools/` | built-in tool families and the tool deny list |
| `workspace/` | slide/document dev-server workspaces |
| `activity/`, `ideas/`, `notify/` | activity feed, suggestions, desktop notifications |

## 3. Prerequisites and commands

Requirements: **Node.js 22+**, **pnpm 9** (the repo pins `packageManager`), Python 3 only for the
handful of `*.selfcheck.py` gates.

```bash
pnpm install                 # hoisted linker, both target archs (see .npmrc / package.json)
pnpm dev:desktop             # run the app in dev mode
pnpm build:desktop           # electron-vite build (main + preload + renderer + worker)
pnpm typecheck:desktop       # tsc --noEmit for tsconfig.node.json and tsconfig.web.json
```

From `apps/desktop/` the same scripts are available directly (`pnpm run typecheck`, `pnpm run build`,
`pnpm run package`).

**Selfchecks** are the primary gate in this repository — small, dependency-free node scripts that
assert one behaviour each:

```bash
# one file, from the repo root
node --import tsx apps/desktop/src/main/artifact/store.selfcheck.mjs
node apps/desktop/src/main/dataroot.selfcheck.mjs        # plain node when the file says so

# everything
node apps/desktop/scripts/run-selfchecks.mjs
```

The runner discovers files by directory (`apps/desktop/src/**`, `packages/shared/src/**`,
`apps/desktop/scripts/*.selfcheck.mjs`, `apps/desktop/resources/plugins/**`,
`apps/desktop/resources/skills/**`, plus `*.selfcheck.py`). **Placement is registration** — there is
no per-file list to update.

**End-to-end harnesses** drive a real Electron process:

```bash
node apps/desktop/scripts/run-e2e-all.mjs
FATIAO_E2E_ONLY=browserFetchE2e node apps/desktop/scripts/run-e2e-all.mjs
```

Exit code `2` means SKIP and is never a pass. Reports land under `tmp_stubs/e2e-reports/`.

**Packaging** scripts live in `apps/desktop/package.json` and are the single source of truth for the
chain (payload staging → verification → native rebuild → build → `electron-builder` → packaged export
smoke). Run them from `apps/desktop/`:

```bash
pnpm package:desktop:x64     # Windows x64 NSIS
pnpm package:mac             # macOS arm64 dmg
pnpm package:linux           # Linux
```

`node apps/desktop/scripts/privacy-scan.mjs` scans everything that ships to users for build-machine
paths and internal identifiers. It fails closed: a missing target is an error, not a pass.

## 4. Architecture

**Processes.** `src/main/index.ts` owns windows (`contextIsolation: true`, `nodeIntegration: false`,
`sandbox: true`), the tray, startup seeding and the store gate. The renderer cannot spawn processes
and cannot read secrets.

**IPC.** `src/preload/index.ts` is the only bridge: a typed allowlist of channels and methods.
Renderer-visible model/key state is deliberately secret-free. Handlers in main validate the sender
(`ipcSender.ts`) before doing anything privileged.

**Agent seats.** `resolveRunPath()` in `agentIpc.ts` chooses exactly one of two execution paths
based on the sandbox setting:

- `inproc` — the agent session runs inside the Electron main process (sandbox off).
- `sandboxed-worker` — the agent session runs in a separate Node process
  (`out/main/agentWorker.js`) with a restricted token, low integrity level and a job object on
  Windows, or a seatbelt profile on macOS. Desktop tools are still executed by main over a JSONL
  protocol.

**Tool surface.** Built-in tools live in `src/main/tools/` (registry, families, deny list). Tools
contributed by packs are registered through the host bridge (§5). `tools/denyList.ts` is the single
place where a capability is banned outright (for example process spawning on arbitrary pids).

**Artifacts.** `artifact/store.ts` is the source of truth (`<dataRoot>/library/index.json` plus one
JSON file per card). Bytes live next to the session that owns them, under
`<dataRoot>/sessions/<dir>/.artifacts/`. `artifact/schema.ts` defines `content.format`
(`document`, `spreadsheet`, `deck`, `html`, `file`, …). Parsing/rendering/export are separate modules
(`parseDoc`, `renderSheet`, `docxOoxml`, `xlsxOoxml`, `pptxOoxml`, `pdf/`).

**Sessions.** `session/store.ts` and `session/sessionLayout.ts` own the on-disk layout: one directory
per session with `transcripts/*.jsonl`, `subagents/<id>/`, attachments and artifacts. Multi-turn
history is persisted as JSONL on disk; in-memory-only session managers are not an option.

**Office engine.** `resources/office/` ships launcher scripts plus per-platform payload;
`artifact/officeEngine.ts` is the host-side wrapper. A missing engine surfaces as
`E_OFFICE_BINARY_MISSING` — never silently switch to a different engine.

**Workspaces.** `workspace/` manages an embedded dev server and `WebContentsView` used by the slide
and document workbenches, including toolchain probing and node provisioning.

**Knowledge base.** The `knowledge` pack is workshop-only since #31 (not bundled or
auto-seeded; its catalog entry is the manual-install registry). When installed, parsing,
embedding and retrieval run in its separate worker under
`resources/plugins/knowledge/kb-node/` (stdio JSON-RPC). The host never runs ONNX itself, and the
worker exits by draining stdin rather than calling `process.exit()`. The host-owned Windows
VC++ runtime ships separately under `resources/msvc/<platform>/`.

## 5. Plugins

A plugin pack is a directory under `apps/desktop/resources/plugins/<slug>/` (user-installed packs
live under the data root). The folder name is the id.

```
plugin.json        required: { id, name, nameEn, description, descriptionEn, version, api: 2, bricks }
backend.js         optional: ESM module exporting `register(ctx)`
tools.json         optional: tool definitions contributed to the agent
provider.json      optional: model-provider line (protocol + model list)
ui/client.js       optional: renderer-side UI, evaluated in a sandboxed context
locales.json       optional: pack-local strings (registered under `plugin.<slug>.`)
hostLocales.json   optional: host-UI translations a locale pack provides
```

`register(ctx)` receives the host bridge: `registerTool`, `registerIpcChannel('<slug>:…')`,
`registerService`, `registerRetrieval`, `onLifecycle`, `require`, and `host.call`. Two allowlists
bound what a pack can reach — `REQUIRE_ALLOWLIST` in `src/main/plugins/hostBridge.ts` (koffi,
linkedom, turndown, readability, electron, the fff indexer, better-sqlite3, and the `node:fs` /
`node:path` / `node:child_process` builtins) and `HOST_SERVICE_ALLOWLIST` (agent run/cancel, tool
invocation, session dir, plugin config, ask, memory, one-shot LLM calls, model-store change
notification, annotations, approval, provider keys and OAuth). Unknown names throw; nothing is
implicitly reachable. Single-shot LLM host calls are additionally rate-limited per pack, capped in
prompt size, and time-limited.

UI extension points ("seats") are declared in `src/main/pluginSeats.ts` and mirrored by
`src/renderer/src/slots/SlotHost.tsx`. A pack renders into a seat by shipping a UI bundle for it.

**Seeding and updates.** `seedPlugins.ts` copies bundled packs into the data root on first install
and then applies the update rule: a newer bundled version wins; an equal version is copied only when
the pack body genuinely differs (including "bundle has a file the installed copy lacks"); an older
bundle keeps the installed copy. User-owned `config.json` and pack `data/` directories are never
overwritten. Uninstalled slugs are tombstoned in `uninstalled.json` and are not resurrected.

**Authoring.** New packs should start from an existing pack of the same shape (a provider pack for a
model provider, `todo`/`automation` for host-integrated packs) and must pass
`node apps/desktop/scripts/pluginPacks.selfcheck.mjs` (manifest schema, tool schema, `ui/client.js`
parses, declared natives match `backend.js` registrations).

## 6. Skills

A skill is a directory under `apps/desktop/resources/skills/<slug>/` containing `SKILL.md`
(front matter + instructions) and optionally `references/`, `scripts/`, assets and its own
`*.selfcheck.mjs`. Skills are prompt-side knowledge: the agent reads them when a task matches.

The factory set is enumerated in `src/main/skillsStore.ts` (`FACTORY_SKILLS`) and mirrored by the
workshop catalog. Seeded skills are refreshed by content digest: if the bundled tree differs from the
recorded digest the whole directory is replaced (old copy renamed aside, restored on failure).
Retired slugs are tombstoned and are neither re-seeded nor resurrected.

Host-visible copy for skills and packs is localised through `locales.json` / the `locale-*` packs.
If a pack declares translations, they must actually be used.

## 7. Security and credential isolation

These are hard invariants. Each is enforced by a named file; do not weaken one to make a feature
easier.

1. **Sandboxing is strict.** With the sandbox on, work happens only in the sandboxed worker. If the
   OS refuses the required restrictions, the app stops with `E_SANDBOX_UNAVAILABLE` — it never falls
   back to running unsandboxed in the main process (`agent/sandbox/sandboxStrict.selfcheck.mjs`,
   `agent/agentErrors.ts`). The sandbox is not a network filter: it restricts filesystem and process
   access, not egress.
2. **Writes stay inside the jail.** Filesystem writes are allowed only under the data root and
   session roots (`agent/sandbox/fsJail.ts`). Uploads are containerised, reserved/invalid names are
   rejected before touching disk, and a single upload has a size cap (`session/ingest.ts`). A failed
   upload batch rolls back as a unit: file, artifact document, index row and import index entry.
3. **Secrets never reach the renderer.** Credentials live in a sealed store
   (`agent/credentials/encryptedStore.ts`, `<dataRoot>/agent/credentials.enc`) plus `models.json`.
   The legacy plaintext `agent/auth.json` is migrated and sealed at startup
   (`agent/credentials/migrate.ts`). Preload exposes only secret-free status. Packs that need a key
   go through the `saveProviderKey` host service and are stored as `plugin_<slug>` — never in the
   pack's own `config.json`.
4. **OAuth tokens stay in main.** Subscription-account tokens are held only by the credential store.
   The local gateway binds `127.0.0.1`, requires a per-process bearer token, strips `x-api-key` and
   `cookie` before forwarding upstream, and aborts the upstream stream when the client disconnects
   (`agent/oauth/gateway.ts`). The sandboxed worker receives a bridge descriptor, never a real token.
   Refresh is single-flight per provider and must never run inside a credential-store transaction.
5. **Local proxies bind loopback.** Any in-process HTTP proxy a pack starts listens on `127.0.0.1`
   only, on a documented port.
6. **Least privilege on Windows.** The app manifest requests `asInvoker`; do not switch it to
   `requireAdministrator` (`electron-builder.yml`, `electron-builder.arm64.yml`).
7. **No arbitrary process control.** Process signalling on arbitrary pids is not bridgeable
   (`tools/denyList.ts`). Pack code reaches the OS only through the allowlisted `require` set.
8. **Everything shipped is scanned.** `scripts/privacy-scan.mjs` runs over `resources/` before
   packaging and fails closed on build-machine paths and internal identifiers.
9. **Main IPC sender checks are main-frame-only and fail-closed.** `isTrustedSender`
   (`ipcSender.ts`) compares the sender frame's own identity against
   `mainWindow.webContents.mainFrame`, so child iframes inside the app window are untrusted, and
   returns false when there is no main window to match against.
10. **Attachment and session path containment is cross-platform.** Caller-supplied paths in
    `attachments[].relPath`, `session:deleteDir`, `session:loadTranscript` and
    `session/ingest.ts` are validated with `realpathSync` plus `path.sep` (never hardcoded `'/'`),
    and protected directories (`main` / any main chat, `.staging`, indexed session folders) are
    rejected before touching disk.
11. **macOS Seatbelt SBPL regexes use raw single-backslash escapes and protect host config files.**
    `sbplRegex()` in `agent/sandbox/darwinProfile.ts` emits raw Apple SBPL `#"..."` regex literals
    (`\.`, `\(`, `\)` — never double-escaped `\\.`), restricts `writableRoots` to explicit
    subdirectories, and denies writes to `agent/mcp.json`, `agent/credentials.enc`, `settings.json`,
    `bots/bots.json`, and `agent/plugins/**` (allowing only `agent/plugins/<slug>/data/**`). Verify
    changes against real `/usr/bin/sandbox-exec` on macOS, not only string selfchecks.
12. **Credential and artifact indexes fail closed on I/O errors without wiping user data.** Under
    `strictRead: true`, `agent/credentials/encryptedStore.ts` invalidates `fileCache` and throws on
    transient lock/I/O errors (`EBUSY`/`EACCES`/`EPERM`), while corrupt JSON bytes read from disk
    return empty uncached so a subsequent write can recover (`encryptedStore.selfcheck.mjs`,
    `credentialStore.selfcheck.mjs`). `artifact/store.ts#loadIndexState()` distinguishes `missing`
    from `unreadable` so a corrupt `library/index.json` is never overwritten with an empty index on
    startup or cleanup, and enforces case-insensitive Windows path containment plus sensitive-root
    guards (`artifact/storeIndexAndPathJail.selfcheck.mjs`).
13. **Relocated artifact roots fold case, never trust a raw prefix.** `session/sessionLayout.ts`
    and `artifact/store.ts` resolve paths via `path.resolve()` + `realpathSync.native()`, prove
    strict-child containment via `path.relative()` (never raw prefix `startsWith`), fold case +
    NFC on both `win32` and `darwin`, and deny `channels`, `bots`, `logs`, and `bots.json` under
    `dataRoot`. macOS Seatbelt SBPL regexes (`agent/sandbox/darwinProfile.ts`) use case-insensitive
    `[aA]` classes (`toCaseInsensitiveSbplRegex`) so APFS case variants cannot bypass protected denies.
14. **Window navigation and external links stay trusted-scheme only.** `mainWindow.webContents`
    blocks untrusted `will-navigate` via `isTrustedAppUrl()` and denies `will-attach-webview`;
    `isTrustedSender()` also checks `sender.url` when present, and `workshop:status`/`workshop:list`
    require it. WeChat channel login URLs (`bots/channels/wechat/`) require `https:` before
    `shell.openExternal`. `MarkdownEditor`/`mdModel.ts` escape every interpolated HTML attribute
    with `escAttr()` (`"` and `'`) and enforce URL allowlists (`isSafeLinkUrl`/`isSafeImageSrc`, rejecting `javascript:`, `file:`, `data:image/svg+xml`).
15. **Archive reads are bounded and export names are Windows-safe.** All OOXML/ZIP reads
    (`artifact/pptxMedia.ts`, `officeIngest.ts`, `convertSpreadsheet.ts`) stream through
    `readZipEntryBounded()` with per-entry/total/entry-count caps. `exportFileName()` normalises
    leading dots on `ext`, strips Windows-illegal/control chars and trailing dots/spaces, and prefixes reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`).
16. **Node fs jail blocks link escapes, dangling symlinks, and protected-ancestor tampering; OAuth
    forwarding stays strictly origin-pinned.** `agent/sandbox/agentWorker.ts` must pass `{ dataRoot }`
    explicitly to `installFsJail(sandboxRoots, { dataRoot })` rather than relying solely on the
    `FATIAO_DATA_ROOT` env var. `agent/sandbox/fsJail.ts` validates both `[0, 1]` on
    `link`/`linkSync`/`promises.link`, resolves dangling symlinks iteratively in `canonicalizePath()`
    with a 40-hop fail-closed loop guard, patches `rmdirSync`/`utimes*`/`lutimes*`, and denies
    destructive/metadata operations on strict ancestor directories of protected host paths
    (`<dataRoot>`, `agent`, `bots`, `agent/plugins`, `agent/plugins/<slug>`)
    (`agent/sandbox/fsJail.protected.selfcheck.mjs`). Upstream OAuth forwarding
    (`agent/oauth/providers/grok.ts`) enforces `allowedOrigins` strictly with no hardcoded loopback
    or `localhost` bypasses in production (`agent/oauth/providers/grok.selfcheck.mjs`).
17. **Per-bot structured memory and consolidation stay physically partitioned and fail-closed on
    inferred/forgotten entries.** Every Bot owns an isolated memory directory (`default` keeps
    `<dataRoot>/agent/plugins/memory/data`, custom bots use `<dataRoot>/bots/<botId>/memory`
    and never widen worker sandbox roots to `<dataRoot>/bots/<botId>`), an isolated `sessions.db`
    (`facts`, `facts_fts`, `fact_versions`, `fact_entities`, `fact_tombstones`, `memory_suggestions`,
    `consolidation_runs`), and `CONSOLIDATION.md`. All caches (DB handles, session fingerprints, recall
    anti-repeat windows, consolidation locks) are keyed per bot/dir/sessionId; `inferred` facts are
    never auto-promoted into `USER.md`/`MEMORY.md` without user confirmation; forgotten entries
    leave permanent tombstones (`memory/factStore.selfcheck.mjs`, `memory/consolidation.selfcheck.mjs`,
    `bots/hostMemoryUpgrade.selfcheck.mjs`). Bot deletion cancels consolidation and closes the bot's
    SQLite WAL handles before `rmSync`.

## 8. Coding conventions

- **TypeScript everywhere, strict.** Main, preload, renderer and shared are `tsc --noEmit` clean
  under both `tsconfig.node.json` and `tsconfig.web.json`.
- **No plain JavaScript in the main bundle.** 禁止 `.js` modules in the `Electron main`
  build: main-process code is authored in TypeScript and built by electron-vite. Pack code
  (`resources/plugins/**/backend.js`) is the documented exception — it is ESM loaded by the host
  bridge, not part of the main bundle.
- **Errors carry codes.** User-visible failures use the `E_*` codes in
  `packages/shared/src/errors.ts` and are translated at the UI edge. Do not invent ad-hoc strings in
  the main process; do not translate a code by substring-matching a message.
- **IPC is typed and validated.** Add channels to the preload allowlist and the type declarations
  together; validate payloads in main. Never widen the preload surface "temporarily".
- **UI strings are localised.** Add keys to `MESSAGE_KEYS` and the zh/en dictionaries in
  `src/renderer/src/i18n/i18n.ts`, and to every `resources/plugins/locale-<code>/hostLocales.json`.
  `hostLocaleParity.selfcheck.mjs` enforces the key sets in both directions.
- **Office output follows OOXML.** Exports are real OOXML packages: `compression: 'DEFLATE'`,
  `createFolders: false`, correct element order, no STORE fallback, no regex surgery on XML. The
  `opcPackageConventions` and `*Ooxml` selfchecks pin this.
- **The agent runtime is a pinned dependency.** `@earendil-works/pi-coding-agent` is an exact
  version in `apps/desktop/package.json` and must match the lockfile specifier
  (`scripts/piDependencyPin.selfcheck.mjs`). Ranges are forbidden: the shipped app resolves whatever
  `node_modules` holds.
- **Temp fixtures are disposable.** Selfchecks and tests create `mkdtempSync(join(tmpdir(), 'fatiao-…'))`
  directories and remove them in a `finally`.
- **Keep modules single-purpose.** One behaviour per file with a colocated
  `<module>.selfcheck.mjs`; prefer extending an existing helper over adding a parallel one.
- **Horizontal rows stay logical.** In the RTL scroller/label split (`.ft-heatmap-scroll` plus
  `[dir='rtl'] .ft-heatmap-body` in `App.css`) the inner timelines are pinned to LTR while the
  scroller keeps the document direction, because Chromium's RTL model puts the newest week at
  `scrollLeft === 0` and the oldest at `-max` (`chat/heatmapPin.ts`). KPI rows therefore separate
  their cells with logical `border-inline-start` / `padding-inline-start`, never physical
  `border-left` / `padding-left`, or the divider lands on the wrong cell under `[dir=rtl]`.
- **Device-flow OAuth stays origin-pinned.** Adapters in `agent/oauth/providers/` (`grok.ts`,
  `minimax.ts`, …) resolve `verification_uri` against their configured OAuth origin, allowing
  loopback HTTP only for local test servers and trusted HTTPS vendor domains otherwise. A provider
  that echoes an arbitrary URI from the token response hands the user to an attacker-controlled page.
- **Locale overlays resolve case-insensitively.** `i18n.ts#normalizeLocale()` normalises BCP-47
  region/script subtags (`zh-CN` / `zh-Hans` → `zh`, `zh-TW` / `zh-Hant` → `zh-hant`, `en-US` →
  `en`) and lowercases before overlay lookup, so callers hit the matching overlay pack instead of
  silently falling back to English; `t()`, `loadSettings()` and `antdLocale` all go through it.
- **Stream retry reset and ACP/OAuth invariants.** On `auto_retry_start`, the main-process agent
  lanes (`agent/sandbox/agentWorker.ts` for sandboxed runs, `agent/piSession.ts` for in-proc) reset
  `deltaSeq` / `assistantTextChars` and emit `retry_reset`; the renderer
  (`useAgentBridge.ts`) handles `retry_reset` to drop aborted partial assistant bubbles before the
  retry appends. `antigravityAcp.ts` resolves `dataRoot` lazily per call (never frozen at import
  time), and every OAuth refresh path goes through `singleFlightRefresh` with bounded fetch
  timeouts (`agent/oauth/providers/claude.ts`).
- **Renderer root and editor safety.** `main.tsx` wraps `SettingsProvider` and `ThemedApp` in
  `GlobalErrorBoundary`; `MarkdownEditor` keeps all React hooks above conditional returns;
  `PdfViewer` bounds its document cache (`PDF_DOC_CACHE_MAX`) and destroys evicted proxies.
- **Host-registered agent tools need approval copy and scoped broadcasts.** A tool such as
  `chat.react` requires a localized entry in `src/main/activity/approvalCopy.ts`; reaction
  broadcasts filter `BrowserWindow.getAllWindows()` down to app renderer URLs, and
  renderer-originated `agent:reactToMessage` calls pass `alreadyPersisted: true` so the event is
  not written to `ui-events.jsonl` twice.
- **ACP pool FIFO admission and offline Steam retry cooldown.** Cold-start concurrency in
  `agent/acp/acpSessionPool.ts` admits waiters strictly FIFO (`admittedCreating`) up to the pool cap
  before returning `E_ACP_POOL_EXHAUSTED` (`acpSessionPool.selfcheck.mjs`); offline
  `workshop/steamClient.ts` enforces a 3-second cooldown between failed `SteamAPI_Init` retries to
  prevent IPC stalls and log storms (`steamClientRetryCooldown.selfcheck.mjs`).
- **Persistent stores fail closed, never wipe on a transient lock.** `settings/store.ts` retries
  transient Windows locks (`EBUSY`/`EPERM`/`EACCES`), never pins `cacheMtimeMs` to a failed read,
  writes timestamped `.corrupt.<ts>.bak` backups, and fails closed in `setMainSettings()`.
  `session/uiEvents.ts` caches `lastSeqByFile` via trailing-chunk reads instead of O(N^2) full-file scans; `sweepDraftSessions()` uses `loadIndexOrEmpty()` without clobbering corrupt indexes.
- **Quit has one awaited barrier; Steam/OAuth retries are abortable.** Never register standalone
  fire-and-forget `app.on('before-quit')` handlers in submodules (`workspace/registry.ts`,
  `desktopView/ipc.ts`); await async teardown (`disposeOAuthHost`, `stopAllWorkspaces`,
  `disposeDesktopView`, `disposeContainerDesktop`) inside `src/main/index.ts`'s bounded barrier.
  `purgeBotBrowserData` skips materialising non-existent Chromium partitions and bounds
  `clearStorageData`/`clearCache` timeouts. Steam auto-connect (`fatiaoai.ts`) retries `no-steam`
  past `STEAM_RETRY_COOLDOWN_MS` (with `{ force: true }`), aborts on manual FatiaoAI login/logout,
  and guards `store.modify` against overwriting manual sign-in; `SteamHelperHost` kills timed-out
  children and ignores stale-child events.
- **Renderer lanes stay parallel; tabs and RTL stay accessible.** Never place inline `await`
  inside `Promise.all([...])` (`useChatModelOptions.ts`), and never block local custom-model
  refresh on remote HTTPS catalog fetches (read the cached snapshot immediately, refresh live in
  background). Keep `OutputPanel` tabs non-nested (`<div role="tab">` with sibling
  `<button class="ft-output-tab-select">` and `<button class="ft-output-tab-close">`), clamp
  `ModelPicker`'s roving `active` index on shrink, keep `[dir='rtl'] .ft-shell-expanded
  .ft-output-overlay { max-width: none; }` above the collapsed RTL floor, wrap directional `→`
  arrows in `.ft-dir-arrow`, and guard `SearchPanel` keydowns against CJK IME composition
  (`isComposing || keyCode === 229`).
- **Deletion purges derived state; rename and host i18n stay 9-locale and IME-safe.**
  `search/index.ts#removeSessionsFromIndex()` queries `messages.file_path` (never `path`) and
  `session:deleteDir` (`sessionIpc.ts`) calls it on removal so deleted sessions leave no ghost hits
  (`search/searchIndex.selfcheck.mjs`). `customModels/store.ts#removeCustomModel()` clears dangling
  `lastModel` pointers and removes the deleted model's sealed credential
  (`customModels/store.selfcheck.mjs`). Every sidebar session-row handler (`layout/LeftSidebar.tsx`)
  guards `if (renamingId === s.id) return` before `requestComposerFocus()` and guards rename
  `onPressEnter` against IME composition (`isComposing || keyCode === 229`)
  (`layout/rename.selfcheck.mjs`). Host renderer views (`output/ArtifactView.tsx`,
  `output/editors/HtmlPageEditor.tsx`) route all visible copy through `t(locale, ...)` with parity
  across all 7 shipped `locale-*/hostLocales.json` packs and format dates via `localeToLangTag()`
  (`i18n/r3LocaleRtlHardening.selfcheck.mjs`, `pluginHost/hostLocaleParity.selfcheck.mjs`).
- **Optional-pack IPC shells register unconditionally and fail structurally.**
  `registerKnowledgeIpc(dataRoot)` (`src/main/pluginHost/knowledgeShell.ts`, called once at boot in
  `src/main/index.ts`) registers all `knowledge:*` channels unconditionally and is idempotent per
  registrar (`WeakSet`), returning structured `PACK_MISSING` (`E_PLUGIN_DISABLED`) when no
  knowledge pack is active instead of letting Electron reject with `No handler registered`. Only
  `registerKnowledgeTools()` and pack backend `setDataRoot` remain gated behind
  `knowledgeWanted(dataRoot)` (`pluginHost/knowledgeIpcAlwaysRegistered.selfcheck.mjs`).
- **Pack-private MCP clients separate handshake timeout, track `_initialized`, and handle
  pre-aborted signals.** `resources/skills/plugin-authoring/templates/internal-mcp/mcp-client.mjs`
  decouples `initTimeoutMs` (`Math.max(requestTimeoutMs, 10_000)`) from per-call
  `requestTimeoutMs`, requires both `running && _initialized` before treating `start()` as ready
  (sharing `_startPromise` across concurrent callers and tearing down the child on init failure),
  and rejects pre-aborted `AbortSignal`s before writing to stdin or arming timers
  (`resources/skills/plugin-authoring/internalMcp.selfcheck.mjs`).
- **CSS theme tokens keep `:root` / `[data-theme="light"]` parity; DOM selfchecks wait on
  settlement, not fixed sleeps.** Every `--ft-*` custom property defined in `:root` (e.g.
  `--ft-ease`, `--ft-danger-text`) must have a matching entry in `[data-theme="light"]` in
  `src/renderer/src/App.css`, and feature styles must use semantic tokens rather than bare hex
  literals (`chat/messageReactions.selfcheck.mjs`, `layout/multiBotUi.selfcheck.mjs`). Headless
  React/antd selfchecks (such as `plugins/quietHoursControl.selfcheck.mjs`) must poll bounded
  settlement predicates rather than hardcoding fragile `sleep(120)` delays.
- **Steam WebAPI auth tickets are serialized per client with an explicit timeout.**
  `steamworks.js@0.4.0` holds a single `TicketForWebApiResponse` callback slot: a concurrent
  `getAuthTicketForWebApi` call drops the earlier sender (`Error: channel closed`), and its default
  10s Rust `tokio::time::timeout` drops `rx` before `drop(callback)`, which can trigger an
  uncatchable `src/api/auth.rs:144` `tx.send(...).unwrap()` abort under startup load or slow Steam CM
  round-trips. Requests go through one in-flight promise per client and pass an explicit
  `STEAM_AUTH_TICKET_TIMEOUT_SECONDS = 60` (`workshop/steamProfile.ts`,
  `workshop/steamProfile.selfcheck.mjs`).
- **Pass an identity `map` to `exceljs` CSV reads (`wb.csv.readFile(abs, { map: (value: string) => value })`).**
  `exceljs@4.4.0`'s default CSV mapper runs 4 `dayjs` format parses on every non-numeric cell
  (locking the main process at 99% CPU for >3 minutes on an 80×2500 CSV) and silently coerces
  leading-zero IDs (`"00123"` → `123`) and ISO date strings into JS `Date` objects
  (`artifact/officeHtmlSanitize.ts`, `artifact/officeIngest.selfcheck.mjs`).
- **Auto-mode approval uses a three-layer fail-closed Smart Gate; sandbox workers forward verdicts verbatim.**
  In `auto` mode (`agent/toolApproval.ts`), every call passes Pre-Gate floors (anti-obfuscation hardline
  detection in `agent/approvalDetection.ts` and user `denyPatterns` in `agent/approvalPolicy.ts`), Layer-0
  deterministic rules (`agent/approvalRules.ts`), Guardian auxiliary LLM review reusing the session model
  (`agent/approvalGuardian.ts`, comment-stripped and XML-isolated, one-shot `APPROVE` only), and a real
  blocking host approval card (`agent/approvalUi.ts` + `chat/ApprovalCard.tsx`) with server-side one-shot
  enforcement; unattended runs fail closed (`source: unattended`) and `skip` mode remains untouched.
  `agent/sandbox/agentWorker.ts` must forward both `source` and `terminate` verbatim and keep
  `WORKER_APPROVAL_HOST_TIMEOUT_MS` above the maximum confirmation timeout (`approvalSmartGate.selfcheck.mjs`,
  `approvalCard.selfcheck.mjs`).
- **Model pick protects explicit candidates from the invented head.**
  `agent/runModelPick.ts#pickRunModel` receives leading `explicitCandidates` (`sessionModelOverride`,
  `bot.defaultModel`) with `explicitCount` and must never drop them when they equal `inventedHead`
  (`runnable[0]`); only implicit fallbacks (`lastModel`, `settingsPair`) may be filtered when
  `inventedHead` is set (`agent/runModelPick.selfcheck.mjs`).
- **Resident sandbox workers bind `ModelRuntime` to the active session lifetime.**
  `agent/sandbox/agentWorker.ts` holds `activeModelRuntime` alongside `activeSession` and clears both
  together whenever the session is disposed. Reused runs apply custom providers, OAuth bridges and
  start-frame credentials onto `activeModelRuntime` so cross-provider `session.setModel()` never fails
  with `No API key for <provider>/<model>` (`agent/sandbox/workerReuseModelSwitch.selfcheck.mjs`).
- **Concurrent IM approval callbacks edit the card once.**
  `bots/channels/approvalBridge.ts` and `bots/channels/telegram/inbound.js` distinguish the winning
  resolution from stale/duplicate 0ms callbacks: only the callback that actually resolved may edit
  the approval card text, while stale duplicates only answer the callback toast and never overwrite
  the resolved card (`bots/channels/telegram/approvalRace.selfcheck.mjs`).

### Anti-patterns

```ts
// WRONG: two concurrent WebAPI ticket requests; the default 10s native timeout
await Promise.all([client.auth.getAuthTicketForWebApi(id), client.auth.getAuthTicketForWebApi(id)])
// CORRECT: one in-flight request per client, explicit generous timeout
await serializeTicketRequest(client, () => client.auth.getAuthTicketForWebApi(id, STEAM_AUTH_TICKET_TIMEOUT_SECONDS))

// WRONG: gating the optional pack's IPC shell behind the pack being installed
if (knowledgeWanted(dataRoot)) registerKnowledgeIpc(dataRoot) // Electron: No handler registered
// CORRECT: register every channel at boot (idempotent), return a structured result per call
registerKnowledgeIpc(dataRoot) // no active pack → PACK_MISSING / E_PLUGIN_DISABLED

// WRONG: one timeout for handshake + calls, no readiness latch, pre-aborted signal ignored
await this.request('initialize', params, { timeoutMs: requestTimeoutMs })
if (this.running) return this
// CORRECT: separate initTimeoutMs, share _startPromise, require running && _initialized,
// and reject signal.aborted before writing to stdin or arming timers

// WRONG: --ft-danger-text defined only in :root; feature CSS hardcodes #d93025;
//        headless test sleeps 120ms and hopes React/antd has settled
// CORRECT: mirror the token in [data-theme="light"], use var(--ft-danger-text),
//          and poll a bounded settlement predicate in the selfcheck

// WRONG: exceljs default CSV mapper; 4 dayjs parses per non-numeric cell, and
//        leading-zero IDs / ISO dates coerced to numbers / Date objects
await wb.csv.readFile(abs)
// CORRECT: identity map keeps every cell a string and skips the dayjs parses
await wb.csv.readFile(abs, { map: (value: string) => value })

// WRONG: soft-boundary re-issue permit or stripping source/terminate across the sandbox bridge
return { allow: res.allow, reason: res.reason, source: rules as const } // drops terminate + breaks prefix
// CORRECT: real blocking host approval card (fail-closed unattended) and verbatim bridge passthrough
return { allow: res.allow, reason: res.reason, source: res.source, ...(res.terminate === true ? { terminate: true } : {}) }

// WRONG: process-wide single fingerprint cache across bots, auto-promoting inferred facts, or resolving global lastModel ahead of bot.defaultModel
let _lastFingerprint: string | null = null
if (score >= 0.72) addMemoryEntry(dir, 'memory', fact.content) // promotes unconfirmed inferred facts
// CORRECT: key caches per (dataDir, sessionRoot), require origin in {said, confirmed} for promotion, and check bot.defaultModel before global lastModel
const _lastFingerprints = new Map<string, string>()
if ((fact.origin === 'said' || fact.origin === 'confirmed') && score >= PROMOTE_MIN_SCORE) addMemoryEntry(dir, target, fact.content)

// WRONG: the inventedHead filter drops explicitCandidates, a throwaway ModelRuntime misses reused-run credentials, or a stale approval callback overwrites the resolved card
// CORRECT: exclude only implicit fallbacks via explicitCount, apply credentials to activeModelRuntime and clear it with activeSession, and edit the card only for the newly resolved callback

// WRONG: formatting Node/undici fetch failures from err.message only drops err.cause diagnostics (ECONNRESET, UND_ERR_CONNECT_TIMEOUT)
function sanitizeRelayError(err: unknown) { return sanitizeOAuthError(err instanceof Error ? err.message : String(err)).replace(/\bsk-[A-Za-z0-9_-]+/g, '[REDACTED]') }
// CORRECT: walk err.cause (depth 3, WeakSet cycle guard), keep code + message details, and redact credentials across the whole formatted string
sanitizeRelayError(new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }))
// → "fetch failed (ECONNRESET: socket hang up)"
```

## 9. Writing a selfcheck

Selfchecks are how this repo prevents regressions. Rules:

1. Put the file next to the module it covers, name it `<module>.selfcheck.mjs`, and start it with a
   comment explaining **why** the gate exists and the exact `run:` command.
2. Use `node:assert/strict` (or an explicit `check()` counter), print your own assertion count, and
   exit non-zero on failure. Pure node only — no Electron imports (those belong in `e2e/`).
3. **Every gate needs a negative control.** Flip the implementation back to the old behaviour and
   confirm the gate goes red; otherwise it is decoration.
4. Document plain-`node` requirements in the header when the file uses `registerHooks` or `data:`
   URL stubs; the runner retries failures once with plain node.

## 10. Gates a change must pass

| Gate | Command | Expectation |
|---|---|---|
| Typecheck | `pnpm typecheck:desktop` | both tsconfigs exit 0 |
| Selfchecks | `node apps/desktop/scripts/run-selfchecks.mjs` | no new failures; never delete coverage |
| Privacy | `node apps/desktop/scripts/privacy-scan.mjs` | exit 0, no findings |
| Docs | `node apps/desktop/scripts/agentsMdCommitRefs.selfcheck.mjs` | every commit citation in this file resolves |
| E2E (when touching the shell) | `node apps/desktop/scripts/run-e2e-all.mjs` | no regressions; SKIP ≠ pass |

When you move or delete a module, move its assertions with it. A shrinking selfcheck count is a
regression even when everything is green.
