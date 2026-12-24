// pluginManifest.ts — plugin.json is the single load SoR for disk plugins.
//
// A disk plugin becomes a PluginRow ONLY via a valid plugin.json (api:2).
// PLUGIN.md is intentionally NOT consulted for load. Missing/invalid
// plugin.json → null (never throws, so list operations can't blow up).
//
// No electron import. slugCollides additionally pulls in pluginsRoot
// (pluginsStore) at call time.

import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import { pluginsRoot } from './pluginsStore'

// ── Patterns (mirrored into the Zod schema below) ──

export const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

// Host tool name shape referenced by capabilities.desktopBridge. Registry
// membership is NOT checked at the schema layer (deferred to S3.1).
export const DESKTOP_BRIDGE_SLUG = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/

// Locale code for i18n brick (locales.json keys). 2–3 lowercase letters,
// optionally followed by -region subtags (uppercase letters/digits).
export const LOCALE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/

// Declarative purge whitelist: the on-uninstall data-cleanup keys a pack may
// declare via `purge` in plugin.json. removePlugin dispatches the matching
// cleanup hooks by key (legacy `evolution`/`subagents` stay parseable for old manifests).
export const PURGE_KEYS = ['memory', 'knowledge', 'jobs', 'evolution', 'subagents'] as const
export type PurgeKey = (typeof PURGE_KEYS)[number]

export type PluginManifest = z.infer<typeof PluginManifestSchema>

// ── Zod schema (strict: unknown keys throw) ──

// Exported for the capabilityRegistry selfcheck's consumption-key mirror: the
// host's real capability keys (grep `capabilityEnabled` literals, the
// CAPABILITY_TOOL_SETS caps, and `capabilities.<key>` accesses) must all be
// schema-valid. Redundant host-history keys are kept; unknown keys still throw.
export const PluginCapabilitiesSchema = z
  .object({
    sessionContext: z.boolean().optional(),
    sessionAttachments: z.array(z.string()).optional(),
    promptAppendix: z.object({ template: z.string() }).optional(),
    artifacts: z.boolean().optional(),
    sessionFiles: z.boolean().optional(),
    inputMutex: z.boolean().optional(),
    composer: z.object({ draft: z.enum(['rw', 'ro']).optional(), attachments: z.boolean().optional() }).optional(),
    messageStream: z.boolean().optional(),
    todo: z.boolean().optional(),
    askUser: z.boolean().optional(),
    subagent: z.boolean().optional(),
    desktopBridge: z.array(z.string().regex(DESKTOP_BRIDGE_SLUG)).optional(),
    retrieval: z.boolean().optional(),
    knowledge: z.boolean().optional(),
    model: z.boolean().optional(),
    memory: z.object({ write: z.boolean() }).optional(),
    schedule: z.boolean().optional(),
    media: z.boolean().optional(),
    prompt: z.boolean().optional(),
    /**
     * Preferred chat model for a fresh install. Declared by a first-party
     * provider pack so the composer lands on it when the user
     * has never picked a model. The host only PREFERS it (lists it first); a
     * user choice (renderer lastChatModel / session override) always wins.
     */
    defaultModel: z
      .object({ providerId: z.string().min(1).max(120), modelId: z.string().min(1).max(200) })
      .optional(),
    /** Retained for old manifests; host no longer gates evolution/selfImprove on it. */
    selfImprove: z.boolean().optional(),
    windowsOps: z.boolean().optional(),
    web: z.boolean().optional(),
    browser: z.boolean().optional(),
    file: z.boolean().optional(),
    deck: z.boolean().optional(),
  })
  .strict()

export type PluginCapabilities = z.infer<typeof PluginCapabilitiesSchema>

// ── Zod schema (strict: unknown keys throw) ──

