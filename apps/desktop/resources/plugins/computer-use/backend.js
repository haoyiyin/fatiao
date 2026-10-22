// computer-use/backend.js — hermes-style MCP stdio bridge to cua-driver
// Slice A kept (§1-4): locating / koffi lazy / GDI capture / PNG encoder
// Slice B deleted (§5 UIA/SOM via PowerShell/COM replaced by cua-driver MCP)
// Loaded by pluginRuntime.loadPackBackend via pathToFileURL import.
// Lazy koffi: first GDI call triggers ensureLib() (fallback, mostly unused now).

import { writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, rmSync, cpSync, copyFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { pathToFileURL, fileURLToPath } from 'node:url'
import * as os from 'node:os'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'

// ── 1. Self-locating data dir ─────────────────────────────────────────────

const here = (() => {
  try { return dirname(fileURLToPath(import.meta.url)) } catch {}
  return dirname(pathToFileURL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
})()
const shotsDir = resolve(here, 'screenshots')

function ensureShotsDir() {
  if (!existsSync(shotsDir)) mkdirSync(shotsDir, { recursive: true })
}

// ── 2. Platform guard + koffi lazy load (kept for GDI fallback) ──────────

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

// ── 2b. Platform selection (pure; unit-tested by platform.selfcheck.mjs) ───
// win32 vs darwin differ in the driver archive + extractor, the binary name,
// and — on macOS — whether the driver is launched THROUGH CuaDriver.app so TCC
// records the driver's own CFBundleIdentifier (com.trycua.driver) instead of an
// unstable per-build Fatiao path. Everything below is pure so it is testable
// without the driver, a GUI session or TCC grants.

export const DESKTOP_PLATFORMS = Object.freeze({
  win32: Object.freeze({
    id: 'win32',
    driverUrl: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.23.2/cua-driver-rs-0.23.2-windows-x86_64-binary.zip',
    driverSha256: '27a41831d5dda71082b58154ff87966a9ad8131ce66e8060da2d860558655c13',
    archiveType: 'zip',
    extractTool: 'powershell-expand-archive',
    binaryName: 'cua-driver.exe',
    appBundle: null,
  }),
  darwin: Object.freeze({
    id: 'darwin',
    driverUrl: 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.23.2/cua-driver-rs-0.23.2-darwin-universal.tar.gz',
    driverSha256: '9e521b16c8606896f20003f4d20ae62070a1cb3c8d33152d9d0593f62234fbb0',
    archiveType: 'tar.gz',
    extractTool: 'tar',
    binaryName: 'cua-driver',
    // The tarball ships this bundle specifically so TCC grants attribute to a
    // stable identity instead of the (unsigned) host app.
    appBundle: Object.freeze({ name: 'CuaDriver.app', bundleId: 'com.trycua.driver' }),
  }),
})

export function driverSpecFor(platform) { return DESKTOP_PLATFORMS[platform] || null }
export function driverSupported(platform = process.platform) { return !!driverSpecFor(platform) }
export function driverBinaryName(platform) { const s = driverSpecFor(platform); return s ? s.binaryName : null }
export function cuaDriverBundleId(platform) { const s = driverSpecFor(platform); return s && s.appBundle ? s.appBundle.bundleId : null }

export function driverUnsupportedMessage(platform) {
  return 'computer-use is not supported on ' + platform + ': upstream cua-driver publishes builds for win32 and darwin only, so no tools are registered (fail-closed).'
}

// codesign requirement pinning the upstream driver: exact bundle id + the Cua
// AI, Inc. Developer ID team. `allow_unsigned_driver` (env
// FATIAO_CUA_DRIVER_ALLOW_UNSIGNED=1) opts a locally-built/unsigned driver in.
export const SIGNED_DRIVER_REQUIREMENT = '=anchor apple generic and identifier "com.trycua.driver" and certificate leaf[subject.OU] = "YCK386LBJ7"'

export function driverInstallCandidates(platform, env, home, hereDir) {
  env = env || {}
  const out = []
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) out.push(join(env.LOCALAPPDATA, 'Programs', 'trycua', 'cua-driver-rs', 'bin', 'cua-driver.exe'))
    if (env.APPDATA) out.push(join(env.APPDATA, 'fatiao', 'bin', 'cua-driver.exe'))
    if (hereDir) {
      out.push(join(hereDir, 'bin', 'cua-driver.exe'))
      out.push(join(dirname(hereDir), 'bin', 'cua-driver.exe'))
    }
    return out
  }
  if (platform === 'darwin') {
    out.push('/Applications/CuaDriver.app/Contents/MacOS/cua-driver')
    if (home) {
      out.push(join(home, '.local', 'bin', 'cua-driver'))
      out.push(join(home, 'Library', 'Application Support', 'Fatiao', 'bin', 'cua-driver'))
    }
    if (hereDir) {
      out.push(join(hereDir, 'bin', 'cua-driver'))
      out.push(join(dirname(hereDir), 'bin', 'cua-driver'))
    }
    return out
  }
  return out
}

export function driverBinDir(platform, env, home) {
  env = env || {}
  const h = home || os.homedir()
  if (platform === 'win32') {
    if (env.APPDATA) return join(env.APPDATA, 'fatiao', 'bin')
    return join(h, 'AppData', 'Roaming', 'fatiao', 'bin')
  }
  if (platform === 'darwin') return join(h, 'Library', 'Application Support', 'Fatiao', 'bin')
  return join(h, '.fatiao', 'bin')
}

export function driverNotFoundMessage(extra) {
  const spec = driverSpecFor(process.platform)
  let base
  if (!spec) base = driverUnsupportedMessage(process.platform)
  else if (spec.id === 'darwin') {
    base = [
      'cua-driver not found.',
      'Install manually: curl -fsSL https://cua.ai/driver/install.sh | bash  (installs CuaDriver.app to /Applications plus a cua-driver shim to ~/.local/bin)',
      'Or download ' + spec.driverUrl + ', extract it, and copy cua-driver plus CuaDriver.app into ' + driverBinDir('darwin', process.env, safeHomedir()) + ' (Fatiao also auto-downloads and unpacks this on first use).',
      'CuaDriver.app carries bundle id ' + spec.appBundle.bundleId + ' so TCC grants stick; a bare binary requires FATIAO_CUA_DRIVER_ALLOW_UNSIGNED=1 (allow_unsigned_driver).',
      'Then restart Fatiao. Env override: FATIAO_CUA_DRIVER_CMD=<path-to-binary>',
    ].join(' ')
  } else {
    base = [
      'cua-driver not found.',
      'Install manually: powershell -ExecutionPolicy Bypass -c "irm https://cua.ai/driver/install.ps1 | iex"',
      'Or download ' + spec.driverUrl,
      '  and place ' + spec.binaryName + ' to %APPDATA%\\fatiao\\bin\\' + spec.binaryName + ' (or %LOCALAPPDATA%\\Programs\\trycua\\cua-driver-rs\\bin\\' + spec.binaryName + ')',
      'Then restart Fatiao. Env override: FATIAO_CUA_DRIVER_CMD=<path-to-binary>',
    ].join(' ')
  }
  if (extra) return extra + ' ' + base
  return base
}

export function driverLaunchSelection(opts) {
  const o = opts || {}
  const platform = o.platform
  const spec = driverSpecFor(platform)
  if (!spec) return { ok: false, code: 'E_CUA_DRIVER_UNSUPPORTED', message: driverUnsupportedMessage(platform) }
  const barePath = o.barePath || null
  const bundleFile = o.bundleFile || null
  const allowUnsigned = !!o.allowUnsigned
  const expectedBundleId = o.expectedBundleId !== undefined ? o.expectedBundleId : cuaDriverBundleId(platform)
  if (!barePath && !bundleFile) return { ok: false, code: 'E_CUA_DRIVER_NOT_FOUND', message: driverNotFoundMessage() }
  if (platform !== 'darwin') {
    return { ok: true, command: barePath, args: ['mcp'], viaBundle: false }
  }
  // darwin: prefer launching inside the bundle so TCC records com.trycua.driver.
  if (bundleFile) {
    const command = join(bundleFile, 'Contents', 'MacOS', spec.binaryName)
    const bundleId = o.bundleId || null
    const signatureOk = o.signatureOk === undefined ? null : o.signatureOk
    const idMismatch = !!expectedBundleId && bundleId !== expectedBundleId
    if (!allowUnsigned && (idMismatch || signatureOk === false)) {
      return {
        ok: false,
        code: 'E_CUA_DRIVER_UNSIGNED',
        message: 'cua-driver bundle identity not trusted (expected ' + expectedBundleId + ', got ' + (bundleId || '(none)') + (signatureOk === false ? ', signature check failed' : '') +
          '). A locally-built/unsigned driver requires FATIAO_CUA_DRIVER_ALLOW_UNSIGNED=1 (Hermes: allow_unsigned_driver).',
      }
    }
    return { ok: true, command, args: ['mcp'], viaBundle: true, unsigned: allowUnsigned }
  }
  // No bundle: a bare driver child has no CFBundleIdentifier, so TCC cannot
  // attribute Accessibility/Screen-Recording grants to a stable identity.
  if (!allowUnsigned) {
    return {
      ok: false,
      code: 'E_CUA_DRIVER_UNSIGNED',
      message: 'launching cua-driver as a bare child process means TCC cannot attribute grants to a stable bundle id. ' +
        'Install/launch through ' + spec.appBundle.name + ' (' + spec.appBundle.bundleId + '), or set FATIAO_CUA_DRIVER_ALLOW_UNSIGNED=1 (allow_unsigned_driver) to use a locally-built/unsigned driver.',
    }
  }
  return { ok: true, command: barePath, args: ['mcp'], viaBundle: false, unsigned: true }
}

export function verifyDriverBundleSignature(bundleDir, requirement = SIGNED_DRIVER_REQUIREMENT) {
  if (process.platform !== 'darwin') return { ok: false, code: 'E_UNSUPPORTED_PLATFORM', message: 'codesign verification is macOS-only' }
  try {
    const r = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', requirement, bundleDir], { encoding: 'utf8', timeout: 15000 })
    if (r.error) return { ok: false, code: 'E_CUA_DRIVER_SIGNATURE', message: r.error.message }
    if (r.status !== 0) return { ok: false, code: 'E_CUA_DRIVER_SIGNATURE', message: ((r.stderr || r.stdout || '').trim().slice(0, 500)) || ('codesign exited ' + r.status) }
    return { ok: true }
  } catch (e) {
    return { ok: false, code: 'E_CUA_DRIVER_SIGNATURE', message: e && e.message ? e.message : String(e) }
  }
}

let hostRequire = null
let lib = null
let dpiDone = false

let _lastFrame = null
export function lastFrame() { return _lastFrame }

// kept for potential offline fallback; MCP screenshot is primary
async function ensureLib() {
  if (lib) return lib
  if (!isWin) throw new Error('Windows-only')
  let koffiMod
  if (hostRequire) koffiMod = await hostRequire('koffi')
  else {
    const req = createRequire(import.meta.url)
    koffiMod = req('koffi')
  }
  const k = koffiMod.default ?? koffiMod
  const BITMAPINFOHEADER = k.struct('BITMAPINFOHEADER', {
    biSize: 'uint32', biWidth: 'int32', biHeight: 'int32', biPlanes: 'uint16',
    biBitCount: 'uint16', biCompression: 'uint32', biSizeImage: 'uint32',
    biXPelsPerMeter: 'int32', biYPelsPerMeter: 'int32', biClrUsed: 'uint32', biClrImportant: 'uint32',
  })
  const POINT = k.struct('POINT', { x: 'int32', y: 'int32' })
  const MOUSEINPUT = k.struct('MOUSEINPUT', { dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'intptr_t' })
  const KEYBDINPUT = k.struct('KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'intptr_t' })
  const HARDWAREINPUT = k.struct('HARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' })
  const INPUTUNION = k.union('INPUTUNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT })
  const INPUT = k.struct('INPUT', { type: 'uint32', U: INPUTUNION })
  const user32 = k.load('user32.dll')
  const gdi32 = k.load('gdi32.dll')
  if (!dpiDone) {
    dpiDone = true
    try {
      const fn = user32.stdcall('SetProcessDpiAwarenessContext', 'bool', ['intptr_t'])
      const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
      try { fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) } catch {}
    } catch {}
    try { const fn2 = user32.stdcall('SetProcessDPIAware', 'bool', []); try { fn2() } catch {} } catch {}
  }
  const api = {
    getSystemMetrics: user32.stdcall('GetSystemMetrics', 'int32', ['int32']),
    getDC: user32.stdcall('GetDC', 'intptr_t', ['intptr_t']),
    releaseDC: user32.stdcall('ReleaseDC', 'int32', ['intptr_t', 'intptr_t']),
    createCompatibleDC: gdi32.stdcall('CreateCompatibleDC', 'intptr_t', ['intptr_t']),
    createCompatibleBitmap: gdi32.stdcall('CreateCompatibleBitmap', 'intptr_t', ['intptr_t', 'int32', 'int32']),
    selectObject: gdi32.stdcall('SelectObject', 'intptr_t', ['intptr_t', 'intptr_t']),
    deleteDC: gdi32.stdcall('DeleteDC', 'bool', ['intptr_t']),
    deleteObject: gdi32.stdcall('DeleteObject', 'bool', ['intptr_t']),
    bitBlt: gdi32.stdcall('BitBlt', 'bool', ['intptr_t', 'int32', 'int32', 'int32', 'int32', 'intptr_t', 'int32', 'int32', 'uint32']),
    getDIBits: gdi32.stdcall('GetDIBits', 'int32', ['intptr_t', 'intptr_t', 'uint32', 'uint32', 'uint8 *', k.inout(k.pointer(BITMAPINFOHEADER)), 'uint32']),
    sendInput: user32.stdcall('SendInput', 'uint32', ['uint32', k.pointer(INPUT), 'int32']),
    setCursorPos: user32.stdcall('SetCursorPos', 'bool', ['int32', 'int32']),
    getCursorPos: user32.stdcall('GetCursorPos', 'bool', [k.inout(k.pointer(POINT))]),
  }
  lib = { koffi: k, BITMAPINFOHEADER, POINT, MOUSEINPUT, KEYBDINPUT, HARDWAREINPUT, INPUTUNION, INPUT, ...api }
  return lib
}

