# Smoke Desktop Checklist

Manual verification items for the fatiao-desktop app. Run after significant changes.

## Workflow / Artifact

- [ ] 非 workflow 工件下载：doc 页导出 .docx / sheet 导出 .xlsx / slides 导出 .pptx 且 Word/Excel/PowerPoint 真机可打开；FATIAO_OFFICE_EXPORT_BINARY=0 时导出 .md/.csv/.txt；工作流 tab 无下载按钮

## macOS (Apple Silicon) — manually verify on a real Mac

Automated coverage first: `node apps/desktop/scripts/macosSmoke.selfcheck.mjs` plus
`check-crossplatform-config.selfcheck.mjs` and `hostLocaleParity.selfcheck.mjs`.
The items below are the ones no selfcheck can prove.

### Launch & distribution
- [ ] Packaged `.app` launches from a **Steam** install AND from a direct double-click /
      a copied bundle with no Steam client at all. Direct launch must NOT start Steam,
      hand off via `steam://rungameid`, or exit. Only a Steam-launched process
      (`SteamAppId` set) is gated: no sign-in / no licence writes `logs/steam-launch.log`,
      shows the reason dialog and exits. `FATIAO_SKIP_STEAM_RELAUNCH=1` still bypasses
      that Steam-launched check.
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
