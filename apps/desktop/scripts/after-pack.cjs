/**
 * electron-builder afterPack hook — two jobs:
 *   1. Windows: ship the x64 VC++ runtime beside the steamworks native binding
 *      (the comment below explains why it must live in the .node's directory).
 *   2. macOS: re-sign the bundle ad-hoc so the code identifier is the bundle id
 *      instead of `Electron` (see the darwin block at the bottom).
 *
 * steamworksjs.win32-x64-msvc.node imports VCRUNTIME140.dll. Windows resolves
 * an imported DLL relative to the module being loaded (libuv's uv_dlopen uses
 * LoadLibraryExW with LOAD_WITH_ALTERED_SEARCH_PATH), so a copy next to the
 * exe does NOT satisfy it — the file must sit in the .node's own directory.
 * A fresh ARM64 Windows VM (and any machine without the VC++ redistributable)
 * has no x64 vcruntime140.dll at all, so the binding fails to load with
 * ERR_DLOPEN_FAILED "The specified module could not be found" and the workshop
 * + account badge go dark with no visible error (2026-09-25, Parallels VM).
 *
 * The DLLs come from the python-build-standalone distribution already vendored
 * for the knowledge pack (Microsoft permits app-local redistribution of the
 * VC++ runtime). Source of record: resources/steam/vcruntime140*.dll.
 *
 * Proprietary Steam SDK binaries are NOT committed to this repository, so a
 * public checkout has neither `steam_api64.dll` nor (possibly) the MSVC
 * runtimes under `resources/steam/`. Both copies are therefore best-effort:
 * present ⇒ copied, absent ⇒ a clean notice and the build continues (the
 * packaging step must succeed without them).
 */
const { copyFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')

const RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll']
/** Owned by the Steamworks SDK, not redistributable in this repository. */
const STEAM_API_DLL = 'steam_api64.dll'

/**
 * macOS (QA-1028 §6 / #186-6): the packaged app was **ad-hoc signed by Electron's
 * own toolchain**, so `codesign -dv` reported `Identifier=Electron`,
 * `Signature=adhoc`, `Info.plist=not bound` and `codesign --verify --strict`
 * said "code has no resources but signature indicates they must be present".
 * Notification Center refuses to register such a bundle, so every background
 * run notice (automation job / proactive) was dropped silently on macOS.
 *
 * `electron-builder.yml` keeps `identity: null` (= "skip signing") because we
 * have no Developer ID, and electron-builder cannot express "ad-hoc sign with
 * the real bundle identifier" — read `node_modules/app-builder-lib/out/
 * macPackager.js#sign`: `if (qualifier === null) { log…(skipped); return false }`.
 * So we re-sign here, AFTER electron-builder has written the final Info.plist
 * (afterPack runs before its signing step, and that step is a no-op with
 * identity: null, so our signature survives). `codesign -s - <App.app>` derives
 * the code identifier from `CFBundleIdentifier` (`com.fatiao.desktop`), which is
 * what usernotificationsd needs.
 *
 * Never fail the build: a broken build is worse than an unsigned one.
 */
const CODESIGN = 'codesign'
const SIGN_ARGS = ['--force', '--deep', '--sign', '-']

/** Default exec seam. `context.__exec` lets the selfcheck spy on the argv. */
function runCommand(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

/** `codesign -dv` writes its report to stderr — log it so a real run is diagnosable. */
function logSignature(run, when, appPath) {
  try {
    const out = run(CODESIGN, ['-dv', '--verbose=4', appPath])
    const text = `${out.stderr || out.stdout || ''}`.trim()
    console.log(`[after-pack] codesign -dv (${when}):\n${text || '(empty)'}`)
  } catch (err) {
    console.warn(`[after-pack] codesign -dv (${when}) failed: ${err && err.message ? err.message : String(err)}`)
  }
}

function signDarwinBundle(context) {
  const name = context.packager && context.packager.appInfo && context.packager.appInfo.productFilename
  const appPath = join(context.appOutDir, `${typeof name === 'string' && name ? name : 'Fatiao'}.app`)
  // Ordering is the whole point: signing a bundle whose Info.plist is not final
  // produces a signature that verifies today and fails tomorrow. No plist ⇒ skip.
  if (!existsSync(join(appPath, 'Contents', 'Info.plist'))) {
    console.warn(`[after-pack] darwin: no Info.plist under ${appPath}, skipping ad-hoc re-sign`)
    return
  }
  const run = typeof context.__exec === 'function' ? context.__exec : runCommand
  logSignature(run, 'before', appPath)
  let res
  try {
    res = run(CODESIGN, [...SIGN_ARGS, appPath])
  } catch (err) {
    console.warn(`[after-pack] darwin: codesign failed: ${err && err.message ? err.message : String(err)}`)
    return
  }
  if (!res || res.status !== 0) {
    console.warn(`[after-pack] darwin: codesign exited ${res ? res.status : 'unknown'}: ${(res && res.stderr) || ''}`)
    return
  }
  logSignature(run, 'after', appPath)
  // Prove the seal we just made (QA-1028 §5). Electron 44's macOS notifications go
  // through UNUserNotificationCenter and `electron.d.ts` states that the notification
  // APIs — `Notification.getHistory()` included — "requires the application to be
  // code-signed"; a signature that does not verify is silently un-deliverable. This is
  // also the ONLY place the combination `--deep` + ad-hoc can be caught: the packaged
  // notice is otherwise invisible (the user just sees no toast). Warn, never throw.
  let verify
  try {
    verify = run(CODESIGN, ['--verify', '--strict', '--verbose=2', appPath])
  } catch (err) {
    console.warn(`[after-pack] darwin: verify failed to run: ${err && err.message ? err.message : String(err)}`)
    return
  }
  if (verify && verify.status === 0) {
    console.log('[after-pack] codesign --verify --strict: ok')
  } else {
    console.warn(
      `[after-pack] darwin: codesign --verify --strict FAILED (${verify ? verify.status : 'unknown'}) ` +
        `${(verify && (verify.stderr || verify.stdout)) || ''} — macOS drops notifications for a bundle whose ` +
        'signature does not verify (electron.d.ts, Notification.getHistory). Re-run ' +
        '`node apps/desktop/scripts/notifyProbe.mjs --app <Fatiao.app>` on the Mac.',
    )
  }
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    signDarwinBundle(context)
    return
  }
  if (context.electronPlatformName !== 'win32') return
  const sourceDir = join(context.packager.projectDir, 'resources', 'steam')
  // steam_api64.dll must sit NEXT TO the executable (electron-builder used to
  // copy it via `win.extraFiles`, but the file is not committed any more and an
  // extraFiles entry with a missing source fails the build). Public builds
  // simply do not ship it.
  const steamApi = join(sourceDir, STEAM_API_DLL)
  if (existsSync(steamApi)) {
    copyFileSync(steamApi, join(context.appOutDir, STEAM_API_DLL))
  } else {
    console.log(
      `[after-pack] win32: resources/steam/${STEAM_API_DLL} not present — skipping (Steam SDK binaries are not ` +
        'committed; set STEAM_API_DLL_PATH and re-run scripts/stage-helper-x64.mjs to ship them)',
    )
  }
  const bindingDir = join(
    context.appOutDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'steamworks.js',
    'dist',
    'win64',
  )
  // Layout change (steamworks.js moved its native build) → leave it alone;
  // the packaged smoke test would catch a binding that cannot load.
  if (!existsSync(bindingDir)) return
  for (const name of RUNTIME_DLLS) {
    const from = join(sourceDir, name)
    if (existsSync(from)) copyFileSync(from, join(bindingDir, name))
  }
}
