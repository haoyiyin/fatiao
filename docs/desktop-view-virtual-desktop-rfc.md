# RFC: Fatiao Virtual Desktop (Browser + Files + Terminal) and a Group-scoped MCP surface

Status: **proposal** (no code beyond Phase 0 / #269).
Issue: #269 — DesktopView connected to a browser tab covered the whole app.
Owner: host (`apps/desktop/src/main/...`), renderer (`apps/desktop/src/renderer/src/output`), bots (`apps/desktop/src/main/bots`).

This document has three parts:

1. the bug that forced this RFC and the rule that replaces it (Phase 0, landed),
2. what a full observable/takeover virtual desktop looks like, compared to what Fatiao has,
3. the phased design for a Fatiao Virtual Desktop and for letting external CLI participants in a group drive it over a local MCP server.

---

## 1. Phase 0 — the #269 rule: CDP gets a *paint surface*, never the window

### 1.1 Symptom

Opening the right output panel on a browser tab (`OutputPanel.tsx` → `DesktopViewPanel source="browser:<tabId>"`) covered the entire window — chat, sidebar and composer — with the live page. Closing the panel did not always take it back.

### 1.2 Root cause (one function)

`apps/desktop/src/main/browser/browserViewHost.ts#ensureVisibleTab` ran on **every** CDP call (it is called from `runLocked`, which `withDebuggerLock` wraps):

```ts
const bounds = w.getContentBounds()
setBoundsTab(tabId, { x: 0, y: 0, width: bounds.width, height: bounds.height })
```

The desktop-view browser adapter (`desktopView/hostTransport.ts#createBrowserTransport`) reaches CDP directly (`Page.captureScreenshot`, `Input.dispatch*`) without the renderer ever having reported bounds for that tab — the panel is a **mirror**, not a native host. So the first frame attached the tab's `WebContentsView` at the window content rect and it stayed there.

### 1.3 Why the naive fix ("off-screen") does not work — measured

Electron 44, Linux x64, xvfb (probe: real `WebContentsView` + real `webContents.debugger`):

| view state | `innerWidth × innerHeight` | `document.visibilityState` | `Page.captureScreenshot` | `Input.dispatchMouseEvent` → click |
|---|---|---|---|---|
| never added to window | `0 × 0` | `hidden` | **never settles** (5 s timeout) | click silently lost |
| attached, bounds `{0,-2000,1200,800}` | `0 × 0` | `hidden` | **never settles** | click silently lost |
| attached, `1×1` + `Emulation.setDeviceMetricsOverride(900,600)` | `900 × 600` | `visible` | **900×600 PNG** | ✅ lands |
| attached, `1×1` + emulation `1200×800` | `1200 × 800` | `visible` | 1200×800 PNG | ✅ lands |
| attached, full content bounds | `1200 × 800` | `visible` | ✅ | ✅ (this was the bug) |

Emulation survives navigation (verified: set override → `loadURL` other page → `innerWidth` still `900×600`, screenshot still 900×600), so it does not need re-applying per frame.

### 1.4 The rule (implemented)

> A native `WebContentsView` may be on the window for exactly two reasons: **renderer-reported bounds** (`browser:setBounds`, i.e. the workspace surface) or a **1×1 CDP probe**. Nobody synthesises window-sized bounds. Page geometry comes from the emulated viewport.

Code:

- `apps/desktop/src/main/browser/browserTabPool.ts`
  - `attachProbe(tabId, rect)` — attaches the view without touching `visibleTabId` / `activeTabId` (a probe must not blank the tab that legitimately owns the window); `TabEntry.probe` marks it.
  - `detachProbe(tabId)`, `isProbeTab(tabId)`.
  - `setBoundsTab` clears `probe` when a real rect arrives (renderer is authoritative).
- `apps/desktop/src/main/browser/browserViewHost.ts`
  - `ensureVisibleTab` → `attachProbe(tab, {0,0,1,1})` + `Emulation.setDeviceMetricsOverride(contentWidth, contentHeight)`; agent tools keep the viewport they had before #269.
  - `emulateTabViewport(tabId, w, h)` — the panel dictates its own viewport size.
  - `releaseTabSurface(tabId)` — drop probe + emulation (panel closed).
  - `setBoundsTab` / `setBounds` wrappers clear the emulation first: real bounds win.
- `apps/desktop/src/main/desktopView/hostTransport.ts`
  - `createBrowserTransport.captureFrame({width,height})` sets the panel viewport **inside the same debugger lock** as `Page.captureScreenshot`, so a frame is never grabbed at 1×1.
  - `dispose()` → `releaseSurface(tabId)`; the controller already owns transport teardown, so no native view is parked after the panel goes away.
- `apps/desktop/src/main/desktopView/ipc.ts` — wires `setViewport` / `releaseSurface` to the browser host.

Gates:

- `src/main/browser/browserFullscreen.selfcheck.mjs` (36 → **47** assertions) — drives the real pool + `browserViewHost` with a fake `WebContentsView`/debugger: asserts the probe is `1×1`, that `setBoundsCalls` never contains `(0,0,w,h)`, that the content-area viewport arrives as `Emulation.setDeviceMetricsOverride`, that a probe does not detach the visible tab, that `emulateTabViewport` uses the panel's size, that a real attach clears the emulation, and that `releaseTabSurface` detaches.
- `src/main/desktopView/desktopView.selfcheck.mjs` (82 → **85**) — asserts browser capture emulates the panel viewport (not the window), that `dispose` releases the surface, and that `DesktopViewPanel.tsx` never calls `browser.setBounds`/`browser.attach`.
- Mutation checks (both reverted afterwards): restoring the `getContentBounds()` attach turns `#269 that surface is a 1x1 probe, not the window` red; deleting the `setViewport` call or the `dispose` release turns E4/E5 red.

Known limit: the probe is one real pixel at the window origin. It is not invisible by construction, it is invisible by size. If that ever shows up in a screenshot diff, the next step is `setVisible(false)`-style hiding (which Chromium treats as hidden, so it would need the emulation path to keep painting — unverified).

---

## 2. What a full observable/takeover virtual desktop is

### 2.1 Grok Bot (xAI)

- Each bot works on a **persistent cloud computer** with a desktop, a filesystem, a shell and a browser; work continues while the laptop is closed, and files / sign-ins / browser sessions persist between tasks.
- **All bots on an account share that one computer** — cookies, files and CLI credentials are common, so one bot can continue work another bot saved.
- The human watches through an **Agent Computer** preview opened from the conversation, and "you can leave the preview while work continues"; clicking the bot's window lets the human use the machine like a remote desktop.
- Extensibility is **plugins + custom MCP servers**, i.e. the agent surface is protocol-defined, not UI-defined.

### 2.2 Hermes Agent (Nous Research)

- Desktop app is a first-class front end next to CLI/TUI/dashboard; all front ends share state.
- Information architecture: **chat is the home surface**; previews, files, review and terminal *complement* the conversation rather than replacing it; **pages are durable destinations** (Chat, Skills, Messaging, Artifacts) and short tasks (Settings, Cron, Profiles…) are **overlays** that return to the previous route.
- Layout is a **pane tree**: a pane declares a semantic `placement` (`main | left | right | top | bottom`) and stacks as tabs with panes of the same role; the plugin SDK lets extensions contribute panes with `render()`.

### 2.3 Fatiao today

| dimension | Grok Bot | Hermes desktop | Fatiao now |
|---|---|---|---|
| surfaces | desktop + shell + fs + browser on one cloud machine | chat + panes (preview/files/terminal/review) + overlays | **one** mirror viewport (`DesktopViewPanel`), plus the workspace `WebContentsView` |
| observation | live preview, *can be left* | pane per role, durable pages | 2 fps screencast of the primary display, or CDP screenshots of one browser tab |
| takeover | click = remote desktop | pane owns its own input | Take Over per view, gated by `agent/inputMutex` |
| multi-agent sharing | one computer per account, shared | one agent, many front ends | bots in a group chat; external CLIs as participants (`bots/cliA2aAdapter.ts`) |
| extensibility | plugins + custom MCP servers | plugin SDK (panes) | plugin packs (`backend.js` + seats); **no MCP surface** |
| files | fs on the machine | dedicated panes | artifact store + `file.search` tools, no pane |
| terminal | shell on the machine | terminal pane | `bash` builtin tool only, no pane |

Fatiao's gap is therefore not "a browser preview", it is **three missing surfaces and no protocol to share them**.

---

## 3. Fatiao Virtual Desktop — phased design

### Principles

1. **One loop, no second SoR.** Panes are views over existing capability (`browserTabPool`, `bash` tool, artifact/session stores). Nothing here introduces a new execution engine.
2. **Bounds are data, not defaults.** A native view is placed only from renderer-reported geometry or the 1×1 probe (§1.4). This is the invariant #269 bought.
3. **Ownership is explicit.** Exactly one owner per surface at a time (`controlOwner`), and user Take Over pauses every agent-side input through `agent/inputMutex` — built-in bots and external CLIs alike.
4. **Permissions before features.** A surface that cannot be gated by `permissionMode` + approval policy does not ship.

### Phase 1 — `VirtualDesktop` tab inside `OutputPanel` (one pane at a time)

Add a new `OutputPanel` surface kind, `desktop`, next to artifact / browser / workspace:

```
session.workspaceTabOrder: { kind: 'artifact' | 'browser' | 'workspace' | 'desktop', id }[]
```

A `DesktopPane` is a discriminated union and every kind maps to a **transport adapter** behind the existing seam (`DesktopViewController` + `DesktopViewTransport` in `desktopView/controller.ts`):

| pane kind | transport | source | native view? |
|---|---|---|---|
| `screen` | `createDesktopTransport` (exists) | `desktop` | no (screencast) |
| `browser` | `createBrowserTransport` (exists) | `browser:<tabId>` | 1×1 probe only |
| `files` | **new** `createFilesTransport` | `files:<relPath>` | no (DOM list) |
| `terminal` | **new** `createTerminalTransport` | `terminal:<shellId>` | no (DOM xterm-style buffer) |

`files` and `terminal` are deliberately **pure DOM** in Phase 1: no `WebContentsView`, therefore no new bounds class at all. `files` reuses `file.search` / session artifact listing; `terminal` reuses the `bash` builtin executor with a per-pane cwd rooted in the session's project folder or `dataRoot`, and the same deny list (`tools/denyList.ts`, `process.kill` never bridged).

IPC additions (all zod-schemed, trusted-sender gated like `desktopView/ipcMain.ts`):

```
desktopPane:open   { sessionId, kind, target? } -> { paneId }
desktopPane:close  { sessionId, paneId }
desktopPane:focus  { sessionId, paneId }
desktopPane:list   { sessionId } -> { panes: {paneId, kind, title, owner}[] }
```

State stays in `SessionContext` (same reducer discipline as `openedBrowserTabs`), never in a second store.

Gates for Phase 1:

- `desktopView/paneRouting.selfcheck.mjs` — every pane kind resolves to exactly one transport, `screen`/`browser` never request native bounds, `files`/`terminal` never call `browser:*`.
- extend `desktopView/desktopView.selfcheck.mjs` — a `terminal` pane's input goes through `shouldForwardUserInput` (takeover only) exactly like a `screen` pane.
- `output/workspaceTabFlow.selfcheck.mjs` — new kind survives tab order round-trip and close-neighbour rules.

### Phase 2 — panes and tabs (Hermes-style placement, without the grid)

- `placement: 'right' | 'bottom'` for the desktop area, defaulting to `right` (today's output panel). Splitting the right column into stackable panes; each pane declares its role and stacks as a tab with same-role panes.
- Tab strip already exists (`OutputPanel` tab order); a `desktop` pane becomes a tab there, so users get "Browser | Files | Terminal" without a new chrome concept.
- Persistence: `dataRoot/sessions/<relativeDir>/desktop-layout.json` (`{panes:[{id,kind,target,placement,order}], active}`), written through the same atomic-write helper the session store uses. A missing/invalid file falls back to "one pane of the last used kind" — never to a blank panel.

Gates: `desktopView/paneLayout.selfcheck.mjs` (pure reducer + file round-trip), `layout/chatColumnFloor.selfcheck.mjs` extended so a split pane still honours `CHAT_COLUMN_MIN_PX`.

### Phase 3 — takeover UX per pane

- `controlOwner` moves from per-view to per-pane; Take Over raises `setUserTakeoverActive(true)` on the shared `agent/inputMutex` (already the mechanism), so **every** agent — in-proc, sandboxed worker, external CLI over MCP — observes the pause before its next input call.
- While the human owns a pane: badge in the pane header, agent-side input attempts resolve to "user owns the surface" instead of queueing behind it (today they queue; queueing is what makes a takeover feel unresponsive).
- Audit: one row per takeover start/stop in the existing approval audit path (`logs/approvals.jsonl` shape extended with `surface:'desktop'|'browser'|'terminal'`, `paneId`), no new log file.

### Non-goals (explicit)

- No second scheduler, no workflow graph, no pane plugin DSL beyond what the plugin SDK seat model already exposes.
- No "remote desktop" transport: Fatiao drives the *local* machine; a cloud machine (Grok's model) is a separate RFC.
- No filesystem pane with write-through before Phase 3 approvals exist.

---

## 4. External CLI participants over a group-scoped MCP server

### 4.1 Today

`apps/desktop/src/main/bots/cliA2aAdapter.ts` owns one child process per A2A turn for a bot whose seat is an external CLI (Claude Code / Codex / pi / custom):

- `CliAgentCard` carries `permissionMode: 'readonly' | 'edit'`, mapped to each driver's own switch (`--permission-mode plan`, `--sandbox read-only`); the `--dangerously-*` lineage is not in the vocabulary.
- The probe answers "is a credential present" with `existsSync` / `Boolean(process.env.X)` only — never a value.
- A cancelled turn kills the whole tree (`kill(-pid)`, `taskkill /T /F`).
- Groups model participants as `user | bot | cli` (`bots/groups.ts`), with `CliParticipantMeta.permissionMode` mandatory.

So an external CLI can *talk* in a group, but it cannot see or drive what the built-in bots see: Fatiao's desktop/browser surface.

### 4.2 Proposal — one loopback MCP server per group

```
apps/desktop/src/main/bots/groupMcpServer.ts     (new, host, Electron-free core + a thin electron shell)
```

- Server binds **`127.0.0.1` only**, ephemeral port, **never** `0.0.0.0` (same invariant as the reverse-proxy packs). One instance per group, lifetime = group lifetime.
- Auth: per-(group, participant) bearer token minted at turn start, stored in memory only, never logged, revoked when the turn ends / the participant is removed / the group is deleted. The token is the *only* scope: a CLI from group A cannot address group B's surfaces even on the same machine.
- Transport: streamable HTTP (`POST /mcp`) with `Accept: application/json` + SSE responses — no stdio proxy, because the CLI already owns its own stdio.
- Injected per driver at spawn time by extending the argv builder:
  - `claude-code`: `--mcp-config <json-file>` (temp file, `0600`, deleted on turn end),
  - `codex` / `pi` / `custom`: driver-specific config flag; a driver without MCP support simply gets no flag and the group reports `surface:'unavailable'` in its capability row instead of failing the turn.
- The config file contains the URL, the token and **nothing else**. No host paths, no dataRoot, no secrets.

### 4.3 Tool surface (bounded, permission-scoped)

| MCP tool | maps to | `readonly` | `edit` |
|---|---|---|---|
| `desktop_screenshot` | `DesktopViewController.captureFrame` (screen or browser pane) | ✅ | ✅ |
| `desktop_click` / `desktop_type` / `desktop_key` / `desktop_wheel` | `controller.sendInput` → `inputMutex` | ❌ | ✅ (approval-gated) |
| `desktop_takeover_status` | `controller.getState().controlOwner` | ✅ | ✅ |
| `browser_list_tabs` / `browser_open` / `browser_navigate` | `browserViewHost` tab API | list ✅ | open/navigate ✅ |
| `files_list` / `files_read` | session-scoped listing (jailed to the session root) | ✅ | ✅ |
| `files_write` | artifact/session write path | ❌ | ✅ (approval-gated) |
| `terminal_run` | `bash` builtin executor + `tools/denyList.ts` | ❌ (Phase M3) | ✅ (approval-gated) |

Every input call goes through the **same** `DesktopViewController#sendInput` veto chain and the **same** `agent/inputMutex`:

- `controller.sendInput` already drops anything that is not `takeover` (`shouldForwardUserInput`) and the controller consults its gate before the transport sees the event, so an external CLI's click is refused exactly like a built-in bot's click while the human owns the surface.
- `waitWhileUserTakeover()` is what the CLI's tool call awaits, so a human Take Over *pauses* the CLI rather than racing it — the identical semantics built-in bots get today.
- Approval policy is consulted per run via `approvalModeForRun` / the `approvals: 'auto' | 'skip'` field on the CLI turn's run context, so a `skip` group is not silently "upgraded" to a confirmation dialog and an `auto` group is not silently bypassed by the MCP path. Tool calls that need approval return the same refusal envelope the agent tools return (the `plugin_ask_question` affordance resolution in `agent/askAffordance.ts` applies unchanged).
- Audit: every MCP-originated action writes the approval row with `callerSlug: 'cli:<participantId>'` and `runId`, so `approvals.jsonl` alone answers "which CLI drove the desktop".

### 4.4 Phased delivery and gates

| phase | content | gate |
|---|---|---|
| M1 | server skeleton (loopback bind, per-group token, `desktop_screenshot`, `desktop_takeover_status`, `files_list`, `files_read`) | `bots/groupMcpServer.selfcheck.mjs`: refuses non-loopback bind, rejects a token from another group, never logs the token, read-only group has no input tool |
| M2 | input tools behind the controller + `inputMutex`; approval envelope | `bots/groupMcpInput.selfcheck.mjs`: with user takeover active, an MCP click resolves `waitWhileUserTakeover` before reaching the transport; `approvals:'skip'` is not re-prompted; refusal text matches the built-in path |
| M3 | `terminal_run` + `files_write`, deny-list enforcement, per-turn rate/timeout caps | `bots/groupMcpTerminal.selfcheck.mjs`: `process.kill` stays unbridged, `readonly` group cannot run a shell, a hung tool call is bounded (cap + cancel) and a cancelled CLI turn kills the whole tree |
| M4 | real-machine verification on Windows + macOS: token never in logs, `netstat` shows loopback only, takeover pauses a live CLI turn | `scripts/smoke-desktop-checklist.md` entry + E2E harness (two processes, fake CLI) |

Existing invariants this must not bend: no secrets to renderer/plugins (§3.9), `127.0.0.1` only (§3.13), approval audit shape (§3 `toolApproval` + §7 #19 approvals columns), no `process.kill` bridging (§3.12).

---

## 5. Risks

1. **Emulation drift.** The probe path relies on `Emulation.setDeviceMetricsOverride`. If a future Electron changes CDP emulation semantics, page layout would fall back to 1×1 instead of covering the window — the safe direction, but visible. Mitigation: a real-machine smoke that asserts `innerWidth === panelWidth` for a `browser` pane.
2. **Two paint paths.** A tab can be a probe (mirror) or natively attached (workspace). Mixing both for the same tab is prevented by `setBoundsTab` clearing `probe`, but a future pane kind that wants a native attach must go through renderer bounds; the gate above is the enforcement.
3. **CLI tool surface growth.** MCP tools are the first place where an external process gets a host capability handle. The token scoping + refusal-by-default table above is the only thing that keeps that boundary — it must be reviewed as a security boundary, not a feature.
4. **Persistence churn.** `desktop-layout.json` must follow the session store's atomic write + "missing file is not an error" discipline (see `main/session/store.ts`), otherwise a corrupt layout file becomes a blank panel.

## 6. Open questions

1. Should the `files` pane be rooted at the session's project folder, `dataRoot`, or the artifact store view (three different "file" mental models)? Proposal: session project folder when one is set, else artifacts only.
2. Does the terminal pane need PTY (interactive) semantics in Phase 1, or is command-result streaming enough? Proposal: streaming only; PTY is a separate decision with its own sandbox story.
3. Is one MCP server per group or per (group, participant) the better scope? Proposal: per group with per-participant tokens (one port per group, cheap revocation).
