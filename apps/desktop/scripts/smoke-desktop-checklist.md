# Smoke Desktop Checklist

Manual verification items for the fatiao-desktop app. Run after significant changes.

## App-level E2E matrix

One runner for every app-level E2E harness. It builds main+renderer+agentWorker once, then
runs each harness as its own Electron process with `cwd=apps/desktop` (the bundled plugin
pack root is resolved from cwd — running from the repo root gives the spurious
"cannot locate bundled plugin packs"). An entry that needs a platform/credential/display it
does not have is SKIPPED with a printed reason; an entry that prints exit 2 is reported as
skip (exit 2 = SKIPPED, never a pass). Process exit code = 0 when nothing failed, 1 otherwise.

```bash
node apps/desktop/scripts/run-e2e-all.mjs            # all entries
FATIAO_E2E_ONLY=browserFetchE2e,reproEconnE2e node apps/desktop/scripts/run-e2e-all.mjs
FATIAO_E2E_TIMEOUT_MS=1200000 node apps/desktop/scripts/run-e2e-all.mjs
```

Reports land in `tmp_stubs/e2e-reports/<timestamp>/<entry>.log` (gitignored).

| Entry | Needs | Expected result off Windows |
|---|---|---|
| `toolsE2e` | win32 (koffi tool family) | SKIP: win32-only |
| `agentFaceE2e` | win32 (tool face + restricted-token worker spawn) | SKIP: win32-only |
| `pluginStressE2e` | win32 (koffi plugin tool families) | SKIP: win32-only |
| `stopQueueE2e` | win32 (restricted-token worker) + model credentials | SKIP: win32-only |
| `runAgentE2e` | win32 (sandboxed-worker run path) + model credentials | SKIP: win32-only |
| `sandboxQuickE2e` | win32 (restricted-token worker) + model credentials | SKIP: win32-only |
| `bashEscapeE2e` | win32 (restricted-token worker write probes) | SKIP: win32-only |
| `guiToolsE2e` | interactive display + staged `decisions` pack runtime/model | runs; self-SKIPs (exit 2) when the pack runtime is not installed |
| `rendererClicksE2e` | interactive display + built renderer (`out/renderer/harness.html`) | runs on a display; measured 13/14 on 2026-09-26 macOS — `webdeck.thumbsEqPages` currently FAILs (the harness looks for `[role="option"]`, the editor renders `[role="listitem"]`) |
| `browserFetchE2e` | network access | PASS (example.com / web.fetch / SSRF deny) |
| `reproEconnE2e` | nothing | PASS (ECONNRESET capture + errors.log) |

Env knobs honoured: `FATIAO_E2E_ONLY`, `FATIAO_E2E_TIMEOUT_MS`, `FATIAO_E2E_ALLOW_POSIX=1`
(force the win32-only entries on posix; they are then expected to fail loudly),
`E2E_PROVIDER`/`E2E_MODEL` (model credentials).

The expected-result column was measured on macOS 2026-09-26; no win32 entry was run here.

## Workflow / Artifact

- [ ] 非 workflow 工件下载：doc 页导出 .docx / sheet 导出 .xlsx / slides 导出 .pptx 且 Word/Excel/PowerPoint 真机可打开；FATIAO_OFFICE_EXPORT_BINARY=0 时导出 .md/.csv/.txt；工作流 tab 无下载按钮

## macOS (Apple Silicon) — manually verify on a real Mac

Automated coverage first: `node apps/desktop/scripts/macosSmoke.selfcheck.mjs` plus
`check-crossplatform-config.selfcheck.mjs` and `hostLocaleParity.selfcheck.mjs`.
The items below are the ones no selfcheck can prove.

### Launch & distribution
- [ ] Packaged `.app` launches from a **Steam** install AND from a direct double-click /
      a copied bundle with no Steam client at all. Neither path starts Steam, hands off
      via `steam://rungameid`, probes the client, or exits. A Steam-library launch
      (`SteamAppId` set) must NOT show the not-signed-in dialog, even when the account
      owns Fatiao. `FATIAO_SKIP_STEAM_RELAUNCH=1` still skips the (now empty) gate.
- [ ] Measure `xattr -p com.apple.quarantine <app>` on a Steam-installed copy. The whole
      mac channel assumes Steam content is NOT quarantined; if it is, an unsigned bundle
      cannot launch and this must be raised before shipping. (Steam also documents a
      "notarized by Apple" requirement we do not satisfy.)
- [ ] `codesign -dv` shows the inner binaries as `adhoc, linker-signed` and the bundle as
      unsigned — confirm macOS still runs it from `/Applications` after a Steam update.
- [ ] Check `Contents/Frameworks` still has its 14 symlinks after a `--mac dir` build.

### Agent runtime
- [ ] `agentSandbox` OFF (default): a run completes, `bash` finds `node`/`python3`/`brew`
      (PATH augmentation), and a long run is not throttled while the window is hidden
      (App Nap / `powerSaveBlocker`).
- [ ] `agentSandbox` ON: a run completes under `/usr/bin/sandbox-exec`; a write outside the
      session dir is denied; cancel leaves no orphaned `agentWorker`/bash children.
      Remember the documented boundary: the profile covers shell work only — desktop tools
      (`mouse.*`, `browser.*`, `artifact.import`) run in main and are NOT sandboxed, and the
      network rule pins the proxy **port** only, so a domain allowlist stays cooperative.

### Permissions (TCC) — least predictable area for an unsigned bundle
- [ ] Microphone: first `voice-input` capture shows the prompt once; denying it is
      recoverable from the permission panel's deep link to System Settings.
- [ ] Notifications: an approval while the window is hidden reaches the user. If the
      notification silently drops (expected for an unstable code identity), the Dock
      bounce/badge must still fire.
- [ ] Screen Recording + Accessibility for `computer-use`: the driver must run through
      `CuaDriver.app` so the grant attributes to `com.trycua.driver` and survives updates.
      Screen Recording additionally needs a process relaunch after granting.
- [ ] After a Steam in-place update, note which TCC grants survived — the answer decides
      whether the app stays unsigned or moves to ad-hoc signing.

### Assets
- [ ] Menu-bar icon renders (monochrome template, inverts correctly in light/dark).
- [ ] (retired 2026-09-24) The `system.playSound`/`system.beep` smoke item was removed
      with the `notify` pack — no sound tool is registered while no enabled pack declares
      `capabilities.systemNotify`.
- [ ] Knowledge base: first use downloads the runtime and ingests; OCR reports the
      documented degraded state when Tesseract is absent (do not ship a silent failure).
- [ ] Office exports (`docx`/`xlsx`/`pptx`/`pdf`) open in Word/Excel/PowerPoint or
      LibreOffice with CJK text intact (font substitution differs from Windows).