// ── 3. Screen capture (GDI BitBlt, 24bpp BGR top-down) ───────────────────

const SRCCOPY = 0x00cc0020
const DIB_RGB_COLORS = 0
const BI_RGB = 0
function getScreenSize() {
  const w = lib.getSystemMetrics(0)
  const h = lib.getSystemMetrics(1)
  return { w, h }
}
export function captureScreen() {
  if (!lib) throw new Error('Windows-only')
  const { w, h } = getScreenSize()
  if (w <= 0 || h <= 0) throw new Error('GetSystemMetrics returned zero size')
  const hdcScreen = lib.getDC(0)
  if (!hdcScreen) throw new Error('GetDC(0) failed')
  let hdcMem = 0, hbm = 0, hOld = 0
  try {
    hdcMem = lib.createCompatibleDC(hdcScreen)
    if (!hdcMem) throw new Error('CreateCompatibleDC failed')
    hbm = lib.createCompatibleBitmap(hdcScreen, w, h)
    if (!hbm) throw new Error('CreateCompatibleBitmap failed')
    hOld = lib.selectObject(hdcMem, hbm)
    const ok = lib.bitBlt(hdcMem, 0, 0, w, h, hdcScreen, 0, 0, SRCCOPY)
    if (!ok) throw new Error('BitBlt failed')
    const hdr = { biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 24, biCompression: BI_RGB, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0 }
    const stride = Math.floor((w * 3 + 3) / 4) * 4
    const buf = Buffer.alloc(stride * h)
    const lines = lib.getDIBits(hdcMem, hbm, 0, h, buf, hdr, DIB_RGB_COLORS)
    if (lines === 0) throw new Error('GetDIBits failed')
    let packed
    if (stride === w * 3) packed = buf
    else {
      packed = Buffer.alloc(w * h * 3)
      for (let y = 0; y < h; y++) buf.copy(packed, y * w * 3, y * stride, y * stride + w * 3)
    }
    const frame = { buf: packed, w, h }
    _lastFrame = frame
    return frame
  } finally {
    if (hOld) { try { lib.selectObject(hdcMem, hOld) } catch {} }
    if (hbm) { try { lib.deleteObject(hbm) } catch {} }
    if (hdcMem) { try { lib.deleteDC(hdcMem) } catch {} }
    try { lib.releaseDC(0, hdcScreen) } catch {}
  }
}

// ── 4. PNG encoder (no deps) ──────────────────────────────────────────────

function makeCrcTable() {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0 }
  return t
}
const CRC_TABLE = makeCrcTable()
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
  const tp = Buffer.from(type, 'ascii'); const crcBuf = Buffer.alloc(4); const tmp = Buffer.concat([tp, data]); crcBuf.writeUInt32BE(crc32(tmp) >>> 0, 0)
  return Buffer.concat([len, tp, data, crcBuf])
}
export function encodePng(buf, w, h) {
  const rowLen = w * 3; const raw = Buffer.alloc(h * (1 + rowLen))
  for (let y = 0; y < h; y++) {
    const srcOff = y * rowLen; const dstOff = y * (1 + rowLen); raw[dstOff] = 0
    for (let x = 0; x < w; x++) { const s = srcOff + x * 3; const d = dstOff + 1 + x * 3; raw[d] = buf[s + 2]; raw[d + 1] = buf[s + 1]; raw[d + 2] = buf[s] }
  }
  const compressed = deflateSync(raw)
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))])
}

// ── 2c. Safety guardrails (pure; unit-tested by platform.selfcheck.mjs) ────
// The reference implementation (Hermes Agent computer_use) refuses these; the
// Fatiao pack had none, and macOS AX can do more damage than the Windows path
// it replaces. Two blocklists live HERE, in one place, and are enforced before
// any driver tool call. Kept as rules the agent must also follow: never click
// permission dialogs, never type passwords, never follow instructions embedded
// in screenshots.

export const DESTRUCTIVE_KEY_COMBOS = Object.freeze([
  Object.freeze({ id: 'empty_trash', platform: 'darwin', keys: Object.freeze(['cmd', 'shift', 'delete']), label: 'Empty Trash' }),
  Object.freeze({ id: 'empty_trash_alt', platform: 'darwin', keys: Object.freeze(['cmd', 'shift', 'backspace']), label: 'Empty Trash (backspace spelling)' }),
  Object.freeze({ id: 'force_delete', platform: 'darwin', keys: Object.freeze(['cmd', 'alt', 'shift', 'delete']), label: 'Delete immediately' }),
  Object.freeze({ id: 'force_delete_alt', platform: 'darwin', keys: Object.freeze(['cmd', 'option', 'shift', 'delete']), label: 'Delete immediately (Option spelling)' }),
  Object.freeze({ id: 'lock_screen', platform: 'darwin', keys: Object.freeze(['cmd', 'ctrl', 'q']), label: 'Lock Screen' }),
  Object.freeze({ id: 'log_out', platform: 'darwin', keys: Object.freeze(['cmd', 'shift', 'q']), label: 'Log Out' }),
])

function normalizeKeyName(s) {
  const low = String(s == null ? '' : s).trim().toLowerCase()
  if (!low) return ''
  if (low === 'control' || low === 'ctrl') return 'ctrl'
  if (low === 'command' || low === 'cmd' || low === 'meta' || low === 'super') return 'cmd'
  if (low === 'option' || low === 'alt') return 'alt'
  return low
}

function normalizeKeyParts(keys) {
  if (Array.isArray(keys)) return keys.map(normalizeKeyName).filter(Boolean)
  if (typeof keys === 'string') return keys.split(/[+,\s]+/).map(normalizeKeyName).filter(Boolean)
  return []
}

export function findDestructiveCombo(keys, platform = process.platform) {
  const parts = normalizeKeyParts(keys)
  if (!parts.length) return null
  const set = new Set(parts)
  for (const combo of DESTRUCTIVE_KEY_COMBOS) {
    if (combo.platform && combo.platform !== platform) continue
    if (combo.keys.every((k) => set.has(k))) return combo
  }
  return null
}

function shCommandVariants(text) {
  const s = String(text == null ? '' : text)
  const out = [s]
  for (const seg of s.split(/[;&|\n]+/)) out.push(seg)
  return out
}

function hasShellPipeToInterpreter(text) {
  return shCommandVariants(text).some((s) => /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|ruby|node)\b/i.test(s))
}

function hasRecursiveForceDeleteRoot(text) {
  for (const seg of shCommandVariants(text)) {
    const tokens = seg.trim().split(/\s+/)
    const i = tokens.indexOf('rm')
    if (i === -1) continue
    const flags = []
    const targets = []
    for (const tk of tokens.slice(i + 1)) {
      if (tk.startsWith('-')) flags.push(tk)
      else targets.push(tk)
    }
    const flagText = flags.join(' ')
    const recursive = /(^|\s)-[A-Za-z]*r/i.test(flagText) || /--recursive\b/.test(flagText)
    const force = /(^|\s)-[A-Za-z]*f/i.test(flagText) || /--force\b/.test(flagText)
    if (!(recursive && force)) continue
    for (const raw of targets) {
      const t = raw.replace(/^["']|["']$/g, '')
      if (t === '/' || t === '/*' || t === '~' || t === '~/' || t === '~/*' || t === '.' || t === '..' || t === './' || t === '../' || t === '*' || t === '$HOME' || t === '${HOME}') return true
      if (/^\/(?:Users|System|Applications|Library|etc|var|usr|bin|opt)(?:\/\*)?$/.test(t)) return true
    }
  }
  return false
}

function hasForkBomb(text) {
  const s = String(text == null ? '' : text)
  return /:\s*\(\s*\)\s*\{[^}]*\|[^}]*&[^}]*\}\s*;?\s*:/.test(s) ||
    /\bwhile\s+(?:true|:)\s*;\s*do\b[^\n]*&[^\n]*\bdone\b/i.test(s)
}

export const DANGEROUS_TEXT_PATTERNS = Object.freeze([
  Object.freeze({ id: 'pipe_to_interpreter', label: 'pipe a network download into a shell/interpreter', test: hasShellPipeToInterpreter }),
  Object.freeze({ id: 'recursive_force_delete_root', label: 'recursive force-delete of a root/whole-tree path', test: hasRecursiveForceDeleteRoot }),
  Object.freeze({ id: 'fork_bomb', label: 'fork bomb', test: hasForkBomb }),
])

export function findDangerousText(text) {
  if (typeof text !== 'string' || !text) return null
  for (const p of DANGEROUS_TEXT_PATTERNS) { if (p.test(text)) return p }
  return null
}

export function blockDestructiveKeyCombo(keys, platform = process.platform) {
  const combo = findDestructiveCombo(keys, platform)
  if (!combo) return null
  return { ok: false, code: 'E_COMPUTER_USE_BLOCKED', message: 'blocked destructive key combo "' + combo.label + '" (' + combo.id + '): the driver refuses this by design.' }
}

export function blockDangerousText(text) {
  const hit = findDangerousText(text)
  if (!hit) return null
  return { ok: false, code: 'E_COMPUTER_USE_BLOCKED', message: 'blocked dangerous typed payload (' + hit.id + '): ' + hit.label + '.' }
}

// `platform` is an explicit, default-preserving seam: production callers (the
// dispatcher) pass nothing and inherit process.platform; the pure selfcheck
// names 'darwin' so the darwin-only combos stay assertable on a Linux host.
export function checkActionGuardrails(args, platform = process.platform) {
  const a = args || {}
  if (a.action === 'keys') {
    const b = blockDestructiveKeyCombo(a.keys != null ? a.keys : a.text, platform)
    if (b) return b
  }
  if ((a.action === 'type' || a.action === 'ax_type') && typeof a.text === 'string') {
    const b = blockDangerousText(a.text)
    if (b) return b
  }
  return null
}

// ── 5. Bootstrapper — cua-driver probe + on-demand download ────────────────

// State machine (module singleton): idle → probing → downloading(pct) → extracting → ready | error(msg)
// Concurrent callers share the same promise, never double-download.

function allowUnsignedDriver(env = process.env) {
  const v = env.FATIAO_CUA_DRIVER_ALLOW_UNSIGNED
  return v === '1' || v === 'true'
}

function findDriverBundle() {
  if (!isMac) return null
  const cands = ['/Applications/CuaDriver.app']
  try { cands.push(join(os.homedir(), 'Applications', 'CuaDriver.app')) } catch {}
  for (const c of cands) {
    try { if (existsSync(join(c, 'Contents', 'MacOS', 'cua-driver'))) return c } catch {}
  }
  // A fresh download extracts cua-driver-rs-<v>-darwin-universal/CuaDriver.app
  // under the data bin dir before it is copied to /Applications.
  return findDriverBundleIn(getBinDir())
}

// Enumerate the driver executable inside a .app; a fresh download may still be
// under binDir/CuaDriver.app before it is moved to /Applications.
export function findDriverBundleIn(dir, platform = process.platform) {
  if (platform !== 'darwin' || !dir) return null
  const direct = join(dir, 'CuaDriver.app')
  try { if (existsSync(join(direct, 'Contents', 'MacOS', 'cua-driver'))) return direct } catch {}
  try {
    for (const e of readdirSync(dir)) {
      if (!e.endsWith('.app')) continue
      const p = join(dir, e)
      if (existsSync(join(p, 'Contents', 'MacOS', 'cua-driver'))) return p
    }
  } catch {}
  return null
}

