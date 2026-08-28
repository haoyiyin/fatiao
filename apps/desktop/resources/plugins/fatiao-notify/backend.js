// fatiao-notify/backend.js — pack backend for the systemNotify family (S4).
//
// Plain ESM. Reimplements the host clipboardNotifyTools executor (system.notify)
// so the family layer can overlay pack handlers over host executors. Loaded by
// pluginRuntime.loadPackBackend via pathToFileURL import; the host bridge
// forwards registerTool('system.notify').
//
// Electron APIs go through hostRequire('electron') (already allowlisted) with
// CJS/ESM interop resolved per-call. Packs ship no node_modules of their own, so
// no host module import is needed. No @fatiao/shared error codes are used by the
// system.notify executor (source: clipboardNotifyTools.ts imports none).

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

// ── Registration ──

export function register(bridge) {
  hostRequire = bridge.require
  bridge.registerTool('system.notify', systemNotifyFn)
}
