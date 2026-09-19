// dock.ts — macOS Dock attention helpers (bounce / badge), no-ops off darwin.
//
// Why this exists: on macOS an unsigned/ad-hoc bundle has an unstable code
// identity, so TCC can be reset and a `Notification` can be silently dropped
// after a Steam in-place update. The Dock bounce + badge are the reliable
// attention channel when the window is hidden (close-to-tray means it usually
// is). This module is the fallback that notification/dock wiring calls.
//
// Contract: every helper is a strict no-op on non-darwin platforms, tolerates a
// missing Electron API, and NEVER throws.

import * as electron from 'electron'

/** Badge text shown while an approval is pending (one decision waiting). */
export const DOCK_ATTENTION_BADGE = '1'

/** Bounce kinds exposed by Electron's `dock.bounce()`. */
export type DockBounceType = 'critical' | 'informational'

type DockLike = {
  bounce?: (type?: DockBounceType) => unknown
  cancelBounce?: (id: number) => void
  setBadge?: (text: string) => void
}

function dock(platform: NodeJS.Platform): DockLike | undefined {
  if (platform !== 'darwin') return undefined
  return (electron as unknown as { app?: { dock?: DockLike } }).app?.dock
}

/**
 * Start a Dock bounce. Returns the request id, or -1 when unavailable
 * (non-darwin, missing API, focused app, or any error). Never throws.
 */
export function bounce(
  type: DockBounceType = 'informational',
  platform: NodeJS.Platform = process.platform,
): number {
  const d = dock(platform)
  const fn = d?.bounce
  if (typeof fn !== 'function') return -1
  try {
    const id = fn.call(d, type)
    return typeof id === 'number' ? id : -1
  } catch {
    return -1
  }
}

/** Cancel a bounce started by `bounce`. No-op for -1 / non-darwin. Never throws. */
export function cancelBounce(
  id: number,
  platform: NodeJS.Platform = process.platform,
): void {
  if (typeof id !== 'number' || id < 0) return
  const d = dock(platform)
  const fn = d?.cancelBounce
  if (typeof fn !== 'function') return
  try {
    fn.call(d, id)
  } catch {
    // never throw
  }
}

/** Set the Dock badge text. No-op off darwin / missing API. Never throws. */
export function setBadge(
  text: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const d = dock(platform)
  const fn = d?.setBadge
  if (typeof fn !== 'function') return
  try {
    fn.call(d, text)
  } catch {
    // never throw
  }
}

/** Clear the Dock badge. Never throws. */
export function clearBadge(platform: NodeJS.Platform = process.platform): void {
  setBadge('', platform)
}