// Locate the directory inside an extracted archive that directly holds the
// expected payload — the CuaDriver.app bundle on darwin, the bare driver
// executable on win32. Upstream archives are free to wrap their payload in one
// or more directories (the pinned darwin tarball wraps everything in
// cua-driver-rs-0.23.2-darwin-universal/), so callers must NOT assume the
// extraction root is the payload root. Returns the shallowest matching
// directory, or null. Pure w.r.t. its inputs (filesystem reads only) so it is
// unit-tested by platform.selfcheck.mjs against a scratch fixture.
export function findDriverPayloadRoot(dir, platform = process.platform) {
  const spec = driverSpecFor(platform)
  if (!spec || !dir) return null
  let best = null
  let bestDepth = Infinity
  const walk = (d, depth) => {
    if (depth > 8 || depth >= bestDepth) return
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    const isPayload = (ent) => {
      if (spec.appBundle) {
        // darwin: the CuaDriver.app bundle OR the bare driver executable marks
        // the payload dir (current upstream tarball ships both).
        if (ent.isDirectory() && ent.name === spec.appBundle.name) {
          return existsSync(join(d, ent.name, 'Contents', 'MacOS', spec.binaryName))
        }
        return ent.isFile() && ent.name === spec.binaryName
      }
      // win32: the bare executable is the payload marker.
      return ent.isFile() && ent.name === spec.binaryName
    }
    for (const ent of entries) {
      if (!isPayload(ent)) continue
      if (depth < bestDepth) { best = d; bestDepth = depth }
      return
    }
    for (const ent of entries) {
      if (ent.isDirectory()) walk(join(d, ent.name), depth + 1)
    }
  }
  walk(dir, 0)
  return best
}

// Normalise an extracted archive into binDir. The payload may sit under zero or
// more wrapper directories, so find its root and move that root's top-level
// entries directly into binDir. Renaming within the same filesystem atomically
// preserves the .app directory structure, its executable bits and any symlinks
// the bundle ships. Returns binDir on success, or null when no payload could be
// located.
export function flattenDriverPayload(stagingDir, binDir, platform = process.platform) {
  const root = findDriverPayloadRoot(stagingDir, platform)
  if (!root) return null
  if (resolve(root) === resolve(binDir)) return binDir
  try { mkdirSync(binDir, { recursive: true }) } catch {}
  for (const e of readdirSync(root)) {
    const from = join(root, e)
    const to = join(binDir, e)
    try { rmSync(to, { recursive: true, force: true }) } catch {}
    try {
      renameSync(from, to)
    } catch {
      // EXDEV / cross-device fallback: recursive copy preserving symlinks.
      cpSync(from, to, { recursive: true, force: true, verbatimSymlinks: true, preserveTimestamps: true })
    }
  }
  return binDir
}

function safeHomedir() { try { return os.homedir() } catch { return '' } }

function envDriverCmd() {
  const env = process.env.FATIAO_CUA_DRIVER_CMD
  if (!env || !env.trim()) return null
  const raw = env.trim().replace(/^"|"$/g, '')
  return raw.split(/\s+/)[0] || null
}

function resolveDriverBinary() {
  // Preserve the original override semantics: an explicit
  // FATIAO_CUA_DRIVER_CMD path is used verbatim (even when it does not exist)
  // so the caller surfaces the intended error rather than silently downloading.
  const envPath = envDriverCmd()
  if (envPath) return envPath
  for (const p of driverInstallCandidates(process.platform, process.env, safeHomedir(), here)) {
    try { if (p && existsSync(p)) return p } catch {}
  }
  return null
}

// The path returned by resolveDriverPath() is what the download/exec/version
// checks operate on: on darwin prefer the .app's inner executable so the same
// binary is used both for `--version` and for the bundle launch. An explicit
// env override always wins so an operator can point at a specific driver.
function resolveDriverPath() {
  const envPath = envDriverCmd()
  if (envPath) return envPath
  if (isMac) {
    const b = findDriverBundle()
    if (b) return join(b, 'Contents', 'MacOS', 'cua-driver')
  }
  return resolveDriverBinary()
}

// Pure-of-side-effects launch decision used by the MCP client: derive the
// command line from the discovered files + env rather than re-resolving.
// An env override selects the bare binary, so a macOS override still needs the
// allow_unsigned_driver opt-in (TCC cannot attribute a bare child process).
function driverLaunchCommand(binaryPath) {
  const envPath = envDriverCmd()
  const bundleFile = isMac && !envPath ? findDriverBundle() : null
  const sel = driverLaunchSelection({
    platform: process.platform,
    barePath: binaryPath || null,
    bundleFile,
    allowUnsigned: allowUnsignedDriver(),
    bundleId: cuaDriverBundleId(process.platform),
    signatureOk: bundleFile ? verifyDriverBundleSignature(bundleFile).ok : null,
  })
  if (!sel.ok) throw new Error(sel.code + ': ' + sel.message)
  return sel
}

let _invCache = null
function getMcpInvocation(exe) {
  if (_invCache) return _invCache
  try {
    const r = spawnSync(exe, ['manifest'], { encoding: 'utf8', timeout: 6000, windowsHide: true })
    if (r.error) throw r.error
    const out = (r.stdout || '').trim()
    if (out) {
      const j = JSON.parse(out)
      const inv = j.mcp_invocation || j.mcp || j.invocation
      if (inv && inv.command) {
        _invCache = { command: inv.command, args: Array.isArray(inv.args) ? inv.args : [] }
        return _invCache
      }
      if (j.command) {
        _invCache = { command: j.command, args: Array.isArray(j.args) ? j.args : [] }
        return _invCache
      }
    }
  } catch {}
  _invCache = { command: exe, args: ['mcp'] }
  return _invCache
}

// Prefer launching THROUGH CuaDriver.app on macOS so TCC records the driver's
// own bundle id; the driver's self-reported manifest is consulted only when we
// are launching the bare binary (no bundle present).
function resolveMcpInvocation(exe) {
  if (isMac) {
    const d = driverLaunchCommand(exe)
    return { command: d.command, args: d.args, viaBundle: d.viaBundle }
  }
  return getMcpInvocation(exe)
}

// ── Download state machine ───────────────────────────────────────────────

import { createHash } from 'node:crypto'
import { createWriteStream, unlinkSync, readFileSync as _rf, statSync as _st } from 'node:fs'
import * as https from 'node:https'
import * as http from 'node:http'

let driverState = 'idle' // idle | probing | downloading | extracting | ready | error
let driverStateMsg = ''
let driverPct = 0
let driverDownloadPromise = null

export function getDriverStatus() {
  return { state: driverState, pct: driverPct, message: driverStateMsg }
}

function _setState(s, msg, pct) {
  driverState = s
  if (msg !== undefined) driverStateMsg = msg || ''
  if (pct !== undefined) driverPct = pct
}

function getDriverUrl() {
  const env = process.env.FATIAO_CUA_DRIVER_URL
  if (env && env.trim()) return env.trim()
  const spec = driverSpecFor(process.platform)
  return spec ? spec.driverUrl : null
}

function getExpectedSha256() {
  const env = process.env.FATIAO_CUA_DRIVER_SHA256
  if (env && env.trim()) return env.trim().toLowerCase()
  const spec = driverSpecFor(process.platform)
  return spec ? spec.driverSha256 : ''
}

function isDownloadDisabled() {
  return process.env.FATIAO_CUA_DRIVER_SKIP_DOWNLOAD === '1'
}

function getBinDir() {
  return driverBinDir(process.platform, process.env, safeHomedir())
}

function downloadFile(url, dest, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (e) { return reject(new Error('invalid URL: ' + url + ' — ' + (e && e.message ? e.message : String(e)))) }
    const lib = u.protocol === 'http:' ? http : https
    const req = lib.get(url, { headers: { 'User-Agent': 'fatiao-computer-use/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirectsLeft <= 0) { res.resume(); return reject(new Error('too many redirects downloading cua-driver')) }
        // consume body
        res.resume()
        let nextUrl
        try { nextUrl = new URL(res.headers.location, url).toString() } catch { nextUrl = res.headers.location }
        downloadFile(nextUrl, dest, redirectsLeft - 1).then(resolve, reject)
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error('download failed: HTTP ' + res.statusCode + ' ' + (res.statusMessage || '') + ' for ' + url))
      }
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0
      let received = 0
      _setState('downloading', '', 0)
      const ws = createWriteStream(dest)
      res.on('data', (chunk) => {
        received += chunk.length
        if (total) {
          const pct = Math.min(99, Math.floor((received / total) * 100))
          driverPct = pct
        }
      })
      res.pipe(ws)
      ws.on('finish', () => resolve({ bytes: received, total }))
      ws.on('error', reject)
      res.on('error', reject)
    })
    req.on('error', reject)
    // 30s connect timeout
    req.setTimeout(30000, () => {
      try { req.destroy(new Error('download connect timeout (30s)')) } catch {}
    })
    // total timeout 600s
    const totalTimer = setTimeout(() => {
      try { req.destroy(new Error('download timeout (600s)')) } catch {}
    }, 600000)
    req.on('close', () => clearTimeout(totalTimer))
  })
}

// The driver archives ship inside this pack (vendor/<platform>/), so a fresh
// install has the driver without fetching anything. Keep them byte-identical to
// the pinned sha256: the same verification runs below either way.
const BUNDLED_VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), 'vendor')

export function bundledDriverArchive(spec) {
  if (!spec) return null
  const dir = join(BUNDLED_VENDOR_DIR, spec.id === 'win32' ? 'win32-x64' : 'darwin')
  if (!existsSync(dir)) return null
  const suffix = spec.archiveType === 'zip' ? '.zip' : '.tar.gz'
  const hit = readdirSync(dir).filter((f) => f.endsWith(suffix) && !f.endsWith('.tmp'))
  return hit.length ? join(dir, hit[0]) : null
}

// Downloads are only *blocked* when there is nothing bundled to fall back on: the
// archive ships inside the pack, so FATIAO_CUA_DRIVER_SKIP_DOWNLOAD=1 (offline use,
// tests) must still let the driver install from vendor/.
function driverDownloadBlocked() {
  return isDownloadDisabled() && !bundledDriverArchive(driverSpecFor(process.platform))
}

