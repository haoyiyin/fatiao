// mounts.ts — generic agent-run mount map normalization + validation.
//
// Pure (no electron, no fs beyond capabilityRegistry). Imported by agentIpc.ts
// (real IPC) and agentIpc.mounts.selfcheck.mjs (plain-node selfcheck).
//
// The run payload accepts a generic `mounts` map. Only the `kb` mount type has
// runtime behavior today; every other key is a passthrough carried to the
// session. A non-kb key that no ENABLED plugin declares via
// capabilities.sessionAttachments is rejected with E_MOUNT_UNKNOWN.

import { z } from 'zod'
import { listPluginCapabilities } from '../pluginHost/capabilityRegistry'

/** zod for the generic mounts map. Values are opaque (unknown) passthrough. */
export const MountsSchema = z.record(z.string(), z.unknown()).optional()

export type MountsResult =
  | { ok: true; kbIds: string[] | undefined }
  | { ok: false; fatiaoCode: 'E_MOUNT_UNKNOWN' }

const KB_MOUNT = 'kb'

/**
 * Collapse the legacy `knowledgeBaseIds` field and the new `mounts.kb` into a
 * single kb-id list (the only path executeGoal validates + jails), and reject
 * any unknown non-kb mount type.
 *
 * - legacy `knowledgeBaseIds` and `mounts.kb` both feed `kbIds`.
 * - a mounts key that is not 'kb' and not declared by an enabled plugin's
 *   capabilities.sessionAttachments → E_MOUNT_UNKNOWN. With no dataRoot the
 *   allowlist is skipped (all mount types permitted).
 */
export function normalizeMounts(
  mounts: Record<string, unknown> | undefined,
  knowledgeBaseIds: string[] | undefined,
  dataRoot: string | undefined,
): MountsResult {
  // ── single kb path ──
  let kbIds: string[] | undefined
  if (Array.isArray(knowledgeBaseIds) && knowledgeBaseIds.length > 0) {
    kbIds = knowledgeBaseIds
  } else if (
    mounts &&
    Array.isArray(mounts[KB_MOUNT]) &&
    (mounts[KB_MOUNT] as unknown[]).length > 0
  ) {
    kbIds = mounts[KB_MOUNT] as string[]
  }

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

  return { ok: true, kbIds }
}
