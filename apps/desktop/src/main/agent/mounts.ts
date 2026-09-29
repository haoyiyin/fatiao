// mounts.ts — generic agent-run mount map normalization + validation.
//
// Pure (no electron, no fs beyond capabilityRegistry). Imported by agentIpc.ts
// (real IPC) and agentIpc.mounts.selfcheck.mjs (plain-node selfcheck).
//
// The run payload accepts a generic `mounts` map: an opaque passthrough carried
// to the session, whose only hard rule is that a key no ENABLED plugin declares
// via capabilities.sessionAttachments is rejected with E_MOUNT_UNKNOWN.
//
// The `kb` key is special-cased as always-allowed but carries NO host behavior
// since 2026-09-29: KB mounts are owned entirely by the knowledge pack, which is
// now STATELESS about which KBs a conversation uses (both the composer `@` picker
// and the chat mount tool were removed — the model picks a KB from the
// conversation history plus `plugin.knowledge.kb` action=list). The key stays
// tolerated so a stale caller is not rejected; its value is ignored by design.

import { z } from 'zod'
import { listPluginCapabilities } from '../pluginHost/capabilityRegistry'

/** zod for the generic mounts map. Values are opaque (unknown) passthrough. */
export const MountsSchema = z.record(z.string(), z.unknown()).optional()

export type MountsResult = { ok: true } | { ok: false; fatiaoCode: 'E_MOUNT_UNKNOWN' }

const KB_MOUNT = 'kb'

/**
 * Reject any unknown non-kb mount type.
 *
 * - a mounts key that is not 'kb' and not declared by an enabled plugin's
 *   capabilities.sessionAttachments → E_MOUNT_UNKNOWN. With no dataRoot the
 *   allowlist is skipped (all mount types permitted).
 * - 'kb' is tolerated unconditionally (see the header note); it produces no ids
 *   here — the knowledge pack owns the session's KB scope.
 */
export function normalizeMounts(
  mounts: Record<string, unknown> | undefined,
  dataRoot: string | undefined,
): MountsResult {
  // ── unknown mount-type rejection ──
  if (mounts && dataRoot) {
    const declared = new Set<string>()
    for (const { capabilities } of listPluginCapabilities(dataRoot)) {
      for (const m of capabilities.sessionAttachments ?? []) declared.add(m)
    }
    for (const key of Object.keys(mounts)) {
      if (key === KB_MOUNT) continue
      if (!declared.has(key)) {
        return { ok: false, fatiaoCode: 'E_MOUNT_UNKNOWN' }
      }
    }
  }

  return { ok: true }
}