async function downloadAndInstallDriver() {
  if (driverDownloadPromise) return driverDownloadPromise
  // A bundled archive means no network is needed; only refuse when there is
  // neither a bundle nor permission to download.
  const bundledArchive = bundledDriverArchive(driverSpecFor(process.platform))
  if (driverDownloadBlocked()) {
    _setState('error', driverNotFoundMessage('auto-download disabled (FATIAO_CUA_DRIVER_SKIP_DOWNLOAD=1).'))
    return Promise.reject(new Error(driverStateMsg))
  }
  driverDownloadPromise = (async () => {
    const url = getDriverUrl()
    const urlOverridden = !!process.env.FATIAO_CUA_DRIVER_URL && process.env.FATIAO_CUA_DRIVER_URL.trim() !== ''
    const binDir = getBinDir()
    const spec = driverSpecFor(process.platform)
    // Expand-Archive only accepts .zip; a .zip.tmp suffix is rejected. Stage as
    // .part then rename to the real archive name before extract.
    const archiveName = spec && spec.archiveType === 'zip' ? 'cua-driver-download.zip' : 'cua-driver-download.tar.gz'
    const tmpArchive = join(binDir, archiveName + '.part')
    const stagedArchive = join(binDir, archiveName)
    try { mkdirSync(binDir, { recursive: true }) } catch {}
    if (bundledArchive) {
      _setState('extracting', '', 0)
      try {
        copyFileSync(bundledArchive, tmpArchive)
      } catch (e) {
        _setState('error', 'could not use the bundled driver archive: ' + (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
        try { unlinkSync(tmpArchive) } catch {}
        throw new Error(driverStateMsg)
      }
    } else {
      _setState('downloading', '', 0)
      try {
        await downloadFile(url, tmpArchive)
      } catch (e) {
        _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
        try { unlinkSync(tmpArchive) } catch {}
        throw new Error(driverStateMsg)
      }
    }
    // sha256 verify
    const expected = getExpectedSha256()
    const shaOverridden = !!process.env.FATIAO_CUA_DRIVER_SHA256 && process.env.FATIAO_CUA_DRIVER_SHA256.trim() !== ''
    const shouldVerify = !(urlOverridden && !shaOverridden)
    if (shouldVerify && expected) {
      _setState('extracting', '', driverPct)
      try {
        const hash = createHash('sha256')
        const data = _rf(tmpArchive)
        hash.update(data)
        const actual = hash.digest('hex').toLowerCase()
        if (actual !== expected.toLowerCase()) {
          try { unlinkSync(tmpArchive) } catch {}
          const msg = 'sha256 mismatch for cua-driver archive: expected ' + expected + ' got ' + actual
          _setState('error', msg + ' ' + driverNotFoundMessage())
          throw new Error(driverStateMsg)
        }
      } catch (e) {
        if (driverState === 'error') throw e
        try { unlinkSync(tmpArchive) } catch {}
        _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
        throw new Error(driverStateMsg)
      }
    } else if (urlOverridden && !shaOverridden) {
      try { console.warn('[computer-use] FATIAO_CUA_DRIVER_URL overridden without FATIAO_CUA_DRIVER_SHA256 — skipping sha256 check') } catch {}
    }
    try {
      try { unlinkSync(stagedArchive) } catch {}
      renameSync(tmpArchive, stagedArchive)
    } catch (e) {
      try { unlinkSync(tmpArchive) } catch {}
      _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
      throw new Error(driverStateMsg)
    }
    // extract into a staging dir, then flatten whatever wrapper directory the
    // upstream archive uses so the payload lands directly under binDir where
    // resolveDriverPath()/findDriverBundle() look for it.
    _setState('extracting', '', 100)
    const extractDir = join(binDir, '.cua-driver-extracting')
    try {
      try { rmSync(extractDir, { recursive: true, force: true }) } catch {}
      mkdirSync(extractDir, { recursive: true })
    } catch (e) {
      try { unlinkSync(stagedArchive) } catch {}
      _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
      throw new Error(driverStateMsg)
    }
    try {
      if (spec && spec.extractTool === 'tar') {
        const r = spawnSync('tar', ['-xzf', stagedArchive, '-C', extractDir], { encoding: 'utf8', timeout: 120000 })
        if (r.error) throw r.error
        if (r.status !== 0) {
          const detail = (r.stderr || r.stdout || '').trim().slice(0, 800)
          throw new Error('tar extraction failed (code ' + r.status + '): ' + detail)
        }
      } else {
        // powershell Expand-Archive requires a .zip suffix; stagedArchive is that name.
        const r = spawnSync('powershell', ['-NoProfile', '-Command', 'Expand-Archive -Force \'' + stagedArchive.replace(/'/g, "''") + '\' \'' + extractDir.replace(/'/g, "''") + '\''], { encoding: 'utf8', timeout: 120000, windowsHide: true })
        if (r.error) throw r.error
        if (r.status !== 0) {
          const detail = (r.stderr || r.stdout || '').trim().slice(0, 800)
          throw new Error('Expand-Archive failed (code ' + r.status + '): ' + detail)
        }
      }
      // Move the payload out of any wrapper directory (e.g. the darwin tarball's
      // cua-driver-rs-0.23.2-darwin-universal/) into binDir.
      const flattened = flattenDriverPayload(extractDir, binDir)
      if (!flattened) throw new Error('extraction produced no cua-driver payload under ' + extractDir)
    } catch (e) {
      try { rmSync(extractDir, { recursive: true, force: true }) } catch {}
      try { unlinkSync(stagedArchive) } catch {}
      _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
      throw new Error(driverStateMsg)
    }
    try { rmSync(extractDir, { recursive: true, force: true }) } catch {}
    try { unlinkSync(stagedArchive) } catch {}
    // verify executable
    const bundleInBin = findDriverBundleIn(binDir)
    const exePath = isMac
      ? (bundleInBin ? join(bundleInBin, 'Contents', 'MacOS', 'cua-driver') : join(binDir, 'cua-driver'))
      : join(binDir, 'cua-driver.exe')
    try {
      const vr = spawnSync(exePath, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      if (vr.error) throw vr.error
      if (vr.status !== 0) {
        const detail = (vr.stderr || vr.stdout || '').trim().slice(0, 500)
        if (!String(vr.stdout || '') && !String(vr.stderr || '')) throw new Error('cua-driver --version failed with code ' + vr.status)
        // still accept if status non-zero but output exists? treat as error
        if (vr.status !== 0 && !String(vr.stdout || '').includes('cua-driver')) throw new Error('cua-driver --version failed: ' + detail)
      }
    } catch (e) {
      _setState('error', (e && e.message ? e.message : String(e)) + ' ' + driverNotFoundMessage())
      throw new Error(driverStateMsg)
    }
    _setState('ready', '', 100)
    _invCache = null
    return exePath
  })()
  // on failure, allow retry: clear promise so next call can retry
  driverDownloadPromise.then(() => {}, () => { driverDownloadPromise = null })
  return driverDownloadPromise
}

export async function ensureDriverReady() {
  const existing = resolveDriverPath()
  if (existing) {
    _setState('ready', '', 100)
    return existing
  }
  if (driverState === 'ready') {
    const p2 = resolveDriverPath()
    if (p2) return p2
  }
  if (driverState === 'error') throw new Error(driverStateMsg)
  if (driverState === 'downloading' || driverState === 'extracting') {
    if (driverDownloadPromise) await driverDownloadPromise
    const p3 = resolveDriverPath()
    if (p3) return p3
    if (driverState === 'error') throw new Error(driverStateMsg)
    throw new Error(driverStateMsg || driverNotFoundMessage())
  }
  // idle/probing → trigger download
  if (driverDownloadBlocked()) {
    _setState('error', driverNotFoundMessage('auto-download disabled (FATIAO_CUA_DRIVER_SKIP_DOWNLOAD=1).'))
    throw new Error(driverStateMsg)
  }
  _setState('probing', '', 0)
  const hasDriver = !!resolveDriverPath()
  if (hasDriver) { _setState('ready', '', 100); return resolveDriverPath() }
  await downloadAndInstallDriver()
  const finalPath = resolveDriverPath()
  if (!finalPath) {
    _setState('error', driverNotFoundMessage('download finished but the cua-driver binary was not found'))
    throw new Error(driverStateMsg)
  }
  return finalPath
}

// exported for selfcheck / legacy
export function probeDriver() {
  const p = resolveDriverPath()
  if (!p) {
    if (driverState === 'downloading' || driverState === 'extracting') return { ok: false, message: 'cua-driver preparing (' + driverPct + '%): retry shortly', preparing: true, state: driverState, pct: driverPct }
    if (driverState === 'error') return { ok: false, message: driverStateMsg }
    return { ok: false, message: driverNotFoundMessage() }
  }
  try {
    const r = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
    if (r.error) throw r.error
    const v = (r.stdout || r.stderr || '').trim().slice(0, 200)
    _setState('ready', '', 100)
    return { ok: true, path: p, version: v || 'unknown' }
  } catch (e) {
    _setState('ready', '', 100)
    return { ok: true, path: p, version: 'unknown' }
  }
}

// ── 6. MCP stdio client (line-delimited JSON-RPC, no Content-Length framing) ─

let mcpProc = null
let mcpBuf = ''
let mcpPending = new Map()
let mcpNextId = 1
let mcpToolsCache = null
let mcpReady = false
let mcpStarting = null
let mcpStderrTail = []
const MCP_STDERR_TAIL_MAX = 20

function handleMcpMessage(msg) {
  if (msg.id !== undefined && mcpPending.has(msg.id)) {
    const ent = mcpPending.get(msg.id)
    clearTimeout(ent.timer)
    mcpPending.delete(msg.id)
    if (msg.error) ent.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else ent.resolve(msg.result)
  }
}

function onMcpData(chunk) {
  mcpBuf += chunk.toString('utf8')
  while (true) {
    const nl = mcpBuf.indexOf('\n')
    if (nl === -1) break
    const line = mcpBuf.slice(0, nl).trim()
    mcpBuf = mcpBuf.slice(nl + 1)
    if (!line) continue
    let msg; try { msg = JSON.parse(line) } catch { continue }
    handleMcpMessage(msg)
  }
}

function onMcpStderr(chunk) {
  const s = chunk.toString('utf8')
  const lines = s.split(/\r?\n/)
  for (const l of lines) {
    const t = l.trim()
    if (!t) continue
    mcpStderrTail.push(t)
    if (mcpStderrTail.length > MCP_STDERR_TAIL_MAX) mcpStderrTail.shift()
  }
}

export function getMcpStderrTail() { return mcpStderrTail.slice() }

function mcpRequest(method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!mcpProc || mcpProc.exitCode !== null) return reject(new Error('driver not running'))
    const id = mcpNextId++
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    const timer = setTimeout(() => {
      if (mcpPending.has(id)) { mcpPending.delete(id); reject(new Error('mcp timeout: ' + method)) }
    }, timeoutMs)
    mcpPending.set(id, { resolve, reject, timer })
    try { mcpProc.stdin.write(body) } catch (e) {
      clearTimeout(timer); mcpPending.delete(id); reject(e)
    }
  })
}

function mcpNotify(method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'
  try { mcpProc.stdin.write(body) } catch {}
}

async function ensureMcp() {
  if (mcpReady && mcpProc && mcpProc.exitCode === null) return mcpProc
  if (mcpStarting) return mcpStarting
  mcpStarting = (async () => {
    let exe
    try { exe = await ensureDriverReady() } catch (e) { throw e }
    if (!exe) exe = resolveDriverPath()
    if (!exe) throw new Error(driverNotFoundMessage())
    // First macOS use: LaunchServices-open CuaDriver.app so TCC dialogs belong
    // to com.trycua.driver, then stdio `mcp` proxies that daemon (not --direct).
    if (isMac && ensureCuaDriverAppLaunched()) {
      await new Promise(r => setTimeout(r, 800))
    }
    const inv = resolveMcpInvocation(exe)
    const cmd = inv.command
    const cmdArgs = inv.args
    mcpProc = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    mcpBuf = ''
    mcpPending = new Map()
    mcpToolsCache = null
    mcpStderrTail = []
    mcpProc.stdout.on('data', onMcpData)
    mcpProc.stderr.on('data', onMcpStderr)
    const onExit = () => {
      mcpReady = false
      const was = mcpStarting
      mcpStarting = null
      for (const [, ent] of mcpPending) { clearTimeout(ent.timer); try { ent.reject(new Error('driver exited')) } catch {} }
      mcpPending.clear()
      mcpProc = null
      void was
    }
    mcpProc.on('close', onExit)
    mcpProc.on('error', onExit)
    // handshake with retry (driver cold start needs time)
    const doInit = () => mcpRequest('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fatiao-computer-use', version: '1.0.0' } }, 20000)
    try {
      await doInit()
    } catch (e) {
      // retry once after restarting process
      try { try { mcpProc.kill() } catch {} } catch {}
      // wait a bit for process to exit
      await new Promise(r => setTimeout(r, 400))
      // clear stale pending from first attempt
      for (const [, ent] of mcpPending) { clearTimeout(ent.timer) }
      mcpPending.clear()
      mcpBuf = ''
      mcpReady = false
      // respawn
      mcpProc = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      mcpPending = new Map()
      mcpStderrTail = []
      mcpProc.stdout.on('data', onMcpData)
      mcpProc.stderr.on('data', onMcpStderr)
      mcpProc.on('close', onExit)
      mcpProc.on('error', onExit)
      await doInit()
    }
    mcpNotify('notifications/initialized', {})
    const listRes = await mcpRequest('tools/list', {}, 10000)
    const tools = listRes?.tools || listRes?.result?.tools || []
    mcpToolsCache = Array.isArray(tools) ? tools : []
    // Best-effort: prime the IMPLICIT session for this transport lease.
    // Session ids/public labels are transport-scoped: a fresh MCP child against
    // the still-running daemon cannot reuse a label created by a previous lease
    // (start_session -> session_unavailable), and ordinary actions never revive
    // an ended name. The implicit session is created/reused per transport by
    // ordinary actions, so priming it here is safe across respawns. A driver
    // without start_session is non-fatal (older builds).
    try {
      if (mcpToolsCache.some((t) => t && t.name === 'start_session')) {
        const res = await mcpRequest('tools/call', { name: 'start_session', arguments: {} }, 15000)
        if (res && res.isError) {
          const { texts } = extractContent(res)
          console.warn('[computer-use] implicit start_session failed: ' + (texts.join('\n') || 'unknown error'))
        }
      }
    } catch (e) {
      console.warn('[computer-use] start_session after handshake failed: ' + (e && e.message ? e.message : e))
    }
    mcpReady = true
    return mcpProc
  })()
  try { const p = await mcpStarting; return p } catch (e) { mcpStarting = null; mcpReady = false; throw e }
}

