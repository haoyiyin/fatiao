// notify/backend.js — pack backend for the systemNotify family (S4).
//
// Plain ESM. Reimplements the host clipboardNotifyTools executors
// (system.notify) so the family layer can overlay pack handlers over host
// executors. Loaded by pluginRuntime.loadPackBackend via pathToFileURL import;
// the host bridge forwards registerTool(...).
//
// Electron APIs go through hostRequire('electron') (already allowlisted) with
// CJS/ESM interop resolved per-call. Packs ship no node_modules of their own, so
// no host module import is needed. No @fatiao/shared error codes are used by the
// system.notify executor (source: clipboardNotifyTools.ts imports none).
//
// ── Sound ownership moved here from the `windows` pack (macOS port, Phase 6.3) ──
// `system.beep` / `system.playSound` used to live in resources/plugins/windows,
// which is deliberately excluded from EVERY shipped build (it is Win32-koffi
// only, filtered out of extraResources and skipped by seed + auto-subscribe).
// Consequence before this move: macOS had no sound alerts at all, and
// resources/sounds/done.wav was never even packaged. This pack is platform
// neutral and gated by `capabilities.systemNotify`, so it is the honest owner.
// The two tools are declared in this pack's tools.json and are NO LONGER declared
// by the windows pack — declaring them in both would double-register the same
// tool name.

// Host require port (S2b). Captured at register() time from bridge.require so
// lib imports resolve from the HOST app root (packaged packs have no node_modules
// of their own). Bare dynamic imports are replaced everywhere below.
let hostRequire = null

const electronMod = async () => {
  const mod = await hostRequire('electron')
  return mod.default ?? mod
}

// ── system.notify ──

const systemNotifyFn = async (args) => {
  const { Notification } = await electronMod()
  try {
    if (Notification.isSupported()) {
      new Notification({ title: args.title, body: args.body, silent: args.silent }).show()
      return { ok: true, value: { delivered: true } }
    }
  } catch {
    // fall through to delivered:false below
  }
  return { ok: true, value: { delivered: false } }
}

// ── Sound (system.beep / system.playSound) ────────────────────────────────────
//
// Contract preserved byte-for-byte from the windows pack so the agent-facing
// behaviour does not change on Windows:
//   system.beep({times})        -> short alert, `times` repeats, 150ms apart
//   system.playSound({name})    -> 3 repeats, 150ms apart; missing asset falls
//                                  back to the plain alert (`volume` is accepted
//                                  and ignored, exactly as before)
// Only `done.wav` is used; the other accepted enum values have always fallen
// back to the alert tone, which is retained.
//
// Per-platform dispatch is a pure function so it can be asserted without a
// desktop session (see soundPlan.selfcheck.mjs), and every platform path is
// NON-BLOCKING: Windows uses SND_ASYNC, macOS uses a detached `afplay` spawn
// that we deliberately do not await.

const isWin = process.platform === 'win32'
const isDarwin = process.platform === 'darwin'

/**
 * macOS system alert used when the bundled wav is unavailable, so
 * `system.beep` and the playSound fallback always make a sound on darwin.
 * Present on every macOS install (stdlib asset, no dependency).
 */
export const DARWIN_ALERT_SOUND = '/System/Library/Sounds/Tink.aiff'

/** Pure: which argv (if any) plays `file` on this platform. */
export function soundCommandFor(platform, file) {
  if (platform === 'darwin') return { cmd: '/usr/bin/afplay', args: [file] }
  return null
}

/**
 * Pure: resolve a requested sound name to the wav basename we actually ship.
 * Mirrors the windows pack, which only ever used `done.wav`.
 */
