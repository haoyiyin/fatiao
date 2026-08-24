// portRegistry.ts — runtime port gating for privileged backends (knowledge, model).
//
// plugin.json `ports` is the declarative source of truth: an enabled plugin
// declares the runtime ports it opens. The two privileged backends gate on
// whether any enabled plugin has declared their port.
//
// Pure node fs. No electron. No extra deps.

import { join } from 'path'
import { listPlugins, pluginsRoot } from '../pluginsStore'
import { readPluginManifestFile } from '../pluginManifest'

export type RuntimePort = 'knowledge' | 'model'

/**
 * Returns the declared runtime ports for each enabled plugin. Corrupt or
 * missing manifests are skipped (never throw). A plugin with no `ports` is
 * omitted from the result.
 */
export function listPluginPorts(
  dataRoot: string,
): Array<{ slug: string; ports: string[] }> {
  const out: Array<{ slug: string; ports: string[] }> = []
  for (const row of listPlugins(dataRoot)) {
    if (!row.enabled) continue
    let manifest
    try {
      manifest = readPluginManifestFile(join(pluginsRoot(dataRoot), row.slug))
    } catch {
      manifest = null
    }
    if (!manifest || !manifest.ports || manifest.ports.length === 0) continue
    out.push({ slug: row.slug, ports: manifest.ports })
  }
  return out
}

/**
 * Whether `port` is enabled. Without a dataRoot (no user data dir) every port
 * is open. Otherwise true only if some enabled plugin declared `port`.
 */
export function portEnabled(dataRoot: string | undefined, port: string): boolean {
  if (!dataRoot) return true
  return listPluginPorts(dataRoot).some((r) => r.ports.includes(port))
}