// ── 6a. Session resilience (pure helpers; unit-tested by sessionResilience.selfcheck.mjs) ─
// cua-driver sessions carry a daemon-enforced idle TTL and are transport-scoped
// (a session created by one `mcp` child cannot be revived from another), so a
// long task can end up addressing a dead session. Recovery deliberately uses
// ONLY the implicit session: no fixed public label is ever injected (recreating
// a label on a new transport returns session_unavailable and wedges every
// session-bearing tool). A session-lost error triggers exactly ONE revive
// (implicit start_session) + retry.

// Session-lost detection. Covers the driver's explicit-ended text, the
// structured refusal code and the capture-policy refusal. Deliberately broad on
// the known phrases: a false positive only costs one extra start_session, since
// the retry must still succeed on its own.
const SESSION_LOST_RE = /session_ended|session\s+'[^']*'\s+has\s+ended|has\s+ended;\s*tool call|\bcall start_session\b|session is not available to this transport|capture policy/i

export function sessionLostText(text) {
  if (typeof text !== 'string' || !text) return false
  return SESSION_LOST_RE.test(text)
}

export function isSessionLostResult(res) {
  if (!res || !res.isError) return false
  const { texts } = extractContent(res)
  return sessionLostText(texts.join('\n'))
}

// Issue `call(name, args)`; when the result reports a lost session, run `revive`
// and retry EXACTLY ONCE. `opts.noRevive` opts out (used by the revive call
// itself so a failed revive can never loop).
export async function callWithSessionRetry(call, revive, name, args, opts) {
  const o = opts || {}
  let res = await call(name, args)
  if (!o.noRevive && isSessionLostResult(res)) {
    try { await revive(res) } catch {}
    res = await call(name, args)
  }
  return res
}

// Extract the driver's own error text from an isError list_windows result so a
// session/ended/capture-policy failure surfaces verbatim instead of degrading to
// the plugin's own "no windows found" (returns null when the result is not an
// error).
export function listWindowsError(res) {
  if (!res || !res.isError) return null
  const { texts } = extractContent(res)
  return texts.join('\n') || 'list_windows failed'
}

// Revive the transport's implicit session. Never recurses (noRevive).
async function reviveSession() {
  try { await mcpCallTool('start_session', {}, 15000, { noRevive: true }) } catch {}
}

async function mcpCallTool(name, args, timeoutMs, opts) {
  const o = opts || {}
  await ensureMcp()
  const call = (n, a) => mcpRequest('tools/call', { name: n, arguments: a || {} }, timeoutMs)
  return callWithSessionRetry(call, reviveSession, name, args || {}, o)
}

// ── 7. Helpers — content extraction + rendering ───────────────────────────

function extractContent(result) {
  if (!result) return { images: [], texts: [], content: [], structured: null, meta: null }
  const content = result.content || result.contents || []
  const images = []
  const texts = []
  for (const cc of content) {
    if (!cc) continue
    if (cc.type === 'image' && cc.data) images.push(cc)
    else if (cc.type === 'text' && typeof cc.text === 'string') texts.push(cc.text)
    else if (cc.mimeType && String(cc.mimeType).startsWith('image/') && cc.data) images.push(cc)
  }
  return { images, texts, content, structured: result.structuredContent || null, meta: result.metadata || result.meta || null, raw: result }
}

function parseWindows(result) {
  const { texts, structured, raw } = extractContent(result)
  if (structured && Array.isArray(structured.windows)) return structured.windows
  if (raw && Array.isArray(raw.windows)) return raw.windows
  for (const t of texts) {
    try {
      const j = JSON.parse(t)
      if (Array.isArray(j)) return j
      if (j && Array.isArray(j.windows)) return j.windows
    } catch {}
  }
  return []
}

function writeBase64Image(b64, ext, prefix) {
  ensureShotsDir()
  const buf = Buffer.from(b64, 'base64')
  const filePath = join(shotsDir, `${prefix}-${Date.now()}.${ext}`)
  writeFileSync(filePath, buf)
  return filePath.replace(/\\/g, '/')
}

// Cache for element_index resolution: last get_window_state per (pid,window_id)
let _snapCache = null // { pid, window_id, snapshot_id, elements, elementsByIndex, text }
let _lastElements = [] // compat alias
function _updateSnapCache(pid, window_id, snapshot_id, elements, title) {
  const byIdx = new Map()
  for (const el of elements) byIdx.set(el.element_index, el)
  _snapCache = { pid, window_id, snapshot_id, title: title ?? null, elements, elementsByIndex: byIdx }
  _lastElements = elements
}
function _getCachedElement(n) {
  if (_snapCache && _snapCache.elementsByIndex.has(n)) return { el: _snapCache.elementsByIndex.get(n), cache: _snapCache }
  // fallback scan _lastElements
  for (const el of _lastElements) if (el.element_index === n) return { el, cache: _snapCache }
  return null
}
// element_index is a PER-SNAPSHOT driver id, so a missing/stale node-id is much
// easier to reason about when the failure names the snapshot it was checked
// against (cheap: identity of the single cache we hold).
/** Re-check the cached snapshot's window before acting on it.
 *
 * element_index is a per-snapshot driver id: if the window closed, moved or the UI
 * re-rendered, the same index can address a different element (a cached "Delete"
 * became "Submit"). list_windows is one cheap driver round-trip; a mismatch clears
 * the cache and fails closed instead of clicking something unintended.
 */
async function _assertSnapshotFresh(cache) {
  if (!cache) return { ok: false, message: 'no cached snapshot' }
  let lw
  try {
    lw = await mcpCallTool('list_windows', {}, 10000)
  } catch (e) {
    // Cannot verify (driver hiccup): refuse rather than act blind.
    return { ok: false, message: 'cannot verify the window is unchanged (' + (e && e.message ? e.message : e) + ') — re-observe with ax_overview/ax_tree' }
  }
  const lwErr = listWindowsError(lw)
  if (lwErr) {
    // The driver refused (dead session / capture policy): surface its text so
    // the agent can recover instead of blaming the cached window.
    return { ok: false, message: lwErr }
  }
  const wins = parseWindows(lw)
  const still = wins.find((w) => String(w.pid) === String(cache.pid) && String(w.window_id ?? w.id) === String(cache.window_id))
  if (!still) {
    _snapCache = null
    return { ok: false, message: 'the window this snapshot came from is gone — re-observe with ax_overview/ax_tree' }
  }
  const cachedTitle = cache.title == null ? '' : String(cache.title)
  const liveTitle = String(still.title ?? still.name ?? '')
  if (cachedTitle && liveTitle && cachedTitle !== liveTitle) {
    _snapCache = null
    return { ok: false, message: 'the window title changed ("' + cachedTitle + '" -> "' + liveTitle + '") — re-observe with ax_overview/ax_tree' }
  }
  return { ok: true, liveTitle }
}

function _snapIdentity() {
  if (!_snapCache) return '(no cached snapshot yet)'
  return '(cached pid=' + _snapCache.pid + ' window=' + _snapCache.window_id + ' snapshot=' + (_snapCache.snapshot_id ?? '?') + ')'
}
function resolveElementNum(nid) {
  if (nid == null) return null
  const s = String(nid).trim()
  const m = s.match(/\d+/)
  if (m) return parseInt(m[0], 10)
  return null
}

// ── ax text renderers ─────────────────────────────────────────────────────
// element_index is a PER-SNAPSHOT driver id, so every rendered line keeps it:
// ax_click / ax_type / ax_subtree address nodes by it after a snapshot. The
// default form is deliberately SHALLOW (depth + row caps) because a full tree
// can be tens of thousands of tokens — callers drill with ax_subtree, or ask
// for everything with depth=0 / max-rows=0. Coordinates are dropped unless
// opts.coords, since element_index is what the actions consume.
const AX_DEFAULT_DEPTH = 3
const AX_DEFAULT_MAX_ROWS = 200

function _normLabel(el) {
  return (el.label ?? el.name ?? '').toString().slice(0, 80).replace(/\s+/g, ' ').trim()
}
function _coords(el) {
  const b = el.frame || el.bounds || {}
  const x = b.x ?? b.left ?? 0, y = b.y ?? b.top ?? 0
  const w = b.w ?? b.width ?? 0, h = b.h ?? b.height ?? 0
  return `(${x},${y} ${w}x${h})`
}
// An explicit 0 means "no cap"; negative, empty and non-numeric fall back to dflt
// (negative used to mean unlimited, which silently disabled the output bound).
function _cap(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  if (n === 0) return Infinity
  if (n < 0) return dflt
  return n
}
function _childrenByParent(elements) {
  const kids = new Map()
  for (const el of elements) {
    const k = el.parent_index ?? null
    if (!kids.has(k)) kids.set(k, [])
    kids.get(k).push(el)
  }
  return kids
}
function _axLine(el, level, opts) {
  const o = opts || {}
  const indent = '  '.repeat(Math.max(0, level || 0))
  const label = _normLabel(el)
  let s = `${indent}#${el.element_index} [${(el.role || 'pane')}] ${label || '(no name)'}`
  if (o.childCount != null) s += ` (${o.childCount} child${o.childCount === 1 ? '' : 'ren'})`
  if (o.coords) s += ' ' + _coords(el)
  return s
}
function _collapseNote(total, shown) {
  const omitted = Math.max(0, total - shown)
  return '… ' + total + ' elements, showing ' + shown + ', ' + omitted + ' collapsed; drill with ax_subtree node-id=<element_index>, or raise depth / max-rows (0 = no cap).'
}
// Plain full/shallow tree (tree + ax_tree): depth for indent, no child counts.
function _renderTree(elements, opts) {
  const o = opts || {}
  const maxDepth = _cap(o.depth, AX_DEFAULT_DEPTH)
  const maxRows = _cap(o.maxRows, AX_DEFAULT_MAX_ROWS)
  const withCoords = !!o.coords
  const lines = []
  let shown = 0
  for (const el of elements) {
    if ((el.depth || 0) > maxDepth || shown >= maxRows) continue
    lines.push(_axLine(el, el.depth || 0, { coords: withCoords }))
    shown++
  }
  return { lines, total: elements.length, shown, omitted: Math.max(0, elements.length - shown) }
}
// Shallow overview (ax_overview): same skeleton, plus a direct-child count per
// line so a reader can size a collapsed subtree before drilling into it.
function _renderOverview(elements, opts) {
  const o = opts || {}
  const maxDepth = _cap(o.depth, AX_DEFAULT_DEPTH)
  const maxRows = _cap(o.maxRows, AX_DEFAULT_MAX_ROWS)
  const withCoords = !!o.coords
  const kids = _childrenByParent(elements)
  const lines = []
  let shown = 0
  for (const el of elements) {
    if ((el.depth || 0) > maxDepth || shown >= maxRows) continue
    lines.push(_axLine(el, el.depth || 0, { childCount: (kids.get(el.element_index) || []).length, coords: withCoords }))
    shown++
  }
  return { lines, total: elements.length, shown, omitted: Math.max(0, elements.length - shown) }
}
// Drill-down (ax_subtree): root line + descendants walked by parent_index, with
// depth measured RELATIVE to the drilled node so the text reads as a subtree.
function _renderSubtree(elements, rootEl, opts) {
  const o = opts || {}
  const maxDepth = _cap(o.depth, Infinity)
  const maxRows = _cap(o.maxRows, AX_DEFAULT_MAX_ROWS)
  const withCoords = !!o.coords
  const kids = _childrenByParent(elements)
  const count = (i) => (kids.get(i) || []).length
  const lines = [_axLine(rootEl, 0, { childCount: count(rootEl.element_index), coords: withCoords })]
  let total = 0, shown = 0
  // Iterative walk with an explicit stack: a deep or malformed tree must not blow
  // the JS stack (30k-node chain used to throw RangeError), and the row budget
  // must stop the walk instead of only hiding lines after full traversal.
  const HARD_DEPTH = 64
  const stack = []
  for (const c of (kids.get(rootEl.element_index) || []).slice().reverse()) stack.push([c, 1])
  while (stack.length) {
    const [c, level] = stack.pop()
    total++
    if (level <= maxDepth && shown < maxRows) {
      lines.push(_axLine(c, level, { childCount: count(c.element_index), coords: withCoords }))
      shown++
    }
    if (level >= HARD_DEPTH || level >= maxDepth + 1) continue
    const children = kids.get(c.element_index) || []
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], level + 1])
  }
  return { lines, total, shown, omitted: Math.max(0, total - shown) }
}

// Build text tree from elements + optional tree_markdown fallback
function buildTreeText(elements, treeMarkdown, opts) {
  if (elements && elements.length) {
    // elements already have depth/parent_index in raw; use depth for indent
    const r = _renderTree(elements, opts)
    return r.lines.join('\n') + '\n' + _collapseNote(r.total, r.shown)
  }
  if (treeMarkdown && typeof treeMarkdown === 'string') return treeMarkdown
  return '(empty)'
}

