// tavern/backend.js — tavern pack entry point. Pure ESM, node builtins only,
// no top-level await, no dependencies. Loaded by the host's
// pluginRuntime.loadPackBackend via pathToFileURL, which calls register(bridge)
// once (and again on every reload).
//
// The pack is a controller + local web tavern:
//   ./library.js   character cards / world books / presets (the store)
//   ./chats.js     conversations under data/chats
//   ./settings.js  web-side settings (model source, persona, params)
//   ./llm.js       'fatiao' (host one-shot port) | 'custom' (OpenAI-compatible)
//   ./server.js    the 127.0.0.1 HTTP server that serves ./web + the JSON API
//
// Two surfaces are exposed:
//   bridge.registerService(name, fn)   the renderer config page reaches these
//                                      with ctx.host.call(name, args)
//   bridge.onLifecycle(fn)             app-ready starts the server when the
//                                      config switch is on; disable/uninstall/
//                                      before-quit stops it; register() also
//                                      returns a disposer that stops it.
//
// Data lives under <dataRoot>/agent/plugins/<slug>/data (the host supplies the
// root through FATIAO_DATA_ROOT or the setDataRoot service). The host-level
// config (enabled / port) lives in this pack's config.json, written by the
// renderer through the generic plugins:setConfig path.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createLibrary } from './library.js'
import { createChatStore } from './chats.js'
import { createSettings } from './settings.js'
import { createTavernServer } from './server.js'
import { readJson, warn, pushLog, listLogs, stamp } from './store.js'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 17893
const MIN_PORT = 1024
const MAX_PORT = 65535

const PACK_DIR = dirname(fileURLToPath(import.meta.url))

let SLUG = 'tavern'
let DATA_ROOT = ''

function clampPort(v) {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return DEFAULT_PORT
  const port = Math.trunc(n)
  if (port < MIN_PORT || port > MAX_PORT) return DEFAULT_PORT
  return port
}

function friendlyListenError(err) {
  const message = err instanceof Error ? err.message : String(err)
  if (/EADDRINUSE/i.test(message)) return '端口被占用了，换一个端口再试'
  if (/EACCES/i.test(message)) return '这个端口被系统保留，换一个端口再试'
  return message
}

