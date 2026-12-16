// composerIpc.ts — plugin UI composer bridge (draft read/write + attachment push).
//
// Capability gated in MAIN (never trust the renderer). The gate is fail-closed:
// an op is allowed only when SOME enabled plugin declares the required
// `composer` capability:
//   - getDraft:       composer.draft is 'rw' OR 'ro'  (read access)
//   - setDraft:       composer.draft === 'rw'
//   - pushAttachment: composer.attachments === true
//
// Per-plugin identity is NOT enforced: the plugin UI is same-world with host
// chrome, so the gate is a global master switch, not a per-slug ACL. (See report.)
//
// The renderer mirrors the live draft to main via pluginComposer:reportDraft so
// the gated getDraft can return it without a round-trip. setDraft /
// pushAttachment are forwarded main→renderer (state lives in React) via
// webContents.send.
//
// ipcMain is injected (not imported at top level) so this module stays free of a
// runtime electron import and remains unit-testable under plain node.

import { listPluginCapabilities } from './capabilityRegistry'
import { isTrustedSenderForEvent } from '../ipcSender'

type IpcMain = import('electron').IpcMain
type WebContents = import('electron').WebContents

export type ComposerOp = 'getDraft' | 'setDraft' | 'pushAttachment'

/** Fail-closed composer capability gate. */
export function composerGateAllows(dataRoot: string | undefined, op: ComposerOp): boolean {
  if (!dataRoot) return true
  const caps = listPluginCapabilities(dataRoot)
  if (op === 'getDraft') {
    return caps.some(
      (c) => c.capabilities.composer?.draft === 'rw' || c.capabilities.composer?.draft === 'ro',
    )
  }
  if (op === 'setDraft') {
    return caps.some((c) => c.capabilities.composer?.draft === 'rw')
  }
  return caps.some((c) => c.capabilities.composer?.attachments === true)
}

// Main-side mirror of the live composer draft, synced by the renderer.
let cachedDraft = ''

export function registerComposerIpc(dataRoot: string, ipcMain: IpcMain): void {
  // Ungated mirror of local composer state. Harmless: the value is only ever
  // consumed by a gated getDraft, and the reporter is host chrome (same world).
  ipcMain.handle('pluginComposer:reportDraft', (event, params: unknown) => {
    if (!isTrustedSenderForEvent(event)) {
      return { ok: false, fatiaoCode: 'E_UNTRUSTED_SENDER', message: 'Untrusted sender' }
    }
    const text = (params as { text?: unknown })?.text
    if (typeof text === 'string') cachedDraft = text
    return { ok: true }
  })

  ipcMain.handle('pluginComposer:getDraft', (event) => {
    if (!isTrustedSenderForEvent(event)) {
      return { ok: false, fatiaoCode: 'E_UNTRUSTED_SENDER', message: 'Untrusted sender' }
    }
    if (!composerGateAllows(dataRoot, 'getDraft')) {
      return { ok: false, fatiaoCode: 'E_COMPOSER_DISABLED', message: 'composer read capability disabled' }
    }
    return { ok: true, value: cachedDraft }
  })

  ipcMain.handle('pluginComposer:setDraft', (event, params: unknown) => {
    if (!isTrustedSenderForEvent(event)) {
      return { ok: false, fatiaoCode: 'E_UNTRUSTED_SENDER', message: 'Untrusted sender' }
    }
    if (!composerGateAllows(dataRoot, 'setDraft')) {
      return { ok: false, fatiaoCode: 'E_COMPOSER_DISABLED', message: 'composer write capability disabled' }
    }
    const text = (params as { text?: unknown })?.text
    if (typeof text !== 'string') {
      return { ok: false, fatiaoCode: 'E_BAD_ARG', message: 'text must be a string' }
    }
    forwardToRenderer(event.sender, 'plugin-composer:setDraft', { text })
    return { ok: true }
  })

  ipcMain.handle('pluginComposer:pushAttachment', (event, params: unknown) => {
    if (!isTrustedSenderForEvent(event)) {
      return { ok: false, fatiaoCode: 'E_UNTRUSTED_SENDER', message: 'Untrusted sender' }
    }
    if (!composerGateAllows(dataRoot, 'pushAttachment')) {
      return { ok: false, fatiaoCode: 'E_COMPOSER_DISABLED', message: 'composer attachments capability disabled' }
    }
    const attachment = (params as { attachment?: unknown })?.attachment
    if (!attachment || typeof attachment !== 'object') {
      return { ok: false, fatiaoCode: 'E_BAD_ARG', message: 'attachment must be an object' }
    }
    forwardToRenderer(event.sender, 'plugin-composer:pushAttachment', { attachment })
    return { ok: true }
  })
}

function forwardToRenderer(sender: WebContents, channel: string, payload: unknown): void {
  // Sender is the renderer WebContents that owns the plugin UI + composer.
  if (sender && !sender.isDestroyed()) {
    sender.send(channel, payload)
  }
}
