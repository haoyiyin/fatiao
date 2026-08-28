// fatiao-clipboard/backend.js — pack backend for the clipboard family (S4).
//
// Plain ESM. Reimplements the host clipboardNotifyTools executors
// (clipboard.get / clipboard.set) so the family layer can overlay pack handlers
// over host executors. Loaded by pluginRuntime.loadPackBackend via pathToFileURL
// import; the host bridge forwards registerTool('clipboard.get'|'clipboard.set').
//
// Electron APIs go through hostRequire('electron') (already allowlisted) with
// CJS/ESM interop resolved per-call. Packs ship no node_modules of their own, so
// no host module import is needed. No @fatiao/shared error codes are used by the
// clipboard executors (source: clipboardNotifyTools.ts imports none).

// Host require port (S2b). Captured at register() time from bridge.require so
// lib imports resolve from the HOST app root (packaged packs have no node_modules
// of their own). Bare dynamic imports are replaced everywhere below.
let hostRequire = null

const electronMod = async () => {
  const mod = await hostRequire('electron')
  return mod.default ?? mod
}

// ── clipboard.get ──

const clipboardGetFn = async () => {
  const { clipboard } = await electronMod()
  return { ok: true, value: await clipboard.readText() }
}

// ── clipboard.set ──

const clipboardSetFn = async (args) => {
  const { clipboard } = await electronMod()
  try {
    await clipboard.writeText(args.text)
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, message }
  }
}

// ── Registration ──

export function register(bridge) {
  hostRequire = bridge.require
  bridge.registerTool('clipboard.get', clipboardGetFn)
  bridge.registerTool('clipboard.set', clipboardSetFn)
}
