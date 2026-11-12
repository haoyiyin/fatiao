/**
 * accountHost.ts — the single host-owned FatiaoAI account instance.
 *
 * One client + one loopback gateway per main process. This module is the ONLY
 * place that decides:
 *   · which encrypted store backs the account (the data root's credentials.enc),
 *   · when the gateway exists (while signed in; kept alive across logout so an
 *     in-flight run gets a clean 401 instead of ECONNREFUSED),
 *   · what provider base URL modelAuth should register for `plugin_fatiao-ai`.
 *
 * Wiring rules:
 *   · main: `configureFatiaoAccountHost(dataRoot)` once, then `init...()` at
 *     boot. Model registration reads `fatiaoAccountProviderBaseUrl()`.
 *   · sandbox worker: no account client, no refresh race. The main process
 *     passes `FATIAO_ACCOUNT_GATEWAY_URL` at spawn, and this module returns it
 *     verbatim so the worker's provider registration targets the same gateway.
 *
 * Import graph note: nothing here imports modelAuth (modelAuth imports THIS).
 */
import {
  createFatiaoAccountClient,
  DEFAULT_FATIAO_ACCOUNT_BASE_URL,
  encryptedAccountPersistence,
  type FatiaoAccountClient,
  type FatiaoAccountStatus,
} from './account'
import { startAccountGateway, type AccountGateway } from './accountGateway'

export const FATIAO_ACCOUNT_GATEWAY_ENV = 'FATIAO_ACCOUNT_GATEWAY_URL'

/** Origin the account API and the website sign-in share (env override wins). */
let configuredBaseUrl: string | undefined

let client: FatiaoAccountClient | null = null
let gateway: AccountGateway | null = null
let gatewayPromise: Promise<AccountGateway | null> | null = null
let initPromise: Promise<FatiaoAccountStatus | null> | null = null

export function configureFatiaoAccountHost(dataRoot: string): void {
  if (!dataRoot) return
  if (client) return
  const baseUrl = process.env['FATIAO_ACCOUNT_BASE_URL']?.trim()
  configuredBaseUrl = baseUrl || undefined
  client = createFatiaoAccountClient({
    ...(baseUrl ? { baseUrl } : {}),
    persistence: encryptedAccountPersistence(dataRoot),
  })
}

/**
 * The account origin, for the sign-in start URL. Falls back to the shipped
 * default so a `fatiao://` deep link that arrives before boot configures the
 * host still resolves to the production website.
 */
export function fatiaoAccountBaseUrl(): string {
  return configuredBaseUrl ?? process.env['FATIAO_ACCOUNT_BASE_URL']?.trim() ?? DEFAULT_FATIAO_ACCOUNT_BASE_URL
}

export function tryFatiaoAccountClient(): FatiaoAccountClient | null {
  return client
}

export function getFatiaoAccountClient(): FatiaoAccountClient {
  if (!client) throw new Error('FatiaoAI account host not configured')
  return client
}

/** Boot: load the sealed credential and bring up the gateway when signed in. */
export function initFatiaoAccountHost(): Promise<FatiaoAccountStatus | null> {
  if (!client) return Promise.resolve(null)
  if (initPromise) return initPromise
  initPromise = (async () => {
    try {
      const status = await client!.load()
      if (status.signedIn) await ensureFatiaoAccountGateway()
      return status
    } catch {
      // Account availability must never block app boot.
      return null
    }
  })().finally(() => {
    initPromise = null
  })
  return initPromise
}

export async function ensureFatiaoAccountGateway(): Promise<AccountGateway | null> {
  if (gateway) return gateway
  if (gatewayPromise) return gatewayPromise
  if (!client?.isSignedIn()) return null
  gatewayPromise = (async () => {
    try {
      const started = await startAccountGateway({ account: client! })
      gateway = started
      return started
    } catch {
      // No gateway means model registration falls back to the local provider —
      // degraded, never broken.
      return null
    } finally {
      gatewayPromise = null
    }
  })()
  return gatewayPromise
}

/**
 * Provider base URL for the FatiaoAI pack, or undefined when the local pack
 * should keep its shipped loopback proxy (signed out / gateway unavailable).
 *
 * `plugin_fatiao-ai` is the only provider this touches. Local provider auth is
 * untouched: every other plugin_* still registers exactly as before.
 */
export function fatiaoAccountProviderBaseUrl(): string | undefined {
  const workerUrl = process.env[FATIAO_ACCOUNT_GATEWAY_ENV]?.trim()
  if (workerUrl) return workerUrl
  if (!client?.isSignedIn()) return undefined
  return gateway?.baseUrl
}

/** Env handed to a freshly spawned sandbox worker (see workerHost spawn path). */
export function fatiaoAccountGatewayEnv(): Record<string, string> {
  const url = fatiaoAccountProviderBaseUrl()
  return url ? { [FATIAO_ACCOUNT_GATEWAY_ENV]: url } : {}
}
