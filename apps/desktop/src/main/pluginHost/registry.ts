/**
 * Plugin registry. Disk SoR stays in pluginsStore; this file adapts disk rows
 * for IPC. Dispose stack is LIFO.
 *
 * 2026-09-04: the `kind: 'factory' | 'user'` tag is REMOVED (D1) — with all
 * plugin slugs prefix-free there is no slug-based factory/user distinction;
 * bundled packs are ordinary assets seeded on first install. The only former
 * consumer (the plugins panel remove button) now uses one entry for all packs.
 */
import { emitPluginLifecycle } from './events'
import { capabilityEnabled } from './capabilityRegistry'
import {
  getPlugin,
  getPluginDetailAny,
  listPlugins,
  parsePluginId,
  removePlugin,
  resolvePluginDir,
  setPluginEnabled,
  type PluginDetail,
  type PluginRow,
} from '../pluginsStore'

export type Disposer = () => void

const disposers = new Map<string, Disposer[]>()
let started = false

export function startPluginHost(_dataRoot: string): void {
  started = true
}

export function stopPluginHost(): void {
  for (const slug of [...disposers.keys()]) runDispose(slug)
  started = false
}

export function isPluginHostStarted(): boolean {
  return started
}

export function listAllPlugins(dataRoot: string): PluginRow[] {
  return listPlugins(dataRoot)
}

export function getAnyPlugin(dataRoot: string, pluginIdOrSlug: string): PluginRow | null {
  return getPlugin(dataRoot, pluginIdOrSlug)
}

export function getAnyPluginDetail(
  dataRoot: string,
  pluginIdOrSlug: string,
): PluginDetail | null {
  return getPluginDetailAny(dataRoot, pluginIdOrSlug)
}

/**
 * Slug for an IPC removal target that is a real directory on disk, or null.
 * `plugins:remove` uses this instead of `getAnyPlugin` so a leftover dir
 * (missing/invalid plugin.json — invisible to the row reader) is still
 * removable. Safe-slug parsing + `resolvePluginDir` keep the path jail.
 */
export function removablePluginSlug(
  dataRoot: string,
  pluginIdOrSlug: string,
): string | null {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  return resolvePluginDir(dataRoot, slug) ? slug : null
}

export function setAnyPluginEnabled(
  dataRoot: string,
  pluginIdOrSlug: string,
  enabled: boolean,
): PluginRow {
  const row = setPluginEnabled(dataRoot, pluginIdOrSlug, enabled)
  if (!enabled) runDispose(row.slug)
  emitPluginLifecycle(enabled ? 'plugin:enabled' : 'plugin:disabled', {
    slug: row.slug,
  })
  if (capabilityEnabled(dataRoot, 'model')) {
    void import('../agent/modelAuth').then((m) => m.ensureCustomProvidersRegistered())
  }
  void import('../tools/familyTools').then((m) => m.syncFamilyRegistrations(dataRoot))
  return row
}

export async function removeAnyPlugin(
  dataRoot: string,
  pluginIdOrSlug: string,
): Promise<void> {
  const row = getPlugin(dataRoot, pluginIdOrSlug)
  if (row) runDispose(row.slug)
  await removePlugin(dataRoot, pluginIdOrSlug)
  void import('../tools/familyTools').then((m) => m.syncFamilyRegistrations(dataRoot))
}

export function pushDisposer(slug: string, d: Disposer): void {
  const list = disposers.get(slug)
  if (list) list.push(d)
  else disposers.set(slug, [d])
}

export function runDispose(slug: string): void {
  const list = disposers.get(slug)
  if (!list || list.length === 0) {
    disposers.delete(slug)
    return
  }
  for (let i = list.length - 1; i >= 0; i--) {
    try {
      list[i]()
    } catch {
      // swallow one disposer so the rest still unwind
    }
  }
  disposers.delete(slug)
}
