/**
 * Steam helper entry — x64 child process host for steamworks.js.
 *
 * Runs under x64 Electron with ELECTRON_RUN_AS_NODE=1 (pure Node mode, no
 * electron import allowed). The arm64 main process spawns this helper as a
 * child and talks to it over JSONL on stdin/stdout (see protocol.ts), because
 * steamworks.js is win32-x64 only and cannot load inside the arm64 main.
 *
 * Every handler is a thin pass-through over the in-process steamworks.js
 * client — business logic (SoR json, slug checks, park/restore, agreement
 * URL mapping) stays in the main process. BigInt ids round-trip transparently
 * via protocol.ts' replacer/reviver, so call sites use real BigInt on both
 * ends. One JSONL round-trip per steam call.
 */
import { createRequire } from 'node:module'
import { STEAM_APP_ID } from '../steamClient'
import { buildSteamProfile, readSteamAuthTicket, type SteamProfileClient } from '../steamProfile'
import {
  isRequest,
  readLoop,
  writeFrame,
  type SteamHelperFrame,
  type SteamHelperRequest,
  type SteamHelperResponseErr,
  type SteamHelperResponseOk
} from './protocol'

// createRequire from this module so resolution follows the main bundle tree
// (steamworks.js stays external — native .node, loaded from the app dir).
const _require = createRequire(import.meta.url)

type SteamworksJs = {
  init: (appId: number) => SteamClient | undefined
}

// Loose structural view of the steamworks.js client the handlers call.
type SteamClient = {
  workshop: {
    getAllItems: (
      page: number,
      queryType: number,
      itemType: number,
      creatorAppId: number,
      consumerAppId: number,
      queryConfig?: { requiredTags?: string[]; cachedResponseMaxAge?: number },
    ) => Promise<unknown>
    getItem?: (itemId: bigint) => Promise<unknown>
    state: (itemId: bigint) => number
    installInfo: (itemId: bigint) => { folder: string } | null
    subscribe: (itemId: bigint) => Promise<void>
    unsubscribe: (itemId: bigint) => Promise<void>
    download: (itemId: bigint, highPriority: boolean) => void
    getSubscribedItems: () => bigint[]
    createItem: (appId: number) => Promise<{ itemId: bigint; needsToAcceptAgreement: boolean }>
    updateItem: (
      itemId: bigint,
      updateDetails: Record<string, unknown>,
      appId: number,
    ) => Promise<{ needsToAcceptAgreement?: boolean }>
    getUserItems: (
      page: number,
      accountId: number,
      listType: number,
      itemType: number,
      sortOrder: number,
      appIds: { creator?: number; consumer?: number },
    ) => Promise<unknown>
  }
  localplayer: {
    getSteamId: () => { steamId64?: bigint; accountId: number }
  }
  apps: {
    isSubscribedApp?: (appId: number) => boolean
    isSubscribedFromFreeWeekend?: () => boolean
    appOwner?: () => { steamId64?: bigint } | null | undefined
  }
  auth?: {
    getAuthTicketForWebApi?: (
      identity: string,
      timeoutSeconds?: number,
    ) => Promise<{ getBytes: () => Buffer | Uint8Array } | null | undefined>
  }
  callback?: {
    register?: (
      steamCallback: number,
      handler: (value: {
        app_id?: number
        order_id?: number | bigint | string
        authorized?: boolean
      }) => void,
    ) => { disconnect: () => void }
  }
}

type HandlerResult = unknown

let client: SteamClient | null = null
let initError: string | null = null
let microTxnHandle: { disconnect: () => void } | null = null

/** Steamworks callback id for MicroTxnAuthorizationResponse_t. */
const STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE = 9

function getSteamworks(): SteamworksJs | null {
  try {
    return _require('steamworks.js') as SteamworksJs
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err)
    return null
  }
}

type Handler = (req: SteamHelperRequest) => HandlerResult