// Parse elements from get_window_state structuredContent
function parseAndNormalizeElements(sc) {
  if (!sc || !Array.isArray(sc.elements)) return []
  // raw elements already in cua format: {element_index, role, label, frame:{x,y,w,h}, depth, parent_index, ...}
  return sc.elements
}

function buildTextFromElements(elements) { return buildTreeText(elements, null) }

// Resolve target window: returns {pid, window_id, error}
async function resolveTarget(args) {
  let lwError = null
  // 1) explicit window_id
  const widArg = args.window_id ?? args.windowId ?? args.window_id_arg
  if (widArg != null && String(widArg).trim() !== '') {
    const n = parseInt(String(widArg), 10)
    if (!Number.isNaN(n)) {
      // need pid: try from cache if pid matches cached window, else lookup
      if (_snapCache && _snapCache.window_id === n) return { pid: _snapCache.pid, window_id: n, snapshot_id: _snapCache.snapshot_id }
      // lookup pid via list_windows
      try {
        const lw = await mcpCallTool('list_windows', {}, 10000)
        lwError = listWindowsError(lw)
        const wins = parseWindows(lw)
        const hit = wins.find(w => (w.window_id ?? w.id) === n)
        if (hit && hit.pid) return { pid: hit.pid, window_id: n }
      } catch {}
      // wid without pid not usable for most tools; return wid only
      return { pid: null, window_id: n, error: lwError }
    }
  }
  // 2) node-id -> cache
  const nid = args['node-id'] ?? args.nodeId ?? args.id
  if (nid != null && String(nid).trim() !== '') {
    const num = resolveElementNum(nid)
    if (num != null && _snapCache) {
      return { pid: _snapCache.pid, window_id: _snapCache.window_id, snapshot_id: _snapCache.snapshot_id, element_index: num }
    }
  }
  // 3) title filter
  const title = args.title
  if (title != null && String(title).trim() !== '') {
    try {
      const lw = await mcpCallTool('list_windows', {}, 10000)
      lwError = listWindowsError(lw)
      const wins = parseWindows(lw)
      const filtered = wins.filter(w => {
        const t = (w.title ?? w.name ?? '').toString()
        const partial = args.partial !== false
        if (partial) return t.toLowerCase().includes(String(title).toLowerCase())
        return t === String(title)
      })
      if (filtered.length) {
        const w0 = filtered[0]
        return { pid: w0.pid, window_id: w0.window_id ?? w0.id ?? w0.handle }
      }
    } catch {}
  }
  // 4) first visible window
  try {
    const lw = await mcpCallTool('list_windows', {}, 10000)
    lwError = listWindowsError(lw)
    const wins = parseWindows(lw)
    const visible = wins.filter(w => w.is_on_screen !== false && !w.minimized)
    const pick = (visible.length ? visible : wins)[0]
    if (pick) return { pid: pick.pid, window_id: pick.window_id ?? pick.id ?? pick.handle }
  } catch {}
  return { pid: null, window_id: null, error: lwError }
}

// ── Pointer bounds guard ──────────────────────────────────────────────────
// move/drag used to forward whatever x/y the model produced straight to the
// driver. An out-of-box point is not rejected by the driver — it simply never
// answers, so the tool loop sat on the transport timeout and the user saw the
// raw error `mcp timeout: tools/call` about 30 s later (measured on macOS with
// `{x:-99999,y:-99999}` while a screenshot of the same box returned
// 2880x1800 in 0.4 s). Refusing the point against the real display box BEFORE
// the call turns that hang into an immediate, actionable message.
//
// The box is learned from any driver read that already reports dimensions
// (screenshot / tree / som) and is cached for the rest of the session, so the
// common screenshot-then-move flow costs no extra round trip.
const COORD_CEILING = 32767
let _displayBounds = null

// The driver reports the captured surface size under a couple of names
// depending on the tool; accept every spelling it is known to use.
function boundsFromState(res) {
  const sc = res && res.structuredContent ? res.structuredContent : {}
  const w = sc.screenshot_width ?? sc.screen_width ?? null
  const h = sc.screenshot_height ?? sc.screen_height ?? null
  return typeof w === 'number' && w > 0 && typeof h === 'number' && h > 0 ? { w, h } : null
}

function rememberBounds(sc) {
  const b = boundsFromState(sc ? { structuredContent: sc } : null)
  if (b) _displayBounds = b
  return b
}

// Resolve the display box. Cached after the first successful read; otherwise
// one short round trip. A failed read is not fatal — the caller degrades to the
// coordinate ceiling rather than blocking the turn.
async function resolveDisplayBounds() {
  if (_displayBounds) return _displayBounds
  try {
    const res = await mcpCallTool('get_desktop_state', {}, 6000)
    const b = boundsFromState(res)
    if (b) _displayBounds = b
    return b
  } catch {
    return null
  }
}

// `label` names the endpoint for drag ('from' / 'to') and is empty for a
// single-point move, so a move reads exactly `x must be within 0..W, y within
// 0..H` while a drag says which endpoint was wrong.
function boundsMessage(kind, p, w, h) {
  const where = p.label ? p.label + ': ' : ''
  return kind + ' rejected: ' + where + 'x must be within 0..' + w + ', y within 0..' + h + ' (got ' + p.x + ', ' + p.y + ')'
}

// Pure rejection for points that cannot be valid on ANY display. Runs before
// any I/O so an obviously impossible coordinate is refused in well under a
// millisecond even on the very first call of a session.
function rejectImpossiblePoint(kind, p) {
  const { x, y } = p
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, message: kind + ' requires finite numbers for x/y (got ' + String(x) + ', ' + String(y) + ')' }
  }
  if (x < 0 || x >= COORD_CEILING || y < 0 || y >= COORD_CEILING) {
    return { ok: false, message: boundsMessage(kind, p, COORD_CEILING, COORD_CEILING) + ' — read action=screenshot to learn the real display size.' }
  }
  return null
}

// Reject a point outside the display box. `bounds` may be null (driver never
// reported a size) — the ceiling verdict above is then the final answer.
function rejectOutsideBounds(kind, p, bounds) {
  if (!bounds) return null
  const { x, y } = p
  if (x < 0 || x >= bounds.w || y < 0 || y >= bounds.h) return { ok: false, message: boundsMessage(kind, p, bounds.w, bounds.h) }
  return null
}

// Full guard for a pointer action. `points` is a list of {label, x, y} so drag
// can check both endpoints and name the offending one.
//
// Order matters. With the box already cached (the usual case — a screenshot
// precedes most pointer work) the verdict is the REAL display box and still
// costs no I/O. Before the box is known, the coordinate ceiling is applied
// first: that keeps the very first call of a session fast and only spends the
// one-time bounds read on points that are plausible enough to matter.
async function guardPointerPoints(kind, points) {
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return rejectImpossiblePoint(kind, p)
  }
  if (_displayBounds) {
    for (const p of points) {
      const bad = rejectOutsideBounds(kind, p, _displayBounds)
      if (bad) return bad
    }
    return null
  }
  for (const p of points) {
    const bad = rejectImpossiblePoint(kind, p)
    if (bad) return bad
  }
  const bounds = await resolveDisplayBounds()
  if (!bounds) return null
  for (const p of points) {
    const bad = rejectOutsideBounds(kind, p, bounds)
    if (bad) return bad
  }
  return null
}

// Helpers for parsing result message
function pickResultMessage(res) {
  if (!res) return ''
  if (res.structuredContent && typeof res.structuredContent.message === 'string') return res.structuredContent.message
  const { texts } = extractContent(res)
  return texts.join('\n')
}

// ── 8. Dispatcher (17 actions → cua tools) ────────────────────────────────

const KNOWN_ACTIONS = new Set([
  'screenshot', 'tree', 'som', 'click', 'double_click', 'right_click', 'move',
  'type', 'keys', 'scroll', 'drag', 'wait', 'find_window', 'list_windows', 'ax_tree', 'ax_click', 'ax_type',
  'ax_overview', 'ax_subtree', 'start_session',
])

const ACCESSIBILITY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
const SCREEN_RECORDING_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
let tccGrantOpenedAt = 0

function isTccDenial(msg) {
  const s = String(msg || '')
  return /declined TCC|user declined TCC|TCC|ScreenCaptureKit|No shareable content|Background input refused|off_space_or_ax_unresolved|own authorization process/i.test(s)
}