export function register(bridge) {
  SLUG = bridge && typeof bridge.slug === 'string' && bridge.slug ? bridge.slug : 'tavern'
  const envRoot = (process.env['FATIAO_DATA_ROOT'] || '').trim()
  if (envRoot) DATA_ROOT = envRoot
  // The worker-seat bridge passes its root as a property and never calls
  // setDataRoot — without this the pack's services would throw in that seat.
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot

  const getDataRoot = () => {
    if (!DATA_ROOT) throw new Error('tavern: dataRoot not initialized')
    return DATA_ROOT
  }
  const getDataDir = () => join(getDataRoot(), 'agent', 'plugins', SLUG, 'data')

  const lib = createLibrary({ getDataDir })
  const chats = createChatStore({ getDataDir })
  const settings = createSettings({ getDataDir })

  const log = (line) => {
    warn(line)
    pushLog(`${stamp()} ${line}`)
  }

  const hostCall = async (name, args) => {
    if (!bridge || !bridge.host || typeof bridge.host.call !== 'function') {
      throw new Error('host.call unavailable')
    }
    return bridge.host.call(name, args)
  }

  const web = createTavernServer({ lib, chats, settings, hostCall, packDir: PACK_DIR, log })

  let lastError = ''
  let startedAt = 0
  let lastGoodPort = 0

  /** Host-level config from this pack's config.json (tolerant, with defaults). */
  function readHostConfig() {
    const r = readJson(join(PACK_DIR, 'config.json'), null)
    const raw = r.value && typeof r.value === 'object' && !Array.isArray(r.value) ? r.value : {}
    // Default OFF: nothing listens until the user turns the switch on (the
    // fresh-install behaviour the docs describe).
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      warn(`tavern: config 'enabled' is not a boolean (${JSON.stringify(raw.enabled)}) — treating it as ${raw.enabled === true}`)
    }
    const enabled = raw.enabled === true
    const port = clampPort(raw.port)
    if (raw.port !== undefined && raw.port !== null && port !== raw.port) {
      warn(`tavern: config port ${JSON.stringify(raw.port)} is not usable — using ${port}`)
    }
    return { enabled, port }
  }

  function status() {
    const cfg = readHostConfig()
    const s = web.status()
    let stats = null
    try {
      stats = { ...lib.stats(), chats: chats.count() }
    } catch {
      stats = null
    }
    return {
      slug: SLUG,
      enabled: cfg.enabled,
      port: cfg.port,
      running: s.running,
      url: s.running ? `http://${HOST}:${s.port}` : '',
      requests: s.requests,
      error: lastError,
      startedAt,
      stats,
      logs: listLogs().slice(-12),
    }
  }

  async function stop() {
    await web.close()
    startedAt = 0
  }

  /** Apply config.json: start when enabled, stop when disabled; idempotent. */
  async function sync() {
    const cfg = readHostConfig()
    const s = web.status()
    const previousPort = s.running ? s.port : lastGoodPort
    if (!cfg.enabled) {
      if (s.running) {
        await stop()
        log('server stopped (disabled)')
      }
      lastError = ''
      lastGoodPort = 0
      return status()
    }
    if (s.running && s.port === cfg.port) {
      lastGoodPort = s.port
      return status()
    }
    await stop()
    try {
      lib.ensureStore()
      await web.listen(cfg.port)
      lastError = ''
      startedAt = Date.now()
      lastGoodPort = web.port
      log(`server listening on http://${HOST}:${lastGoodPort}`)
    } catch (err) {
      const failure = friendlyListenError(err)
      startedAt = 0
      // A live server must not die because the NEW port is taken: put the old
      // port back and report both facts (user-simulation config M-2).
      if (previousPort && previousPort !== cfg.port) {
        try {
          await web.listen(previousPort)
          startedAt = Date.now()
          lastGoodPort = web.port
          lastError = `${failure}；已恢复到原端口 ${lastGoodPort}`
          log(`server failed to start on ${cfg.port} (${failure}); restored http://${HOST}:${lastGoodPort}`)
          return status()
        } catch {
          /* fall through to the plain failure */
        }
      }
      lastError = failure
      log(`server failed to start: ${lastError}`)
    }
    return status()
  }

  // ── UI-facing services ────────────────────────────────────────────────────

  bridge.registerService('status', () => status())
  bridge.registerService('sync', () => sync())
  bridge.registerService('restart', async () => {
    await stop()
    return sync()
  })
  bridge.registerService('setDataRoot', (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    return { ok: true }
  })

  /**
   * Open the tavern page in the system browser. Runs on the main-seat bridge
   * (the config page only ever calls PORT A there); in the worker seat there is
   * no Electron shell, so the call fails with a readable message instead.
   */
  bridge.registerService('openExternal', async () => {
    const s = web.status()
    if (!s.running) throw new Error('酒馆还没有开启（或服务未启动）')
    let shell = null
    try {
      const mod = await bridge.require('electron')
      const electron = mod && mod.default ? mod.default : mod
      shell = electron ? electron.shell : null
    } catch {
      shell = null
    }
    if (!shell || typeof shell.openExternal !== 'function') {
      throw new Error('当前环境打不开系统浏览器')
    }
    await shell.openExternal(`http://${HOST}:${s.port}`)
    return { ok: true, url: `http://${HOST}:${s.port}` }
  })

  // ── lifecycle ─────────────────────────────────────────────────────────────
  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      if (!event || typeof event.type !== 'string') return undefined
      // Return the promise: the host awaits lifecycle handlers, so app-ready
      // finishes the listen before anything else runs.
      if (event.type === 'app-ready') {
        return sync().catch((e) => log(`app-ready sync failed: ${e instanceof Error ? e.message : e}`))
      }
      if (event.type === 'before-quit' || event.type === 'plugin-disabled') {
        return stop().catch((e) => log(`stop failed: ${e instanceof Error ? e.message : e}`))
      }
      return undefined
    })
  }

  // register() may return a disposer: stop the listen socket on reload/uninstall.
  return () => stop()
}
