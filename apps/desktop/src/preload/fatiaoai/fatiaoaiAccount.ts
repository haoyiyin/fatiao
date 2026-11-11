/**
 * fatiaoaiAccount.ts — the typed half of the FatiaoAI account bridge (preload).
 *
 * Kept in its own file, not inline in `preload/index.ts`, for ONE reason: that
 * file is the renderer's whole attack surface and is not loadable from a plain
 * node selfcheck (it imports `electron`). This module must stay
 * dependency-free — electron arrives as STORED CHANNELS from the caller (see
 * `preloadAccountBridge` below), so `fatiaoaiAccount.selfcheck.mjs` can drive
 * the real factory against a stub window/ipcRenderer.
 *
 * The rules this file exists to hold:
 *   · No token ever crosses this bridge in the renderer's direction. main
 *     answers status/login/logout/refresh and nothing else (there is no
 *     "give me the token" channel; the main lane has no handler for one).
 *   · FIVE channels exactly. A sixth one added here is a contract change that
 *     must also be added to `main/fatiaoai/accountIpc.ts` — the gate checks
 *     both sides name the same set.
 */
export const ACCOUNT_CHANNELS = {
  status: 'fatiaoai:account:status',
  login: 'fatiaoai:account:login',
  logout: 'fatiaoai:account:logout',
  refresh: 'fatiaoai:account:refresh',
  changed: 'fatiaoai:account:changed',
} as const

export type AccountChannelName = (typeof ACCOUNT_CHANNELS)[keyof typeof ACCOUNT_CHANNELS]

/** Minimal `ipcRenderer` shape this bridge needs (electron's, or a stub's). */
export interface AccountIpcLike {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  on: (channel: string, listener: (...args: unknown[]) => void) => void
  removeListener: (channel: string, listener: (...args: unknown[]) => void) => void
}

export type FatiaoAiAccountBridge = {
  accountStatus: () => Promise<unknown>
  accountLogin: (params: { email: string; password: string }) => Promise<unknown>
  accountLogout: () => Promise<unknown>
  accountRefresh: () => Promise<unknown>
  /** Push `status`-shaped snapshots; returns the unsubscribe. */
  onAccountChanged: (cb: (payload: unknown) => void) => () => void
}

/** The exact key set `preloadAccountBridge` puts on `api.fatiaoaiAccount`. */
export const ACCOUNT_BRIDGE_KEYS = [
  'accountStatus',
  'accountLogin',
  'accountLogout',
  'accountRefresh',
  'onAccountChanged',
] as const

export function preloadAccountBridge(ipcRenderer: AccountIpcLike): FatiaoAiAccountBridge {
  return {
    accountStatus: () => ipcRenderer.invoke(ACCOUNT_CHANNELS.status),
    accountLogin: (params) => ipcRenderer.invoke(ACCOUNT_CHANNELS.login, params),
    accountLogout: () => ipcRenderer.invoke(ACCOUNT_CHANNELS.logout),
    accountRefresh: () => ipcRenderer.invoke(ACCOUNT_CHANNELS.refresh),
    onAccountChanged: (cb) => {
      const handler = (_event: unknown, payload: unknown): void => cb(payload)
      ipcRenderer.on(ACCOUNT_CHANNELS.changed, handler)
      return () => {
        ipcRenderer.removeListener(ACCOUNT_CHANNELS.changed, handler)
      }
    },
  }
}
