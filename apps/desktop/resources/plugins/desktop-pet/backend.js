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
// The ONE wrapper installed on WebContents.prototype.send (all pet windows share
// the prototype). Kept as a record so the disposer can restore the original.
let sendPatch = null

// FIFO chain: the LAST requested transition wins. A close no longer destroys
// the window a newer open just created while waiting (rapid disable→enable),
// and a later open always runs after an in-flight close.
let opChain = Promise.resolve()

function enqueuePetOp(fn) {
  const run = opChain.then(fn)
  opChain = run.catch(() => {})
  return run
}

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
  if (!state || !petWindow || petWindow.isDestroyed()) return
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

// The host cache-busts backend imports, so a NEW module instance must recognize
// a wrapper left by a previous load: stacking would keep calling the stale
// module's onLog for the process lifetime. The original is stored on the
// wrapper under a cross-instance symbol so a fresh load can unwrap it.
const SEND_ORIG = Symbol.for('fatiao.desktop-pet.sendOrig')

function patchSend(webContents) {
  const proto = Object.getPrototypeOf(webContents)
  if (sendPatch && sendPatch.proto === proto) return
  let orig = proto.send
  if (typeof orig !== 'function') return
  while (orig && orig[SEND_ORIG]) orig = orig[SEND_ORIG]
  const wrapper = function patchedSend(channel, ...args) {
    if (channel === 'agent:log') onLog(args[0])
    return orig.call(this, channel, ...args)
  }
  wrapper[SEND_ORIG] = orig
  proto.send = wrapper
  sendPatch = { proto, orig, wrapper }
}

// Restore only if our wrapper is still installed; someone else's replacement
// must not be clobbered. Idempotent.
function unpatchSend() {
  if (sendPatch && sendPatch.proto.send === sendPatch.wrapper) {
    sendPatch.proto.send = sendPatch.orig
  }
  sendPatch = null
}

// The console handler must follow the LIVE module: on reload a new module
// adopts the existing window, so detach the previous closure (its reference is
// kept on the webContents) before attaching ours.
function attachConsole(wc) {
  if (wc.__fatiaoPetConsole) wc.removeListener('console-message', wc.__fatiaoPetConsole)
  wc.__fatiaoPetConsole = onConsole
  wc.on('console-message', onConsole)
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

// Match only THIS pack's own pet.html. A bare `/pet.html` suffix would adopt or
// destroy an unrelated window that happens to use the same filename.
function petPathKey(p) {
  let n = p.replace(/\\/g, '/').replace('/app.asar.unpacked/', '/app.asar/')
  if (process.platform === 'win32') n = n.toLowerCase()
  return n
}

const PET_HTML_KEY = petPathKey(join(dirname(fileURLToPath(import.meta.url)), 'pet.html'))

function isOwnPetWindow(win) {
  try {
    if (win.isDestroyed()) return false
    const url = new URL(win.webContents.getURL())
    if (url.protocol !== 'file:') return false
    return petPathKey(fileURLToPath(url)) === PET_HTML_KEY
  } catch { return false }
}

function findPetWindows(BrowserWindow) {
  return BrowserWindow.getAllWindows().filter(isOwnPetWindow)
}

async function openPetImpl() {
  const { BrowserWindow, screen } = await electron()
  screenApi = screen
  const existing = findPetWindows(BrowserWindow)
  petWindow = existing[0] || null
  for (const extra of existing.slice(1)) extra.destroy()
  if (petWindow) {
    // Reload adopt: the previous module's disposer restored
    // WebContents.prototype.send, so re-install the wrapper before adopting.
    patchSend(petWindow.webContents)
    attachConsole(petWindow.webContents)
    pushLook()
    try { petWindow.showInactive() } catch { petWindow.show() }
    return
  }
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
  attachConsole(petWindow.webContents)
  petWindow.on('closed', () => { petWindow = null })
  const html = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'pet.html')).href
  await petWindow.loadURL(html)
  pushLook()
  paint()
  if (shown) {
    try { petWindow.showInactive() } catch { petWindow.show() }
  }
}

function openPet() {
  return enqueuePetOp(openPetImpl)
}

async function closePetImpl() {
  try {
    const { BrowserWindow } = await electron()
    for (const win of findPetWindows(BrowserWindow)) win.destroy()
  } catch { /* Electron may already be shutting down */ }
  petWindow = null
}

function closePet() {
  state?.stop()
  return enqueuePetOp(closePetImpl)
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
      await closePet()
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
    if (event.type === 'before-quit' || event.type === 'plugin-disabled') await closePet()
  })
  // Host runs this on disable/reload; without it each load would stack another
  // WebContents.prototype.send wrapper around the previous stale module.
  return function dispose() {
    unpatchSend()
    state?.stop()
    state = null
    petWindow = null
  }
}
