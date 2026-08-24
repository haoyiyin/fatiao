// capabilityRegistry.ts — runtime capability gating for plugin features.
//
// plugin.json `capabilities` is the declarative source of truth: an enabled
// plugin declares the host capabilities it needs. Feature gates read whether
// any enabled plugin has a truthy capability. Until S1.6, knowledgePort keeps
// a legacy `ports: ['knowledge']` alias.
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
 * capability is open. Otherwise true only if some enabled plugin has a
 * truthy value for `cap`. Object-typed capabilities (approval/memory/
 * composer/promptAppendix) are presence-checked.
 */
export function capabilityEnabled(
  dataRoot: string | undefined,
  cap: CapabilityKey,
): boolean {
  if (!dataRoot) return true
  return listPluginCapabilities(dataRoot).some((r) => {
    const v = r.capabilities[cap]
    if (v === undefined || v === null) return false
    // Object-typed caps are open merely by being present.
    if (typeof v === 'object') return true
    return Boolean(v)
  })
}
