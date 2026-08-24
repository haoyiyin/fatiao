// mediaGate.ts — mic permission gate.
//
// Before this gate no permission handler was installed and Electron
// auto-approved every permission. We preserve that for everything except
// 'media': 'media' is granted only when an enabled plugin's manifest
// declares capabilities.media. Browser pools (browserTabPool/browserFetch)
// run on their own partitions and deny-all there; macOS TCC stays OS-level.
//
// No electron import.

import { capabilityEnabled } from './capabilityRegistry'

export function mediaGateAllows(dataRoot: string | undefined, permission: string): boolean {
  // status-quo preservation: before this gate no permission handler was installed and
  // Electron auto-approves every permission; keep that for everything except 'media'.
  if (permission !== 'media') return true
  // matches capabilityEnabled convention: no dataRoot yet = open (pre-user-dir state)
  if (!dataRoot) return true
  return capabilityEnabled(dataRoot, 'media')
}
