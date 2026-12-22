#!/usr/bin/env node
/**
 * tray.selfcheck — run:
 *   node apps/desktop/src/main/tray.selfcheck.mjs
 *
 * Locks the macOS menu-bar (tray) icon contract (Stage 3 / plan task 2.3, audit P15):
 *
 *   (a) `trayIconCandidates()` is platform-explicit: the FIRST candidate on darwin is a
 *       `.png` template (an `.ico` decodes to an EMPTY nativeImage on macOS, which made
 *       setupTray() early-return and left a close-to-tray app reachable only from the Dock);
 *       the FIRST candidate on win32 is still the shipped `build/icon.ico`.
 *   (b) both template PNGs exist on disk under build/ and decode as PNG (magic 89 50 4E 47);
 *   (c) the @2x variant is 32x32 (IHDR width/height; no image dependency).
 *
 * The check also confirms the pixels are monochrome (black shapes, transparent background),
 * which is what lets macOS tint them for light/dark menu bars.
 *
 * tray.ts value-imports electron, which is stubbed here so the pure helpers and
 * setupTray()/setTrayLocale() menu wiring can be exercised without loading Electron.
 */
import { registerHooks } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/src/main
const buildDir = join(here, '..', '..', 'build')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'virtual://stub/electron', shortCircuit: true }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual://stub/electron') {
      return {
        format: 'module',
        source:
          'const stub = { relaunchCalls: 0, releaseLockCalls: 0, lastTray: null };' +
          'globalThis.__trayElectronStub = stub;' +
          'export const app = {' +
          '  getLocale: () => "zh",' +
          '  getAppPath: () => globalThis.__trayAppPath,' +
          '  relaunch: () => { stub.relaunchCalls++ },' +
          '  releaseSingleInstanceLock: () => { stub.releaseLockCalls++ },' +
          '};' +
          'export const Menu = { buildFromTemplate: (template) => template };' +
          'export const Tray = class Tray {' +
          '  constructor(icon) { this.icon = icon; this.contextMenu = null; stub.lastTray = this }' +
          '  setToolTip() {}' +
          '  setContextMenu(menu) { this.contextMenu = menu }' +
          '  on() {}' +
          '  destroy() {}' +
          '};' +
          'export const nativeImage = { createFromPath: () => ({ isEmpty: () => false, setTemplateImage() {} }) };',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── minimal PNG reader (no dependency) ────────────────────────────────────────
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Parse the IHDR + concatenated IDAT of a non-interlaced PNG. */
function readPng(buf) {
  const hasMagic = buf.length >= 8 && PNG_MAGIC.equals(buf.subarray(0, 8))
  let off = 8
  let ihdr = null
  const idat = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      }
    } else if (type === 'IDAT') idat.push(Buffer.from(data))
    else if (type === 'IEND') break
    off += 12 + len
  }
  return { hasMagic, ihdr, idat: Buffer.concat(idat) }
}

/** True when every pixel with alpha > 0 is pure black (R=G=B=0) — template image. */
function isMonochromeBlack(ihdr, raw) {
  const { width, height, colorType } = ihdr
  if (colorType !== 6) return false // expect RGBA
  const stride = width * 4
  let prev = Buffer.alloc(stride) // filter reconstruction, starting row = zeros
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  let off = 0
  for (let y = 0; y < height; y++) {
    const ft = raw[off++]
    const row = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const x = raw[off++]
      const a = i >= 4 ? row[i - 4] : 0
      const b = prev[i]
      const c = i >= 4 ? prev[i - 4] : 0
      let v
      if (ft === 0) v = x
      else if (ft === 1) v = x + a
      else if (ft === 2) v = x + b
      else if (ft === 3) v = x + ((a + b) >> 1)
      else if (ft === 4) v = x + paeth(a, b, c)
      else return false
      row[i] = v & 0xff
    }
    for (let i = 0; i < stride; i += 4) {
      if (row[i + 3] > 0 && (row[i] !== 0 || row[i + 1] !== 0 || row[i + 2] !== 0)) return false
    }
    prev = row
  }
  return true
}

const { trayIconCandidates, buildTrayMenuTemplate, setupTray, setTrayLocale, destroyTray } = await import('./tray.ts')

// ── (a) platform ordering ─────────────────────────────────────────────────────
const RES = '/App/Contents/Resources'
const APP = '/App/Contents/Resources/app.asar'

const darwin = trayIconCandidates('darwin', RES, APP)
const win32 = trayIconCandidates('win32', RES, APP)

check(Array.isArray(darwin) && darwin.length > 0, 'darwin candidates non-empty')
check(
  darwin[0] === join(RES, 'tray/trayTemplate.png'),
  `darwin FIRST candidate is the packaged template PNG (got ${darwin[0]})`,
)
check(darwin[0].endsWith('.png'), 'darwin first candidate is a .png')
check(
  darwin.some((p) => p === join(APP, 'build/trayTemplate.png')),
  'darwin candidates include the dev build/trayTemplate.png fallback',
)
check(
  !darwin[0].endsWith('.ico'),
  'darwin does NOT try an .ico first (an .ico decodes empty on macOS)',
)

check(
  win32[0] === join(APP, 'build/icon.ico'),
  `win32 FIRST candidate is still build/icon.ico (got ${win32[0]})`,
)
check(win32[0].endsWith('.ico'), 'win32 first candidate is a .ico')

