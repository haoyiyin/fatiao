// capabilityRegistry.ts — runtime capability gating for plugin features.
//
// plugin.json `capabilities` is the declarative source of truth: an enabled
// plugin declares the host capabilities it needs. Feature gates read whether
// any enabled plugin has a truthy capability.
//
// Pure node fs. No electron. No extra deps.

import { join } from 'path'
import { listPlugins, pluginsRoot } from '../pluginsStore'
import { readPluginManifestFile } from '../pluginManifest'
import type { PluginCapabilities } from '../pluginManifest'

export type CapabilityKey = keyof PluginCapabilities

/**
 * Returns the declared capabilities for each enabled plugin. Corrupt or
 * missing manifests are skipped (never throw). A plugin without a
 * `capabilities` object is omitted from the result.
 */
export function listPluginCapabilities(
  dataRoot: string,
): Array<{ slug: string; capabilities: PluginCapabilities }> {
  const out: Array<{ slug: string; capabilities: PluginCapabilities }> = []
  for (const row of listPlugins(dataRoot)) {
    if (!row.enabled) continue
    let manifest
    try {
      manifest = readPluginManifestFile(join(pluginsRoot(dataRoot), row.slug))
    } catch {
      manifest = null
    }
    if (!manifest || !manifest.capabilities) continue
    out.push({ slug: row.slug, capabilities: manifest.capabilities })
  }
  return out
}

/**
 * Whether `cap` is enabled. Without a dataRoot (no user data dir) every
 * capability is closed (fail-closed): a missing dataRoot must never open a
 * capability. Otherwise true only if some enabled plugin has a truthy value
 * for `cap`. Object-typed capabilities (memory/composer/
 * promptAppendix) are presence-checked.
 */
export function capabilityEnabled(
  dataRoot: string | undefined,
  cap: CapabilityKey,
): boolean {
  if (!dataRoot) return false
  return listPluginCapabilities(dataRoot).some((r) => {
    const v = r.capabilities[cap]
    if (v === undefined || v === null) return false
    // Object-typed caps are open merely by being present.
    if (typeof v === 'object') return true
    return Boolean(v)
  })
}

/**
 * Slugs of the ENABLED plugins that declare `cap`, in slug order. This is how
 * the host resolves a capability-backed data path or channel forwarder WITHOUT
 * hardcoding a pack name — a replacement (or renamed) pack that declares the
 * same capability takes over the path. Presence rule matches `capabilityEnabled`
 * (object-typed caps are open by being present).
 */
export function capabilityOwnerSlugs(
  dataRoot: string | undefined,
  cap: CapabilityKey,
): string[] {
  if (!dataRoot) return []
  return listPluginCapabilities(dataRoot)
    .filter((r) => {
      const v = r.capabilities[cap]
      if (v === undefined || v === null) return false
      if (typeof v === 'object') return true
      return Boolean(v)
    })
    .map((r) => r.slug)
    .sort((a, b) => a.localeCompare(b))
}

/**
 * First declaring owner across `caps` (each tried in slug order), else
 * `fallback`. Used where several capabilities may legitimately own the same
 * host path — e.g. the knowledge channel forwarder accepts `knowledge` or the
 * generic `retrieval` brick.
 */
export function firstCapabilityOwner(
  dataRoot: string | undefined,
  caps: CapabilityKey[],
  fallback: string,
): string {
  for (const cap of caps) {
    const hit = capabilityOwnerSlugs(dataRoot, cap)[0]
    if (hit) return hit
  }
  return fallback
}

/**
 * The chat model a first-party pack asks a fresh install to start on
 * (`capabilities.defaultModel`), or null when nobody declares one. First
 * declaration in slug order wins, so two packs cannot fight over it. Callers
 * only PREFER this value — a user's own selection always outranks it.
 */
export function declaredDefaultModel(
  dataRoot: string | undefined,
): { providerId: string; modelId: string } | null {
  if (!dataRoot) return null
  const rows = listPluginCapabilities(dataRoot)
    .filter((r) => r.capabilities.defaultModel)
    .sort((a, b) => a.slug.localeCompare(b.slug))
  // Skip blank declarations instead of letting them block later declarers.
  for (const row of rows) {
    const hit = row.capabilities.defaultModel
    const providerId = String(hit?.providerId ?? '').trim()
    const modelId = String(hit?.modelId ?? '').trim()
    if (providerId && modelId) return { providerId, modelId }
  }
  return null
}