// Static allowlist — method not present → E_STEAM_HELPER_BAD_METHOD.
const handlers: Record<string, Handler> = {
  init(req): HandlerResult {
    if (client) return { alreadyInitialized: true }
    const steamworks = getSteamworks()
    if (!steamworks) {
      initError = initError ?? 'steamworks.js failed to load'
      return { ok: false }
    }
    // SteamAPI_Init requires ownership of the app id, so the launch gate may
    // probe with the demo SKU when the official one is not owned. Default keeps
    // the historical official id for every other caller.
    const p = (req.params ?? {}) as { appId?: unknown }
    const appId =
      typeof p.appId === 'number' && Number.isInteger(p.appId) && p.appId > 0
        ? p.appId
        : STEAM_APP_ID
    try {
      const c = steamworks.init(appId)
      if (!c) {
        initError = 'steamworks.init returned no client (Steam not running?)'
        client = null
        return { ok: false }
      }
      client = c as unknown as SteamClient
      initError = null
    } catch (err) {
      initError = err instanceof Error ? err.message : String(err)
      client = null
    }
    return { ok: client !== null }
  },

  status(): HandlerResult {
    return { available: client !== null, initError: initError ?? null }
  },

  getInitError(): HandlerResult {
    return { initError: initError ?? null }
  },

  // ── Raw steamworks pass-through handlers (one round-trip each) ──
  getAllItems(req): HandlerResult {
    const p = req.params as {
      page: number
      queryType: number
      itemType: number
      creatorAppId: number
      consumerAppId: number
      queryConfig?: { requiredTags?: string[]; cachedResponseMaxAge?: number }
    }
    return client!.workshop.getAllItems(
      p.page,
      p.queryType,
      p.itemType,
      p.creatorAppId,
      p.consumerAppId,
      p.queryConfig,
    )
  },

  getItem(req): HandlerResult {
    const p = req.params as { itemId: bigint }
    const fn = client!.workshop.getItem
    if (typeof fn !== 'function') return null
    return fn.call(client!.workshop, p.itemId)
  },

  getState(req): HandlerResult {
    const p = req.params as { itemId: bigint }
    return client!.workshop.state(p.itemId)
  },

  getInstallInfo(req): HandlerResult {
    const p = req.params as { itemId: bigint }
    return client!.workshop.installInfo(p.itemId)
  },

  subscribe(req): HandlerResult {
    const p = req.params as { itemId: bigint }
    return client!.workshop.subscribe(p.itemId)
  },

  unsubscribe(req): HandlerResult {
    const p = req.params as { itemId: bigint }
    return client!.workshop.unsubscribe(p.itemId)
  },

  download(req): HandlerResult {
    const p = req.params as { itemId: bigint; highPriority: boolean }
    client!.workshop.download(p.itemId, p.highPriority)
    return {}
  },

  getSubscribedItems(): HandlerResult {
    return client!.workshop.getSubscribedItems()
  },

  getSteamId(): HandlerResult {
    return client!.localplayer.getSteamId()
  },

  // Launch gate: licence probe for the Fatiao app family (same call the
  // in-process gate uses, so ARM64 Windows reports identical facts).
  isSubscribedApp(req): HandlerResult {
    const p = req.params as { appId: number }
    return Boolean(client!.apps.isSubscribedApp?.(p.appId))
  },

  // Entitlement + avatar: the SDK calls must run where steamworks.js is
  // initialised, which on ARM64 Windows is this x64 child.
  getProfile(): HandlerResult {
    if (!client) return { entitled: false, reason: 'no-steam' }
    return buildSteamProfile(client as unknown as SteamProfileClient)
  },

  // Paid-quota handshake: fresh session ticket for the backend to redeem.
  getTicket(): HandlerResult {
    if (!client) return { ok: false, reason: 'no-steam' }
    return readSteamAuthTicket(client as unknown as SteamProfileClient)
  },

  // In-app top-up: the backend opens the Steam Overlay; Valve posts this
  // callback when the user authorises (or cancels) the purchase. The event
  // frame (protocol.ts#SteamHelperEvent) is the only way it can leave the x64
  // child, so register once and stream it to the host.
  subscribeMicroTxn(): HandlerResult {
    const register = client?.callback?.register
    if (typeof register !== 'function') return { ok: false, reason: 'no-steam-callback' }
    if (microTxnHandle) return { ok: true }
    microTxnHandle = register.call(client!.callback!, STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE, (ev) => {
      writeFrame(process.stdout, {
        type: 'event',
        event: 'microtxn_auth_response',
        payload: {
          appId: Number(ev?.app_id ?? 0),
          orderId: String(ev?.order_id ?? ''),
          authorized: Boolean(ev?.authorized),
        },
      })
    })
    return { ok: true }
  },

  unsubscribeMicroTxn(): HandlerResult {
    const handle = microTxnHandle
    microTxnHandle = null
    if (handle) {
      try {
        handle.disconnect()
      } catch {
        /* already disconnected */
      }
    }
    return { ok: true }
  },

  createItem(req): HandlerResult {
    const p = req.params as { appId: number }
    return client!.workshop.createItem(p.appId)
  },

  updateItem(req): HandlerResult {
    const p = req.params as {
      itemId: bigint
      updateDetails: Record<string, unknown>
      appId: number
    }
    return client!.workshop.updateItem(p.itemId, p.updateDetails, p.appId)
  },

  getUserItems(req): HandlerResult {
    const p = req.params as {
      page: number
      accountId: number
      listType: number
      itemType: number
      sortOrder: number
      appIds: { creator?: number; consumer?: number }
    }
    return client!.workshop.getUserItems(
      p.page,
      p.accountId,
      p.listType,
      p.itemType,
      p.sortOrder,
      p.appIds,
    )
  },
}

function fatal(code: string, message: string): void {
  const frame: SteamHelperFrame = { type: 'fatal', code, message }
  writeFrame(process.stdout, frame)
  process.exit(1)
}

async function dispatch(req: SteamHelperRequest): Promise<SteamHelperFrame> {
  const handler = handlers[req.method]
  if (!handler) {
    const err: SteamHelperResponseErr = {
      id: req.id,
      ok: false,
      error: { code: 'E_STEAM_HELPER_BAD_METHOD', message: `unknown method: ${req.method}` }
    }
    return err
  }
  try {
    const result = await handler(req)
    const ok: SteamHelperResponseOk = { id: req.id, ok: true, result }
    return ok
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'E_STEAM_HELPER_UNIMPLEMENTED'
    const message = err instanceof Error ? err.message : String(err)
    const e: SteamHelperResponseErr = { id: req.id, ok: false, error: { code, message } }
    return e
  }
}

function main(): void {
  process.on('uncaughtException', (err) => {
    fatal('E_STEAM_HELPER_CRASHED', err instanceof Error ? err.message : String(err))
  })
  process.stdin.on('close', () => {
    process.exit(0)
  })

  readLoop(process.stdin, async (frame) => {
    if (!isRequest(frame)) return
    writeFrame(process.stdout, await dispatch(frame))
  })

  writeFrame(process.stdout, { type: 'ready' } satisfies SteamHelperFrame)
}

main()