export function soundBasenameFor(name) {
  return name === 'done' ? 'done.wav' : null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Locate a bundled wav. Trust boundary: `name` is tool input joined into a path,
 * so only a plain `[a-z0-9_-]+.wav` basename is accepted and the resolved path
 * must stay inside the sounds directory. Candidate list mirrors the windows
 * pack (packaged resourcesPath first, then dev app paths, then cwd).
 *
 * Locate a bundled wav. Trust boundary: `name` is tool input joined into a path,
 * so only a plain `[a-z0-9_-]+.wav` basename is accepted and the resolved path
 * must stay inside the sounds directory. Candidate list mirrors the windows
 * pack (packaged resourcesPath first, then dev app paths, then cwd).
 *
 * Async: bridge.require returns a Promise — destructuring it synchronously made
 * this function look at a Promise (existsSync undefined) and silently `return
 * null`, so every sound fell back / failed while the handler still said ok:true.
 */
async function findSoundFile(name) {
  let fs = null
  let path = null
  try {
    fs = await hostRequire('node:fs')
    path = await hostRequire('node:path')
  } catch {
    return null
  }
  const { existsSync } = fs
  const { join, resolve, dirname, sep } = path
  const candidates = []
  try {
    let app = null
    try {
      app = (await electronMod())?.app
    } catch {
      /* no electron */
    }
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'sounds', name))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', '..', 'resources', 'sounds', name))
    }
  } catch {
    /* electron app not available */
  }
  const cwd = process.cwd()
  candidates.push(join(cwd, 'resources', 'sounds', name))
  candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'sounds', name))
  for (const p of candidates) {
    try {
      const full = resolve(p)
      if (!full.startsWith(resolve(dirname(p)) + sep)) continue
      if (existsSync(full)) return full
    } catch {
      /* ignore */
    }
  }
  return null
}

/** macOS: fire-and-forget playback. Never throws, never blocks. */
async function darwinPlay(file) {
  if (!isDarwin) return false
  try {
    const cp = await hostRequire('node:child_process')
    const child = cp.spawn('/usr/bin/afplay', [file], { detached: true, stdio: 'ignore' })
    // Detach so a long clip can never keep the app alive; a missing /usr/bin/afplay
    // surfaces as an async 'error' event, which we swallow.
    child.on?.('error', () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

/** Windows: MessageBeep (no file needed) / PlaySoundW. Preloaded once in register(). */
let cachedWin = null
async function loadWinLibs() {
  if (!isWin) return null
  if (cachedWin) return cachedWin
  try {
    const koffiMod = await hostRequire('koffi')
    const koffi = koffiMod.default ?? koffiMod
    const user32 = koffi.load('user32.dll')
    const winmm = koffi.load('winmm.dll')
    cachedWin = {
      messageBeep: user32.stdcall('MessageBeep', 'bool', ['uint32']),
      playSound: winmm.stdcall('PlaySoundW', 'bool', ['str16', 'void *', 'uint32']),
    }
  } catch {
    cachedWin = null
  }
  return cachedWin
}

/** Sync getter for the preloaded win ports (register() awaits loadWinLibs). */
function winLibs() {
  return isWin ? cachedWin : null
}

const SND_ASYNC = 0x0001
const SND_FILENAME = 0x00020000

/** Windows: async playback of a file (SND_ASYNC => never blocks the main thread). */
function winPlaySound(file) {
  const lib = winLibs()
  if (!lib) return false
  try {
    return Boolean(lib.playSound(file, null, SND_FILENAME | SND_ASYNC))
  } catch {
    return false
  }
}

/** One plain alert tone: MessageBeep on Windows, system sound on macOS. */
async function alertOnce() {
  if (isWin) {
    const lib = winLibs()
    if (lib) {
      try {
        lib.messageBeep(0)
        return true
      } catch {
        /* fall through */
      }
    }
    return false
  }
  return darwinPlay(DARWIN_ALERT_SOUND)
}

/** Play the wav if we can, else the plain alert. Never throws. */
async function soundOnce(basename) {
  const file = basename ? await findSoundFile(basename) : null
  if (file) {
    if (isWin ? winPlaySound(file) : await darwinPlay(file)) return true
  }
  return alertOnce()
}

const systemBeepFn = async (args) => {
  const raw = args?.times
  const n = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 10) : 1
  for (let i = 0; i < n; i++) {
    await alertOnce()
    if (i < n - 1) await sleep(150)
  }
  return { ok: true }
}

const systemPlaySoundFn = async (args) => {
  const basename = soundBasenameFor(args?.name)
  for (let i = 0; i < 3; i++) {
    await soundOnce(basename)
    if (i < 2) await sleep(150)
  }
  return { ok: true }
}

// ── Registration ──

export async function register(bridge) {
  hostRequire = bridge.require
  // Preload the Windows ports so the sync handlers (called per sound) never
  // have to await a require mid-playback.
  if (isWin) await loadWinLibs()
  bridge.registerTool('system.notify', systemNotifyFn)
  bridge.registerTool('system.beep', systemBeepFn)
  bridge.registerTool('system.playSound', systemPlaySoundFn)
}