const PluginManifestSchema = z
  .object({
    id: z.string().regex(SAFE_SLUG),
    name: z.string().min(1).max(80),
    // Bilingual display. `name`/`description` (zh) are required/supported;
    // `nameEn`/`descriptionEn` (en) are optional and fall back to the zh
    // values in the UI when locale=en. UI prefers the en field when locale=en.
    description: z.string().max(400).optional(),
    nameEn: z.string().min(1).max(80).optional(),
    descriptionEn: z.string().max(400).optional(),
    version: z.string().regex(SEMVER),
    api: z.literal(2),
    bricks: z.array(z.enum(['provider', 'tools', 'ui', 'i18n'])).max(4).optional(),
    panes: z
      .record(
        z.enum(['output', 'evolution', 'composer', 'knowledge', 'automation']),
        z.enum(['replace', 'decorate']),
      )
      .optional(),
    permissions: z
      .array(z.enum(['net.https', 'events.subscribe', 'ui.pane']))
      .max(8)
      .optional(),
    inject: z.array(z.string()).max(8).optional(),
    // On-uninstall data cleanup keys (declarative purge). max 5 mirrors the
    // PURGE_KEYS whitelist length. Unknown keys throw (strict schema).
    purge: z.array(z.enum(PURGE_KEYS)).max(5).optional(),
    capabilities: PluginCapabilitiesSchema.optional(),
    // seat name → default pinned (before any user override in chrome.json).
    // Pack-declared defaults replace the old host-side DEFAULT_PINS table.
    pins: z.record(z.string(), z.boolean()).optional(),
    // Optional backend loader entrypoint override. When present it MUST be a
    // basename-only .js file (no path separators); the loader resolves it next
    // to plugin.json. Absent → the loader falls back to 'backend.js' when that
    // file exists. Defaults are applied in the loader, not here.
    backend: z
      .string()
      .regex(
        /^[a-zA-Z0-9._-]+\.js$/,
        'backend must be a basename-only .js file (no path separators)',
      )
      .optional(),
  })
  .strict()

// ── Helpers ──

export type SlugCollisionReason = 'active'

/**
 * Resolves whether `slug` collides with an active installed plugin dir.
 * Bundled seed slugs and tombstoned slugs are CLAIMABLE — bundled packs are
 * ordinary plugins; uninstalled.json is read only by seedPlugins (seed skip),
 * never a collision gate.
 *
 * Read failures are handled fail-closed: an unenumerable active root reports
 * a collision (reject) rather than silently letting a possibly-conflicting
 * slug through. A missing dataRoot/active root is a definite empty (no active
 * plugins) and is NOT a collision.
 */
export function slugCollisionReason(dataRoot: string, slug: string): SlugCollisionReason | null {
  const root = pluginsRoot(dataRoot)

  // Active installed plugin dir.
  if (!existsSync(root)) return null // definite empty: no active plugins
  try {
    if (existsSync(join(root, slug))) return 'active'
  } catch {
    return 'active' // ambiguous → fail closed
  }
  return null
}

/** True when `slug` collides with an active plugin dir. */
export function slugCollides(dataRoot: string, slug: string): boolean {
  return slugCollisionReason(dataRoot, slug) !== null
}

/**
 * Parses raw unknown input into a PluginManifest. Throws on invalid/missing
 * schema (including extra unknown keys, because the schema is strict).
 */
export function parsePluginManifest(raw: unknown): PluginManifest {
  return PluginManifestSchema.parse(raw)
}

/** Human-readable one-line summary of the first 5 zod issues. */
export function formatZodIssues(e: z.ZodError): string {
  return e.issues
    .slice(0, 5)
    .map((i) => (i.path.join('.') || '(root)') + ': ' + i.message)
    .join('; ')
}

// Exact-content parse cache: keyed on raw UTF-8 text to guarantee zero staleness.
// Max 256 entries, evicting oldest on overflow.
const pluginManifestCache = new Map<string, { ok: true; value: PluginManifest } | { ok: false; err: string }>()
const PLUGIN_MANIFEST_CACHE_MAX_SIZE = 256

function addToPluginManifestCache(key: string, entry: { ok: true; value: PluginManifest } | { ok: false; err: string }): void {
  if (pluginManifestCache.size >= PLUGIN_MANIFEST_CACHE_MAX_SIZE) {
    const firstKey = pluginManifestCache.keys().next().value
    if (firstKey !== undefined) {
      pluginManifestCache.delete(firstKey)
    }
  }
  pluginManifestCache.set(key, entry)
}

/**
 * Reads + parses plugin.json from a plugin dir. Returns the failure TEXT
 * instead of swallowing it: 'plugin.json missing' when absent, a formatted
 * zod summary on schema failure, the raw error message on other failures,
 * or null when the manifest is valid. Never throws.
 */