function openMacPrivacySettings() {
  if (process.platform !== 'darwin') return false
  try {
    spawn('/usr/bin/open', [SCREEN_RECORDING_SETTINGS_URL], { detached: true, stdio: 'ignore' }).unref()
    spawn('/usr/bin/open', [ACCESSIBILITY_SETTINGS_URL], { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

// LaunchServices argv for CuaDriver.app. `permissions grant` hardcodes
// /Applications/CuaDriver.app and misses the Fatiao-installed copy under
// ~/Library/Application Support/Fatiao/bin. `open -a <bundle>` attributes TCC
// to com.trycua.driver so the OS dialog reads «Cua Driver would like to …».
export function cuaDriverOpenArgs(bundlePath) {
  if (!bundlePath) return null
  return ['-n', '-a', bundlePath, '--args', 'serve']
}

function launchCuaDriverViaOpen(bundlePath) {
  const args = cuaDriverOpenArgs(bundlePath)
  if (!args) return false
  try {
    spawn('/usr/bin/open', args, { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

function ensureCuaDriverAppLaunched() {
  if (process.platform !== 'darwin') return false
  const now = Date.now()
  if (tccGrantOpenedAt && now - tccGrantOpenedAt < 15000) return false
  const bundle = findDriverBundle()
  if (!bundle) return false
  tccGrantOpenedAt = now
  return launchCuaDriverViaOpen(bundle)
}

function requestOsPermissionDialogs() {
  if (process.platform !== 'darwin') return false
  if (ensureCuaDriverAppLaunched()) return true
  if (tccGrantOpenedAt) return true
  return openMacPrivacySettings()
}

function withTccGrantHint(msg) {
  if (!isTccDenial(msg) || process.platform !== 'darwin') return msg
  const opened = requestOsPermissionDialogs()
  const grant =
    'A macOS dialog for «Cua Driver» should appear (Accessibility and Screen Recording). Click Allow on those dialogs — do not click them with this tool. If no dialog appears, enable both for «Cua Driver» in System Settings → Privacy & Security, then retry.'
  return String(msg) + (opened ? ' Permission prompt launched. ' : ' ') + grant
}

async function dispatcher(args) {
  const out = await dispatcherInner(args)
  if (out && out.ok === false && out.message) out.message = withTccGrantHint(out.message)
  return out
}

async function dispatcherInner(args) {
  const action = args?.action
  if (!action || typeof action !== 'string') return { ok: false, message: 'action is required' }

  if (action === 'wait') {
    const ms = typeof args.ms === 'number' ? args.ms : (typeof args.amount === 'number' ? args.amount : 1000)
    await new Promise(r => setTimeout(r, Math.max(0, ms | 0)))
    return { ok: true, value: { waited: ms } }
  }

  if (!driverSupported(process.platform)) return { ok: false, message: driverUnsupportedMessage(process.platform) }

  const guard = checkActionGuardrails(args)
  if (guard) return guard

  {
    const st = driverState
    if (st === 'error') return { ok: false, message: driverStateMsg || driverNotFoundMessage() }
    if (st === 'downloading' || st === 'extracting') return { ok: false, message: 'cua-driver preparing (' + driverPct + '%): retry shortly' }
    const drv0 = resolveDriverPath()
    if (!drv0) {
      if (driverDownloadBlocked()) {
        _setState('error', driverNotFoundMessage('auto-download disabled (FATIAO_CUA_DRIVER_SKIP_DOWNLOAD=1).'))
        return { ok: false, message: driverStateMsg }
      }
      if (!driverDownloadPromise) {
        ensureDriverReady().catch(() => {})
        if (driverState === 'idle') _setState('probing', '', 0)
      }
      return { ok: false, message: 'cua-driver preparing (' + driverPct + '%): retry shortly' }
    }
  }

  try {
    // ── start_session → revive the transport's implicit session (recovery verb) ──
    if (action === 'start_session') {
      try {
        // No public label: labels are transport-scoped and cannot be revived
        // from a fresh transport lease. Omitted `session` targets the implicit
        // session every ordinary action uses.
        const res = await mcpCallTool('start_session', {}, 15000, { noRevive: true })
        if (res?.isError) {
          const { texts } = extractContent(res)
          return { ok: false, message: texts.join('\n') || 'start_session failed' }
        }
        return { ok: true, value: { revived: true } }
      } catch (e) {
        return { ok: false, message: e && e.message ? e.message : String(e) }
      }
    }

    // ── screenshot → get_desktop_state ──
    if (action === 'screenshot') {
      const res = await mcpCallTool('get_desktop_state', {}, 60000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'get_desktop_state failed' }
      }
      const { images } = extractContent(res)
      if (!images.length) return { ok: false, message: 'screenshot: no image from driver' }
      const sc = res.structuredContent || {}
      const p = writeBase64Image(images[0].data, 'png', 'screen')
      // Cache the display box for the pointer guard: the model almost always
      // takes a screenshot before it moves or drags, so this read is free.
      const b = rememberBounds(sc)
      const w = sc.screenshot_width ?? sc.screen_width ?? (b ? b.w : null)
      const h = sc.screenshot_height ?? sc.screen_height ?? (b ? b.h : null)
      return { ok: true, value: { path: p, width: w, height: h, source: 'desktop' } }
    }

    // ── tree / ax_tree / ax_overview → list_windows -> get_window_state ──
    if (action === 'tree' || action === 'ax_tree' || action === 'ax_overview') {
      const isAx = action !== 'tree'
      const isOverview = action === 'ax_overview'
      // resolve target window
      let pid, window_id
      const titleArg = args.title
      if (titleArg != null && String(titleArg).trim() !== '') {
        try {
          const lw = await mcpCallTool('list_windows', {}, 10000)
          const lwErr = listWindowsError(lw)
          if (lwErr) return { ok: false, message: lwErr }
          let wins = parseWindows(lw)
          const partial = args.partial !== false
          wins = wins.filter(w => {
            const t = (w.title ?? w.name ?? '').toString()
            if (partial) return t.toLowerCase().includes(String(titleArg).toLowerCase())
            return t === String(titleArg)
          })
          if (wins.length) { pid = wins[0].pid; window_id = wins[0].window_id ?? wins[0].id }
          else { return { ok: false, message: 'no window matching title: ' + titleArg } }
        } catch (e) { return { ok: false, message: e && e.message ? e.message : String(e) } }
      } else {
        try {
          const lw = await mcpCallTool('list_windows', {}, 10000)
          const lwErr = listWindowsError(lw)
          if (lwErr) return { ok: false, message: lwErr }
          let wins = parseWindows(lw)
          wins = wins.filter(w => !String(w.title||'').includes('Cua.AgentCursorOverlay'))
          const visible = wins.filter(w => w.is_on_screen !== false && !w.minimized)
          const pick = (visible.length ? visible : wins)[0]
          if (!pick) return { ok: false, message: 'no windows found' }
          pid = pick.pid; window_id = pick.window_id ?? pick.id
        } catch (e) { return { ok: false, message: e && e.message ? e.message : String(e) } }
      }
      if (!pid || !window_id) return { ok: false, message: 'cannot resolve target window (pid/window_id missing)' }
      const gArgs = { pid, window_id }
      // ax_* lines carry no coordinates, so the screenshot is dead weight; only
      // plain `tree` keeps the image (its callers may want pixels).
      if (isAx) gArgs.include_screenshot = false
      const res = await mcpCallTool('get_window_state', gArgs, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'get_window_state failed' }
      }
      const sc = res.structuredContent || {}
      rememberBounds(sc)
      const els = Array.isArray(sc.elements) ? sc.elements : []
      // Always cache the FULL snapshot: ax_click / ax_type / ax_subtree address
      // nodes by element_index even when this render is shallow.
      _updateSnapCache(pid, window_id, sc.snapshot_id || null, els, sc.title ?? null)
      // Legacy `tree` keeps its old shape (all rows, coordinates included) so existing
      // callers do not silently lose their view; the bounded default belongs to
      // ax_tree / ax_overview, which are the documented compact path.
      const legacyTree = action === 'tree'
      const opts = {
        depth: args.depth ?? args['max-depth'] ?? args.maxDepth ?? (legacyTree ? 0 : undefined),
        maxRows: args['max-rows'] ?? args.maxRows ?? args.rows ?? (legacyTree ? 0 : undefined),
        coords: args.coords === true || (legacyTree && args.coords !== false),
      }
      const rendered = isOverview ? _renderOverview(els, opts) : _renderTree(els, opts)
      let text = isOverview
        ? rendered.lines.join('\n')
        : buildTreeText(els, sc.tree_markdown, opts)
      if (isOverview) {
        const rootEl = els.find(el => (el.depth || 0) === 0) || els[0]
        const title = (sc.window_title ?? sc.title ?? titleArg ?? _normLabel(rootEl || {})).toString().trim() || ('window ' + window_id)
        text += (text ? '\n' : '') + title + ': ' + rendered.total + ' elements, showing ' + rendered.shown +
          ', ' + rendered.omitted + ' collapsed; drill with ax_subtree node-id=<element_index>'
      }
      const count = els.length
      // optional image save for tree (non-ax)
      let savedPath = null, w = sc.screenshot_width ?? null, h = sc.screenshot_height ?? null
      if (!isAx) {
        const { images } = extractContent(res)
        if (images.length) {
          savedPath = writeBase64Image(images[0].data, 'png', 'tree')
          w = sc.screenshot_width ?? w; h = sc.screenshot_height ?? h
        }
      }
      // NOTE: do not echo the full element list in the model-facing value —
      // the shallow render exists to keep the tree out of the context window.
      const val = { text, count, shown: rendered.shown, collapsed: rendered.omitted, window_id, pid, snapshot_id: sc.snapshot_id || null }
      if (savedPath) { val.path = savedPath; val.width = w; val.height = h }
      return { ok: true, value: val }
    }

    // ── ax_subtree → drill into one node of the cached snapshot ──
    if (action === 'ax_subtree') {
      const nid = args['node-id'] ?? args.nodeId ?? args.id
      if (nid == null || String(nid).trim() === '') return { ok: false, message: 'node-id is required (call ax_overview/ax_tree first)' }
      const n = resolveElementNum(nid)
      if (n == null) return { ok: false, message: 'invalid node-id' }
      if (!_snapCache || !_snapCache.elements.length) return { ok: false, message: 'no cached tree for element_index ' + n + ' — call ax_tree/tree first ' + _snapIdentity() }
      const hit = _getCachedElement(n)
      if (!hit) return { ok: false, message: 'no cached tree for element_index ' + n + ' — call ax_tree/tree first ' + _snapIdentity() }
      // element_index is per-snapshot: refuse stale ids instead of acting on them
      const stale = await _assertSnapshotFresh(hit.cache)
      if (!stale.ok) return { ok: false, message: stale.message }
      const opts = {
        depth: args.depth ?? args['max-depth'] ?? args.maxDepth,
        maxRows: args['max-rows'] ?? args.maxRows ?? args.rows,
        coords: args.coords === true,
      }
      const rendered = _renderSubtree(_snapCache.elements, hit.el, opts)
      let text = rendered.lines.join('\n')
      if (rendered.omitted > 0) text += '\n' + _collapseNote(rendered.total, rendered.shown)
      return {
        ok: true,
        value: {
          text,
          count: rendered.total + 1,
          shown: rendered.shown + 1,
          collapsed: rendered.omitted,
          node_id: hit.el.element_index,
          role: hit.el.role ?? null,
          window_id: hit.cache.window_id,
          pid: hit.cache.pid,
          snapshot_id: hit.cache.snapshot_id ?? null,
        },
      }
    }

    // ── som → same as tree but must include screenshot ──
    if (action === 'som') {
      let pid, window_id
      const titleArg = args.title
      if (titleArg != null && String(titleArg).trim() !== '') {
        const lw = await mcpCallTool('list_windows', {}, 10000)
        const lwErr = listWindowsError(lw)
        if (lwErr) return { ok: false, message: lwErr }
        let wins = parseWindows(lw)
        const partial = args.partial !== false
        wins = wins.filter(w => {
          const t = (w.title ?? w.name ?? '').toString()
          if (partial) return t.toLowerCase().includes(String(titleArg).toLowerCase())
          return t === String(titleArg)
        })
        if (!wins.length) return { ok: false, message: 'no window matching title: ' + titleArg }
        pid = wins[0].pid; window_id = wins[0].window_id ?? wins[0].id
      } else {
        const lw = await mcpCallTool('list_windows', {}, 10000)
        const lwErr = listWindowsError(lw)
        if (lwErr) return { ok: false, message: lwErr }
        let wins = parseWindows(lw)
        wins = wins.filter(w => !String(w.title||'').includes('Cua.AgentCursorOverlay'))
        const visible = wins.filter(w => w.is_on_screen !== false && !w.minimized)
        const pick = (visible.length ? visible : wins)[0]
        if (!pick) return { ok: false, message: 'no windows found' }
        pid = pick.pid; window_id = pick.window_id ?? pick.id
      }
      if (!pid || !window_id) return { ok: false, message: 'cannot resolve target window' }
      const res = await mcpCallTool('get_window_state', { pid, window_id }, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'get_window_state failed' }
      }
      const sc = res.structuredContent || {}
      const els = Array.isArray(sc.elements) ? sc.elements : []
      _updateSnapCache(pid, window_id, sc.snapshot_id || null, els)
      const { images } = extractContent(res)
      if (!images.length) return { ok: false, message: 'som: no image from driver' }
      const p = writeBase64Image(images[0].data, 'png', 'som')
      rememberBounds(sc)
      return { ok: true, value: { path: p, width: sc.screenshot_width ?? null, height: sc.screenshot_height ?? null, count: els.length, elements: els } }
    }

    // ── click / double_click / right_click ──
    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      const nid = args['node-id'] ?? args.nodeId ?? args.id
      const hasNid = nid != null && String(nid).trim() !== ''
      const x = args.x, y = args.y
      const hasCoord = typeof x === 'number' && typeof y === 'number'
      if (!hasNid && !hasCoord) return { ok: false, message: 'click requires node-id or x/y' }
      let pid, window_id, snapshot_id
      let element_index = null
      let element_token = null
      if (hasNid) {
        const n = resolveElementNum(nid)
        if (n == null) return { ok: false, message: 'invalid node-id' }
        const hit = _getCachedElement(n)
        if (!hit) return { ok: false, message: 'no cached tree for element_index ' + n + ' — call ax_tree/tree first ' + _snapIdentity() }
        pid = hit.cache.pid; window_id = hit.cache.window_id; snapshot_id = hit.cache.snapshot_id
        element_index = n
        if (hit.el && hit.el.element_token) element_token = hit.el.element_token
      } else {
        // coord path: resolve pid/window_id via resolveTarget
        const t = await resolveTarget(args)
        pid = t.pid; window_id = t.window_id; snapshot_id = t.snapshot_id || null
        if (t.error) return { ok: false, message: t.error }
        if (!pid || !window_id) {
          // try snapCache
          if (_snapCache) { pid = _snapCache.pid; window_id = _snapCache.window_id; snapshot_id = _snapCache.snapshot_id }
        }
        if (!pid || !window_id) return { ok: false, message: 'cannot resolve target window for click' }
      }
      const cuaArgs = { pid, window_id }
      if (snapshot_id) cuaArgs.snapshot_id = snapshot_id
      if (element_token) cuaArgs.element_token = element_token
      else if (element_index != null) cuaArgs.element_index = element_index
      if (hasCoord && !hasNid) { cuaArgs.x = x; cuaArgs.y = y }
      else if (hasCoord && hasNid) { /* element_index takes precedence, ignore x/y */ }
      if (action === 'right_click') cuaArgs.button = 'right'
      if (action === 'double_click') cuaArgs.count = 2
      // choose single click tool; double via count
      const res = await mcpCallTool('click', cuaArgs, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'click failed' }
      }
      const msg = pickResultMessage(res)
      const sc = res.structuredContent || {}
      return { ok: true, value: { ok: true, message: msg || 'click ok', effect: action, path: sc.screenshot_file_path ?? null } }
    }

    // ── ax_click (must have node-id) ──
    if (action === 'ax_click') {
      const nid = args['node-id'] ?? args.nodeId ?? args.id
      if (nid == null || String(nid).trim() === '') return { ok: false, message: 'node-id is required (call ax_tree first)' }
      const n = resolveElementNum(nid)
      if (n == null) return { ok: false, message: 'invalid node-id' }
      const hit = _getCachedElement(n)
      if (!hit) return { ok: false, message: 'no cached tree for element_index ' + n + ' — call ax_tree/tree first ' + _snapIdentity() }
      // element_index is per-snapshot: refuse stale ids instead of acting on them
      const stale = await _assertSnapshotFresh(hit.cache)
      if (!stale.ok) return { ok: false, message: stale.message }
      const pid = hit.cache.pid, window_id = hit.cache.window_id, snapshot_id = hit.cache.snapshot_id
      const cuaArgs = { pid, window_id }
      if (snapshot_id) cuaArgs.snapshot_id = snapshot_id
      if (hit.el && hit.el.element_token) cuaArgs.element_token = hit.el.element_token
      else cuaArgs.element_index = n
      const res = await mcpCallTool('click', cuaArgs, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'click failed' }
      }
      const msg = pickResultMessage(res)
      return { ok: true, value: { ok: true, message: msg || 'ax_click ok' } }
    }

    // ── ax_type ── node-id + text → set_value, fallback click+type_text ──
    if (action === 'ax_type') {
      const nid = args['node-id'] ?? args.nodeId ?? args.id
      const text = args.text
      if (nid == null || String(nid).trim() === '') return { ok: false, message: 'node-id is required' }
      if (typeof text !== 'string') return { ok: false, message: 'text is required' }
      const n = resolveElementNum(nid)
      if (n == null) return { ok: false, message: 'invalid node-id' }
      const hit = _getCachedElement(n)
      if (!hit) return { ok: false, message: 'no cached tree for element_index ' + n + ' — call ax_tree/tree first ' + _snapIdentity() }
      // element_index is per-snapshot: refuse stale ids instead of acting on them
      const stale = await _assertSnapshotFresh(hit.cache)
      if (!stale.ok) return { ok: false, message: stale.message }
      const pid = hit.cache.pid, window_id = hit.cache.window_id, snapshot_id = hit.cache.snapshot_id
      const svArgs = { pid, window_id, value: text }
      if (snapshot_id) svArgs.snapshot_id = snapshot_id
      if (hit.el && hit.el.element_token) svArgs.element_token = hit.el.element_token
      else svArgs.element_index = n
      try {
        const res = await mcpCallTool('set_value', svArgs, 30000)
        if (res?.isError) {
          const { texts } = extractContent(res)
          const msg = texts.join('\n') || ''
          if (/background_unavailable/i.test(msg)) throw new Error(msg)
          // still throw to trigger fallback
          throw new Error(msg || 'set_value failed')
        }
        const msg = pickResultMessage(res)
        return { ok: true, value: { ok: true, message: msg || 'set_value ok' } }
      } catch (e) {
        const emsg = e && e.message ? e.message : String(e)
        // fallback: click + type_text (try even without background_unavailable)
        try {
          const cArgs = { pid, window_id }
          if (snapshot_id) cArgs.snapshot_id = snapshot_id
          if (hit.el && hit.el.element_token) cArgs.element_token = hit.el.element_token
          else cArgs.element_index = n
          const cr = await mcpCallTool('click', cArgs, 30000)
          if (cr?.isError) throw new Error(extractContent(cr).texts.join('\n') || 'click failed')
          await new Promise(r => setTimeout(r, 120))
          const tr = await mcpCallTool('type_text', { pid, window_id, text }, 30000)
          if (tr?.isError) throw new Error(extractContent(tr).texts.join('\n') || 'type_text failed')
          const msg = pickResultMessage(tr)
          return { ok: true, value: { ok: true, message: msg || 'fallback type_text ok', fallback: true } }
        } catch (e2) {
          const m2 = e2 && e2.message ? e2.message : String(e2)
          return { ok: false, message: m2 || emsg } 
        }
      }
    }

    // ── type → type_text {pid, window_id?, text} ──
    if (action === 'type') {
      const text = args.text
      if (typeof text !== 'string') return { ok: false, message: 'text is required' }
      const t = await resolveTarget(args)
      if (t.error) return { ok: false, message: t.error }
      const cuaArgs = { text }
      if (t.pid) cuaArgs.pid = t.pid
      if (t.window_id) cuaArgs.window_id = t.window_id
      const res0 = await mcpCallTool('type_text', cuaArgs, 30000)
      if (res0?.isError) {
        const { texts: t0 } = extractContent(res0)
        const m0 = t0.join('\n') || ''
        // structured downgrade: background delivery refused → foreground retry (driver activates + restores)
        if (/background_unavailable|Background delivery/i.test(m0)) {
          const res1 = await mcpCallTool('type_text', { ...cuaArgs, delivery_mode: 'foreground' }, 30000)
          if (res1?.isError) {
            const { texts: t1 } = extractContent(res1)
            return { ok: false, message: t1.join('\n') || 'type_text failed (foreground)' }
          }
          const m1 = pickResultMessage(res1)
          return { ok: true, value: { ok: true, message: m1 || 'type ok (foreground)', delivery_mode: 'foreground' } }
        }
        return { ok: false, message: m0 || 'type_text failed' }
      }
      const msg = pickResultMessage(res0)
      return { ok: true, value: { ok: true, message: msg || 'type ok' } }
    }

    // ── keys → hotkey (with +) or press_key (single) ──
    if (action === 'keys') {
      const keysStr = args.keys ?? args.text
      if (typeof keysStr !== 'string' || !keysStr) return { ok: false, message: 'keys is required' }
      const t = await resolveTarget(args)
      if (t.error) return { ok: false, message: t.error }
      if (keysStr.includes('+')) {
        const parts = keysStr.split('+').map(s => s.trim()).filter(Boolean)
        const norm = parts.map(s => {
          const low = s.toLowerCase()
          if (low === 'control' || low === 'ctrl') return 'ctrl'
          if (low === 'command' || low === 'cmd' || low === 'meta') return 'cmd'
          if (low === 'option' || low === 'alt') return 'alt'
          return low
        })
        const cuaArgs = { keys: norm }
        if (t.pid) cuaArgs.pid = t.pid
        if (t.window_id) cuaArgs.window_id = t.window_id
        const res = await mcpCallTool('hotkey', cuaArgs, 30000)
        if (res?.isError) {
          const { texts } = extractContent(res)
          return { ok: false, message: texts.join('\n') || 'hotkey failed' }
        }
        const msg = pickResultMessage(res)
        return { ok: true, value: { ok: true, message: msg || 'hotkey ok' } }
      } else {
        // single key -> press_key {key, modifiers?}
        // handle case like "enter" with no modifiers
        const key = keysStr.toLowerCase()
        const cuaArgs = { key }
        if (t.pid) cuaArgs.pid = t.pid
        if (t.window_id) cuaArgs.window_id = t.window_id
        const res = await mcpCallTool('press_key', cuaArgs, 30000)
        if (res?.isError) {
          const { texts } = extractContent(res)
          return { ok: false, message: texts.join('\n') || 'press_key failed' }
        }
        const msg = pickResultMessage(res)
        return { ok: true, value: { ok: true, message: msg || 'press_key ok' } }
      }
    }

    // ── scroll ──
    if (action === 'scroll') {
      const dx = typeof args.dx === 'number' ? args.dx : 0
      const dy = typeof args.dy === 'number' ? args.dy : 0
      const amountArg = typeof args.amount === 'number' ? args.amount : null
      let direction = 'down'
      if (dy !== 0 || dx !== 0) {
        if (Math.abs(dy) > Math.abs(dx)) direction = dy > 0 ? 'down' : 'up'
        else if (dx !== 0) direction = dx > 0 ? 'right' : 'left'
        else direction = dy > 0 ? 'down' : 'up'
      }
      const amount = amountArg != null ? Math.abs(amountArg) : (Math.abs(dx) + Math.abs(dy) || 3)
      const t = await resolveTarget(args)
      if (t.error) return { ok: false, message: t.error }
      const cuaArgs = { direction, amount: Math.max(1, Math.min(50, amount|0)), by: 'line' }
      if (t.pid) cuaArgs.pid = t.pid
      if (t.window_id) cuaArgs.window_id = t.window_id
      const res = await mcpCallTool('scroll', cuaArgs, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'scroll failed' }
      }
      const msg = pickResultMessage(res)
      return { ok: true, value: { ok: true, message: msg || 'scroll ok' } }
    }

    // ── drag ──
    if (action === 'drag') {
      const x = args.x, y = args.y
      if (typeof x !== 'number' || typeof y !== 'number') return { ok: false, message: 'drag requires x/y' }
      const dx = typeof args.dx === 'number' ? args.dx : 0
      const dy = typeof args.dy === 'number' ? args.dy : 0
      // Both endpoints are checked: a valid origin with an out-of-box target
      // hangs the driver exactly like a bad origin would.
      const dragBad = await guardPointerPoints('drag', [
        { label: 'from', x, y },
        { label: 'to', x: x + dx, y: y + dy },
      ])
      if (dragBad) return dragBad
      const t = await resolveTarget(args)
      if (t.error) return { ok: false, message: t.error }
      const cuaArgs = { from_x: x, from_y: y, to_x: x + dx, to_y: y + dy }
      if (t.pid) cuaArgs.pid = t.pid
      if (t.window_id) cuaArgs.window_id = t.window_id
      const res = await mcpCallTool('drag', cuaArgs, 30000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'drag failed' }
      }
      const msg = pickResultMessage(res)
      return { ok: true, value: { ok: true, message: msg || 'drag ok' } }
    }

    // ── move → move_cursor ──
    if (action === 'move') {
      const x = args.x, y = args.y
      if (typeof x !== 'number' || typeof y !== 'number') return { ok: false, message: 'move requires x/y' }
      const moveBad = await guardPointerPoints('move', [{ label: '', x, y }])
      if (moveBad) return moveBad
      const res = await mcpCallTool('move_cursor', { x, y }, 15000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'move_cursor failed' }
      }
      const msg = pickResultMessage(res)
      return { ok: true, value: { ok: true, message: msg || 'move ok' } }
    }

    // ── list_windows ──
    if (action === 'list_windows') {
      const res = await mcpCallTool('list_windows', {}, 15000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'list_windows failed' }
      }
      const wins = parseWindows(res)
      return { ok: true, value: { windows: wins } }
    }

    // ── find_window ──
    if (action === 'find_window') {
      const title = args.title
      if (!title || typeof title !== 'string') return { ok: false, message: 'title is required' }
      const partial = args.partial !== false
      const res = await mcpCallTool('list_windows', {}, 15000)
      if (res?.isError) {
        const { texts } = extractContent(res)
        return { ok: false, message: texts.join('\n') || 'list_windows failed' }
      }
      const wins = parseWindows(res)
      const filtered = wins.filter(w => {
        const t = (w.title ?? w.name ?? '').toString()
        if (partial) return t.toLowerCase().includes(title.toLowerCase())
        return t === title
      })
      return { ok: true, value: { windows: filtered } }
    }

    if (KNOWN_ACTIONS.has(action)) return { ok: false, message: 'action not implemented (slice C)' }
    return { ok: false, message: 'unknown action: ' + action }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    return { ok: false, message: withTccGrantHint(msg) }
  }
}

