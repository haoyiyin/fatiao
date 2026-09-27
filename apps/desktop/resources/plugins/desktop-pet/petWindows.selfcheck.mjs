import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from './backend.js'

const html = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'pet.html')).href
const live = new Set()
class WebContents extends EventEmitter {
  send() {} // patchSend wraps this prototype method; EventEmitter has none
}
class BrowserWindow extends EventEmitter {
  static getAllWindows() { return [...live] }
  constructor() {
    super()
    this.dead = false
    this.url = ''
    this.webContents = new WebContents()
    this.webContents.getURL = () => this.url
    this.webContents.executeJavaScript = async () => {}
    live.add(this)
  }
  isDestroyed() { return this.dead }
  async loadURL(url) { this.url = url; if (BrowserWindow.loadBarrier) await BrowserWindow.loadBarrier }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  showInactive() {}
  show() {}
  getBounds() { return { x: 0, y: 0, width: 100, height: 100 } }
  destroy() { this.dead = true; live.delete(this); this.emit('closed') }
  close() { this.destroy() }
}
const screen = {
  getPrimaryDisplay: () => ({ scaleFactor: 1, workArea: { x: 0, y: 0, width: 800, height: 600 } }),
  getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
}
const services = new Map()
let lifecycle
const bridge = {
  require: async () => ({ BrowserWindow, screen }),
  host: { call: async (name) => name === 'getPluginConfig' ? {} : { ok: true } },
  registerService: (name, fn) => services.set(name, fn),
  onLifecycle: (fn) => { lifecycle = fn },
}
const orphan = new BrowserWindow()
orphan.url = html
const originalSend = WebContents.prototype.send
const dispose = register(bridge)
await Promise.all([lifecycle({ type: 'plugin-enabled' }), lifecycle({ type: 'app-ready' })])
assert.equal(BrowserWindow.getAllWindows().length, 1, 'orphan reclaimed and concurrent opens share one window')
assert.equal(BrowserWindow.getAllWindows()[0], orphan, 'existing pet window reused')
await lifecycle({ type: 'plugin-disabled' })
assert.equal(BrowserWindow.getAllWindows().length, 0, 'plugin-disabled destroys all pets')
await services.get('setShown')({ shown: true })
assert.equal(BrowserWindow.getAllWindows().length, 1, 'shown creates pet')
await services.get('setShown')({ shown: false })
assert.equal(BrowserWindow.getAllWindows().length, 0, 'setShown(false) destroys pet')

// Discovery is scoped to THIS pack's pet.html: a foreign file: window that
// happens to use the same filename is neither adopted nor destroyed.
const foreign = new BrowserWindow()
foreign.url = pathToFileURL('/tmp/not-this-pack/pet.html').href
await lifecycle({ type: 'plugin-enabled' })
assert.equal(BrowserWindow.getAllWindows().length, 2, 'foreign pet.html not adopted (own window created alongside)')
await lifecycle({ type: 'plugin-disabled' })
assert.equal(BrowserWindow.getAllWindows().length, 1, 'foreign window survives plugin-disabled')
assert.equal(BrowserWindow.getAllWindows()[0], foreign, 'only the foreign window is left')
foreign.destroy()

// Race: close while an open is still loading, then reopen. The close must
// supersede the older open and the later open must leave exactly one window.
{
  let release
  BrowserWindow.loadBarrier = new Promise((r) => { release = r })
  const first = lifecycle({ type: 'plugin-enabled' })
  while (BrowserWindow.getAllWindows().length === 0) await new Promise((r) => setTimeout(r, 0))
  const second = lifecycle({ type: 'plugin-disabled' })
  const third = lifecycle({ type: 'plugin-enabled' })
  release()
  await Promise.all([first, second, third])
  BrowserWindow.loadBarrier = null
  assert.equal(BrowserWindow.getAllWindows().length, 1, 'rapid disable→enable ends with exactly one live window')
  assert.equal(BrowserWindow.getAllWindows()[0].dead, false, 'the surviving window is alive')
}

// Disposer contract: reload/disable must unwrap the prototype patch, else every
// cache-busted backend load stacks another wrapper on the stale module's onLog.
assert.notEqual(WebContents.prototype.send, originalSend, 'backend wraps WebContents.prototype.send while registered')
dispose()
assert.equal(WebContents.prototype.send, originalSend, 'disposer restores the original send')
dispose()
assert.equal(WebContents.prototype.send, originalSend, 'disposer is idempotent')

// Reload adopt: after a cache-busted backend reload the disposer has unwrapped
// send; the fresh module adopts the surviving window and MUST re-wrap it, or the
// pet stops reflecting agent state until the window is recreated.
{
  const windows = BrowserWindow.getAllWindows()
  windows[0].url = html
  const fresh = await import('./backend.js?reload=1')
  const disposeFresh = fresh.register(bridge)
  assert.equal(WebContents.prototype.send, originalSend, 'reload starts from the unwrapped prototype')
  await lifecycle({ type: 'plugin-enabled' })
  assert.equal(live.size, 1, 'reload adopt reuses the surviving window')
  assert.notEqual(WebContents.prototype.send, originalSend, 'reload adopt re-installs the send wrapper')
  disposeFresh()
  assert.equal(WebContents.prototype.send, originalSend, 'fresh disposer unwraps again')
}
console.log('desktop-pet selfcheck: 15 behavior assertions passed')
