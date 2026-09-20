/**
 * `steam:profile` IPC — Steam account badge for the sidebar footer.
 *
 * Entitled (paid) accounts only; everything else returns the verdict so the
 * renderer can stay silent. Registered from index.ts like the other IPC groups.
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSender } from './ipcSender'
import { getSteamProfileAsync, getSteamAuthTicketAsync } from './workshop/steamProfile'

export function registerSteamProfileIpc(getMainWindow: () => BrowserWindow | null | undefined): void {
  const guard = (event: { senderFrame?: unknown; sender: unknown }): boolean =>
    isTrustedSender(event.senderFrame ?? event.sender, getMainWindow()?.webContents)

  ipcMain.handle('steam:profile', async (event) => {
    if (!guard(event)) return { ok: false, message: 'E_UNTRUSTED_SENDER' }
    try {
      return { ok: true, value: await getSteamProfileAsync() }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // Paid-quota handshake: hand the ticket to the backend, which resolves the
  // steamID through Valve. Nothing about the local entitlement verdict is a
  // trust boundary — see AGENTS.md "付费额度接入契约".
  ipcMain.handle('steam:authTicket', async (event) => {
    if (!guard(event)) return { ok: false, message: 'E_UNTRUSTED_SENDER' }
    try {
      return { ok: true, value: await getSteamAuthTicketAsync() }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}