export function readPluginManifestFailure(pluginDir: string): string | null {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return 'plugin.json missing'
  let raw: string | null = null
  try {
    raw = readFileSync(p, 'utf-8')
    const cached = pluginManifestCache.get(raw)
    if (cached) {
      return cached.ok ? null : cached.err
    }
    const parsedRaw = JSON.parse(raw) as unknown
    const value = PluginManifestSchema.parse(parsedRaw)
    addToPluginManifestCache(raw, { ok: true, value })
    return null
  } catch (e) {
    const err = e instanceof z.ZodError ? formatZodIssues(e) : e instanceof Error ? e.message : String(e)
    if (raw !== null) addToPluginManifestCache(raw, { ok: false, err })
    return err
  }
}

/**
 * Reads + parses plugin.json from a plugin dir. Returns null when the file is
 * missing or fails schema validation. Never throws. (For the failure TEXT,
 * see readPluginManifestFailure.)
 */
export function readPluginManifestFile(pluginDir: string): PluginManifest | null {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return null
  try {
    const raw = readFileSync(p, 'utf-8')
    const cached = pluginManifestCache.get(raw)
    if (cached) {
      if (cached.ok) return structuredClone(cached.value)
      return null
    }
    const parsedRaw = JSON.parse(raw) as unknown
    const result = PluginManifestSchema.parse(parsedRaw)
    addToPluginManifestCache(raw, { ok: true, value: result })
    return structuredClone(result)
  } catch {
    return null
  }
}

/**
 * Does this pack have at least one brick file on disk? A brick file is
 * provider.json, tools.json, or ui/client.js. Used to reject empty packs.
 */
export function userPackHasBrick(pluginDir: string): boolean {
  if (existsSync(join(pluginDir, 'provider.json'))) return true
  if (existsSync(join(pluginDir, 'tools.json'))) return true
  if (existsSync(join(pluginDir, 'ui', 'client.js'))) return true
  return false
}

/**
 * Resolves the effective bricks for a pack: from the manifest's `bricks`
 * field when present, otherwise inferred from files on disk. Returns null when
 * no bricks can be determined (empty pack).
 */
export function resolveBricks(pluginDir: string, manifest: PluginManifest): string[] | null {
  const declared = manifest.bricks
  if (declared && declared.length > 0) return declared as string[]
  const inferred: string[] = []
  if (existsSync(join(pluginDir, 'provider.json'))) inferred.push('provider')
  if (existsSync(join(pluginDir, 'tools.json'))) inferred.push('tools')
  if (existsSync(join(pluginDir, 'ui', 'client.js'))) inferred.push('ui')
  return inferred.length > 0 ? inferred : null
}

/**
 * When `bricks` is declared, those brick files MUST exist on disk. Returns
 * false if any declared brick is missing.
 */
export function declaredBricksPresent(pluginDir: string, manifest: PluginManifest): boolean {
  const declared = manifest.bricks
  if (!declared || declared.length === 0) return true
  for (const b of declared) {
    const hasStandardProviderUi =
      declared.includes('provider') && existsSync(join(pluginDir, 'provider.json'))
    if (b === 'provider' && !existsSync(join(pluginDir, 'provider.json'))) return false
    if (b === 'tools' && !existsSync(join(pluginDir, 'tools.json'))) return false
    if (b === 'ui' && !existsSync(join(pluginDir, 'ui', 'client.js')) && !hasStandardProviderUi) return false
  }
  return true
}

/**
 * Validates a disk plugin dir for load. Returns null when the
 * pack should not load (missing manifest, invalid schema, id/slug mismatch, no
 * brick). The returned manifest is guaranteed valid.
 *
 * Disk rule: directory slug MUST equal manifest.id AND be a SAFE_SLUG.
 * Slug-collision protection (active) is enforced at author/import time via
 * slugCollides, not at load.
 */
export function readUserPluginRow(
  pluginDir: string,
  slug: string,
): PluginManifest | null {
  const manifest = readPluginManifestFile(pluginDir)
  if (!manifest) return null
  if (manifest.id !== slug) return null
  if (!SAFE_SLUG.test(slug)) return null
  if (!declaredBricksPresent(pluginDir, manifest)) return null
  // A user disk pack must have at least one brick file on disk.
  const hasBricks = resolveBricks(pluginDir, manifest)
  if (!hasBricks) return null
  return manifest
}