// ── (b)+(c) the assets on disk ────────────────────────────────────────────────
const png1 = join(buildDir, 'trayTemplate.png')
const png2 = join(buildDir, 'trayTemplate@2x.png')

check(existsSync(png1), `asset exists: ${png1}`)
check(existsSync(png2), `asset exists: ${png2}`)

if (existsSync(png1) && existsSync(png2)) {
  const a = readPng(readFileSync(png1))
  const b = readPng(readFileSync(png2))

  check(a.hasMagic, 'trayTemplate.png has the PNG magic bytes 89 50 4E 47')
  check(b.hasMagic, 'trayTemplate@2x.png has the PNG magic bytes 89 50 4E 47')

  check(a.ihdr?.width === 16 && a.ihdr?.height === 16, `trayTemplate.png is 16x16 (got ${a.ihdr?.width}x${a.ihdr?.height})`)
  check(b.ihdr?.width === 32 && b.ihdr?.height === 32, `trayTemplate@2x.png is 32x32 (got ${b.ihdr?.width}x${b.ihdr?.height})`)

  check(a.ihdr?.colorType === 6, 'trayTemplate.png is RGBA (colorType 6) so it carries alpha')
  check(b.ihdr?.colorType === 6, 'trayTemplate@2x.png is RGBA (colorType 6) so it carries alpha')

  check(isMonochromeBlack(a.ihdr, inflateSync(a.idat)), 'trayTemplate.png is monochrome black-on-transparent (template)')
  check(isMonochromeBlack(b.ihdr, inflateSync(b.idat)), 'trayTemplate@2x.png is monochrome black-on-transparent (template)')
}

// ── (d) tray menu template + locale switching ────────────────────────────────
const shape = (template) =>
  template.map((item) => (item.type === 'separator' ? 'separator' : item.label))

const zhTemplate = buildTrayMenuTemplate('zh', { show() {}, restart() {}, quit() {} })
const enTemplate = buildTrayMenuTemplate('en-US', { show() {}, restart() {}, quit() {} })
check(
  JSON.stringify(shape(zhTemplate)) === JSON.stringify(['显示主窗', 'separator', '重启', '退出']),
  `zh template order/labels (got ${JSON.stringify(shape(zhTemplate))})`,
)
check(
  JSON.stringify(shape(enTemplate)) === JSON.stringify(['Show', 'separator', 'Restart', 'Quit']),
  `en template order/labels (got ${JSON.stringify(shape(enTemplate))})`,
)

const electronStub = globalThis.__trayElectronStub
let showCalls = 0
let restartCalls = 0
let quitCalls = 0
globalThis.__trayAppPath = join(here, '..', '..')
process.resourcesPath = join(here, '..', '..')
let setupOk = false
const handlers = {
  show: () => { showCalls++ },
  restart: () => { restartCalls++ },
  quit: () => { quitCalls++ },
}
setupOk = setupTray({
  getMainWindow: () => null,
  requestQuit: handlers.quit,
  requestRestart: handlers.restart,
})
check(setupOk, 'setupTray succeeds with stub electron/icon assets')
const getMenu = () => {
  const t = electronStub?.lastTray
  return Array.isArray(t?.contextMenu) ? t.contextMenu : t?.contextMenu?.items ?? []
}
check(
  JSON.stringify(shape(getMenu())) === JSON.stringify(['显示主窗', 'separator', '重启', '退出']),
  `setupTray initial menu is Chinese (got ${JSON.stringify(shape(getMenu()))})`,
)
const menu = getMenu()
menu[2]?.click?.()
menu[3]?.click?.()
check(restartCalls === 1, `clicking Restart invokes requestRestart once (got ${restartCalls})`)
check(quitCalls === 1, `clicking Quit invokes requestQuit once (got ${quitCalls})`)
void showCalls

setTrayLocale('en')
check(
  JSON.stringify(shape(getMenu())) === JSON.stringify(['Show', 'separator', 'Restart', 'Quit']),
  `setTrayLocale('en') rebuilds menu in English (got ${JSON.stringify(shape(getMenu()))})`,
)
setTrayLocale('zh')
check(
  JSON.stringify(shape(getMenu())) === JSON.stringify(['显示主窗', 'separator', '重启', '退出']),
  `setTrayLocale('zh') switches back to Chinese (got ${JSON.stringify(shape(getMenu()))})`,
)
destroyTray()

// ── (e) index.ts source guard: restart ordering ──────────────────────────────
const indexSrc = readFileSync(join(here, 'index.ts'), 'utf8')
const restartIdx = indexSrc.indexOf('requestRestart:')
const restartBlock = restartIdx >= 0 ? indexSrc.slice(restartIdx, restartIdx + 500) : ''
const relaunchPos = restartBlock.indexOf('app.relaunch()')
const releasePos = restartBlock.indexOf('app.releaseSingleInstanceLock()')
const quitPos = restartBlock.indexOf('app.quit()')
check(restartIdx >= 0, 'index.ts wires requestRestart in setupTray')
check(relaunchPos >= 0, 'requestRestart calls app.relaunch()')
check(releasePos >= 0, 'requestRestart calls app.releaseSingleInstanceLock()')
check(
  relaunchPos >= 0 && releasePos > relaunchPos && quitPos > releasePos,
  'requestRestart calls app.relaunch() then releaseSingleInstanceLock() before app.quit()',
)
check(/isRestarting/.test(restartBlock), 'requestRestart guards against double clicks with isRestarting')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
