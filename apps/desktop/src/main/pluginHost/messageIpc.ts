// messageIpc.ts — plugin UI → chat message stream bridge.
//
// Capability gated in MAIN (never trust the renderer). Fail-closed: a push is
// allowed only when SOME enabled plugin declares `messageStream: true` in its
// capabilities. Otherwise the op is denied with E_MESSAGE_DISABLED.
//
// The plugin UI (host chrome, same world) calls pluginMessage:push with a card;
// main zod-validates it and forwards the sanitized payload to the renderer via
// webContents.send('pluginMessage:push'), where MessageList renders it as an
// ephemeral, non-persisted row.
//
// ipcMain is injected (not imported at top level) so this module stays free of a
// runtime electron import and remains unit-testable under plain node.

import { z } from 'zod'
import { listPluginCapabilities } from './capabilityRegistry'
import { isTrustedSenderForEvent } from '../ipcSender'

type IpcMain = import('electron').IpcMain
type WebContents = import('electron').WebContents

export type MessageLevel = 'info' | 'warn' | 'error'

export type PluginMessageCard = {
  title?: string
  body: string
  level: MessageLevel
}

/** Fail-closed messageStream capability gate. */
export function messageStreamGateAllows(dataRoot: string | undefined): boolean {
  if (!dataRoot) return false
  return listPluginCapabilities(dataRoot).some((c) => c.capabilities.messageStream === true)
}

const CardSchema = z.object({
  title: z.string().max(200).optional(),
  body: z.string().max(4000),
  level: z.enum(['info', 'warn', 'error']).default('info'),
})
const PushSchema = z.object({ card: CardSchema })

export type ParseResult =
  | {
      ok: true
      card: PluginMessageCard
      at: number
    }
  | { ok: false; error: z.ZodError }

/** zod-validate + normalize a pluginMessage:push payload. */
export function parseMessagePush(params: unknown): ParseResult {
  const parsed = PushSchema.safeParse(params)
  if (!parsed.success) return { ok: false, error: parsed.error }
  return { ok: true, card: parsed.data.card, at: Date.now() }
}

export function registerMessageIpc(dataRoot: string, ipcMain: IpcMain): void {
  ipcMain.handle('pluginMessage:push', (event, params: unknown) => {
    if (!isTrustedSenderForEvent(event)) {
      return { ok: false, fatiaoCode: 'E_UNTRUSTED_SENDER', message: 'Untrusted sender' }
    }
    if (!messageStreamGateAllows(dataRoot)) {
      return {
        ok: false,
        fatiaoCode: 'E_MESSAGE_DISABLED',
        message: 'messageStream capability disabled',
      }
    }
    const result = parseMessagePush(params)
    if (!result.ok) {
      return { ok: false, fatiaoCode: 'E_BAD_ARG', message: 'card invalid' }
    }
    forwardToRenderer(event.sender, 'pluginMessage:push', {
      card: result.card,
      at: result.at,
    })
    return { ok: true }
  })
}

function forwardToRenderer(sender: WebContents, channel: string, payload: unknown): void {
  if (sender && !sender.isDestroyed()) {
    sender.send(channel, payload)
  }
}
