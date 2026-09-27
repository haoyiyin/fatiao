// Desktop pet. Pure pack, same code on macOS and Windows (x64 and ARM).
// The host only pushes agent state via webContents.send('agent:log'), so we
// wrap that once and peek at the channel. The page cannot call us back, so a
// drag reports itself as a console line prefixed FATIAO_PET.
// ponytail: screenX delta is treated as a DIP, same unit as setPosition. If a
// scaled Windows desktop drags at the wrong speed, divide dx/dy by scaleFactor.

import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createPetState } from './petState.js'
import { LOOKS, lookById } from './looks.js'

let hostRequire = null
let hostBridge = null
let screenApi = null
let petWindow = null
let state = null
let shown = true
let lookId = 'dog'
let sendPatched = false

async function electron() {
  const mod = await hostRequire('electron')
  return mod.default ?? mod
}

async function readCfg() {
  try {
    return (await hostBridge.host.call('getPluginConfig', {})) || {}
  } catch {
    return {}
  }
}

function clamp(x, y, w, h) {
  if (!screenApi) return [x, y]
  const wa = screenApi.getDisplayMatching({ x, y, width: w, height: h }).workArea
  return [
    Math.min(Math.max(x, wa.x), wa.x + wa.width - w),
    Math.min(Math.max(y, wa.y), wa.y + wa.height - h),
  ]
}

function paint() {
  if (!petWindow || petWindow.isDestroyed()) return
  const { mood } = state.get()
  petWindow.webContents.executeJavaScript('window.setPet&&window.setPet(' + JSON.stringify(mood) + ')').catch(() => {})
}

function pushLook() {
  if (!petWindow || petWindow.isDestroyed()) return
  const look = lookById(lookId)
  petWindow.webContents.executeJavaScript('window.setLook&&window.setLook(' + JSON.stringify(look) + ')').catch(() => {})
}

function onLog(event) {
  if (state && state.onLog(event)) paint()
}

function patchSend(webContents) {
  if (sendPatched) return
  const proto = Object.getPrototypeOf(webContents)
  const orig = proto.send
  if (typeof orig !== 'function') return
  proto.send = function patchedSend(channel, ...args) {
    if (channel === 'agent:log') onLog(args[0])
    return orig.call(this, channel, ...args)
  }
  sendPatched = true
}

function onConsole(_e, a, b) {
  const text = typeof a === 'string' ? a : typeof b === 'string' ? b : ''
  if (!text.startsWith('FATIAO_PET ')) return
  let msg
  try { msg = JSON.parse(text.slice('FATIAO_PET '.length)) } catch { return }
  if (!petWindow || petWindow.isDestroyed()) return
  if (msg.t === 'move') {
    const dx = Number(msg.dx)
    const dy = Number(msg.dy)
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
    const bds = petWindow.getBounds()
    const [x, y] = clamp(bds.x + dx, bds.y + dy, bds.width, bds.height)
    petWindow.setPosition(Math.round(x), Math.round(y))
  } else if (msg.t === 'save') {
    const bds = petWindow.getBounds()
    hostBridge.host.call('setPluginConfig', { x: bds.x, y: bds.y }).catch(() => {})
  }
}

async function openPet() {
  if (petWindow && !petWindow.isDestroyed()) {
    pushLook()
    try { petWindow.showInactive() } catch { petWindow.show() }
    return
  }
  const { BrowserWindow, screen } = await electron()
  screenApi = screen
  const sf = screen.getPrimaryDisplay().scaleFactor || 1
  // Constant physical size: DIP shrinks as the scale factor grows.
  const cssW = Math.max(96, Math.round(144 / sf))
  const cssH = cssW
  const cfg = await readCfg()
  const area = screen.getPrimaryDisplay().workArea
  let x = Number(cfg.x)
  let y = Number(cfg.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    x = area.x + area.width - cssW - 16
    y = area.y + area.height - cssH - 16
  }
  ;[x, y] = clamp(x, y, cssW, cssH)
  petWindow = new BrowserWindow({
    width: cssW,
    height: cssH,
    x: Math.round(x),
    y: Math.round(y),
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    // panel: macOS keeps the pet on the desktop after the main window hides.
    // toolbar: same idea on Windows, x64 and ARM both.
    type: process.platform === 'darwin' ? 'panel' : 'toolbar',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  petWindow.setAlwaysOnTop(true, 'floating')
  try { petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch { /* win32 */ }
  patchSend(petWindow.webContents)
  petWindow.webContents.on('console-message', onConsole)
  petWindow.on('closed', () => { petWindow = null })
  const html = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'pet.html')).href
  await petWindow.loadURL(html)
  pushLook()
  paint()
  if (shown) {
    try { petWindow.showInactive() } catch { petWindow.show() }
  }
}

function closePet() {
  state?.stop()
  if (petWindow && !petWindow.isDestroyed()) petWindow.close()
  petWindow = null
}

export function register(bridge) {
  hostRequire = bridge.require
  hostBridge = bridge
  state = createPetState()
  bridge.registerService('getState', async () => {
    const cfg = await readCfg()
    return { looks: LOOKS, look: cfg.look || lookId, shown: cfg.shown !== false }
  })
  bridge.registerService('setLook', async (args) => {
    lookId = lookById(args && args.id).id
    await hostBridge.host.call('setPluginConfig', { look: lookId }).catch(() => {})
    pushLook()
    return { look: lookId }
  })
  bridge.registerService('setShown', async (args) => {
    shown = !(args && args.shown === false)
    await hostBridge.host.call('setPluginConfig', { shown }).catch(() => {})
    if (!shown) {
      if (petWindow && !petWindow.isDestroyed()) petWindow.hide()
      return { shown: false }
    }
    await openPet()
    return { shown: true }
  })
  bridge.onLifecycle(async (event) => {
    if (event.type === 'app-ready' || event.type === 'plugin-enabled') {
      const cfg = await readCfg()
      lookId = lookById(cfg.look).id
      shown = cfg.shown !== false
      if (shown) await openPet().catch((err) => console.error('[desktop-pet] open', err))
    }
    if (event.type === 'before-quit' || event.type === 'plugin-disabled') closePet()
  })
}