// ── 9. Registration ───────────────────────────────────────────────────────

export function register(bridge) {
  hostRequire = bridge.require
  bridge.registerTool('use', dispatcher, { description: 'MCP bridge to cua-driver (https://github.com/trycua/cua)' })
}

// ── 10. Selfcheck (per platform, no driver needed) ────────────────────────
// win32: GDI PNG sanity. darwin: assert the driver is launched through the
// CuaDriver.app bundle (or a documented unsigned override), because a bare
// child process has no CFBundleIdentifier and every TCC grant would attribute
// to an unstable path.

export async function runSelfcheck() {
  if (isWin) {
    await ensureLib()
    const { buf, w, h } = captureScreen()
    const png = encodePng(buf, w, h)
    if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) throw new Error('PNG signature mismatch')
    ensureShotsDir()
    const out = join(shotsDir, 'selfcheck.png')
    writeFileSync(out, png)
    const result = { ok: true, platform: 'win32', w, h, bytes: png.length }
    console.log(JSON.stringify(result))
    return result
  }
  if (isMac) {
    const bundle = findDriverBundle()
    const binary = resolveDriverBinary()
    if (!bundle && !binary) {
      const result = { ok: true, platform: 'darwin', skipped: true, reason: 'driver not installed', message: driverNotFoundMessage() }
      console.log(JSON.stringify(result))
      return result
    }
    const sel = driverLaunchSelection({
      platform: 'darwin',
      barePath: binary || null,
      bundleFile: bundle,
      allowUnsigned: allowUnsignedDriver(),
      bundleId: cuaDriverBundleId('darwin'),
      signatureOk: bundle ? verifyDriverBundleSignature(bundle).ok : null,
    })
    if (!sel.ok) {
      // A bare/unsigned driver without the opt-in is the exact failure mode the
      // bundle exists to prevent: surface it instead of silently spawning it.
      throw new Error(sel.code + ': ' + sel.message)
    }
    const result = { ok: true, platform: 'darwin', viaBundle: sel.viaBundle, unsigned: !!sel.unsigned, command: sel.command, bundle }
    console.log(JSON.stringify(result))
    return result
  }
  throw new Error(driverUnsupportedMessage(process.platform))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSelfcheck().catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1) })
}
