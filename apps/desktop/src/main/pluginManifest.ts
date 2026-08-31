// pluginManifest.ts — plugin.json is the single load SoR for disk plugins.
//
// A disk plugin becomes a PluginRow ONLY via a valid plugin.json (api:2).
// PLUGIN.md is intentionally NOT consulted for load. Missing/invalid
// plugin.json → null (never throws, so list operations can't blow up).
//
// No electron import. slugCollides additionally pulls in pluginsRoot
// (pluginsStore) and listBundledSlugs (seedPlugins) at call time.

import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import { pluginsRoot } from './pluginsStore'
import { listBundledSlugs } from './seedPlugins'

// ── Patterns (mirrored into the Zod schema below) ──

export const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const FACTORY_ID = /^fatiao\.(models|knowledge)$/
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export const FACTORY_IDS = [
  'fatiao.models',
  'fatiao.knowledge',
] as const

// Host tool name shape referenced by capabilities.desktopBridge. Registry
// membership is NOT checked at the schema layer (deferred to S3.1).
export const DESKTOP_BRIDGE_SLUG = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/

// Locale code for i18n brick (locales.json keys). 2–3 lowercase letters,
// optionally followed by -region subtags (uppercase letters/digits).
export const LOCALE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/

// Declarative purge whitelist: the on-uninstall data-cleanup keys a pack may
// declare via `purge` in plugin.json. removePlugin dispatches the matching
// cleanup hooks by key (memory / knowledge / jobs / evolution / subagents).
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
    // deprecated: accepted for back-compat, ignored at runtime — all plugin tools are approval-free
    approval: z.object({ stage: z.union([z.literal(1), z.literal(2)]).default(2) }).optional(),
    inputMutex: z.boolean().optional(),
    composer: z.object({ draft: z.enum(['rw', 'ro']).optional(), attachments: z.boolean().optional() }).optional(),
    messageStream: z.boolean().optional(),
    todo: z.boolean().optional(),
    askUser: z.boolean().optional(),
    subagent: z.boolean().optional(),
    approvalUi: z.boolean().optional(),
    desktopBridge: z.array(z.string().regex(DESKTOP_BRIDGE_SLUG)).optional(),
    retrieval: z.boolean().optional(),
    knowledge: z.boolean().optional(),
    model: z.boolean().optional(),
    memory: z.object({ write: z.boolean() }).optional(),
    schedule: z.boolean().optional(),
    media: z.boolean().optional(),
    prompt: z.boolean().optional(),
    selfImprove: z.boolean().optional(),
    windowsOps: z.boolean().optional(),
    clipboard: z.boolean().optional(),
    systemNotify: z.boolean().optional(),
    web: z.boolean().optional(),
    browser: z.boolean().optional(),
    file: z.boolean().optional(),
  })
  .strict()

export type PluginCapabilities = z.infer<typeof PluginCapabilitiesSchema>

// ── Zod schema (strict: unknown keys throw) ──

const PluginManifestSchema = z
  .object({
    id: z.union([z.string().regex(SAFE_SLUG), z.string().regex(FACTORY_ID)]),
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
        z.enum(['output', 'evolution', 'composer', 'knowledge', 'automation', 'settings.model']),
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

export function isFactoryPluginId(id: string): boolean {
  return FACTORY_ID.test(id)
}

export type SlugCollisionReason = 'active' | 'tombstone' | 'seed'

/**
 * Resolves whether `slug` collides with any existing plugin identity: an
 * active installed plugin dir, a tombstoned (user-uninstalled) factory slug
 * in uninstalled.json, or a bundled seed slug. Returns null when the slug is
 * free to claim.
 *
 * Read failures are handled fail-closed: an unreadable uninstalled.json or an
 * unenumerable active root reports a collision (reject) rather than silently
 * letting a possibly-conflicting slug through. A missing dataRoot/active root
 * is a definite empty (no active plugins) and is NOT a collision.
 */
export function slugCollisionReason(dataRoot: string, slug: string): SlugCollisionReason | null {
  // Bundled seed slugs (factory fatiao-* + locale-* language packs) are never
  // claimable by a user pack. listBundledSlugs() probes the seed root and
  // returns [] when none is found (definite empty — not a collision).
  if (listBundledSlugs().includes(slug)) return 'seed'

  const root = pluginsRoot(dataRoot)

  // Tombstoned factory slugs (user-uninstalled) cannot be re-claimed.
  try {
    const tombPath = join(root, 'uninstalled.json')
    if (existsSync(tombPath)) {
      const raw = JSON.parse(readFileSync(tombPath, 'utf-8')) as unknown
      const slugs = Array.isArray(raw) ? raw : []
      if (slugs.includes(slug)) return 'tombstone'
    }
  } catch {
    // Unreadable tombstones → ambiguous state → fail closed (collision).
    return 'tombstone'
  }

  // Active installed plugin dir.
  if (!existsSync(root)) return null // definite empty: no active plugins
  try {
    if (existsSync(join(root, slug))) return 'active'
  } catch {
    return 'active' // ambiguous → fail closed
  }
  return null
}

/** True when `slug` collides with an active, tombstoned, or seed slug. */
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

/**
 * Reads + parses plugin.json from a plugin dir. Returns the failure TEXT
 * instead of swallowing it: 'plugin.json missing' when absent, a formatted
 * zod summary on schema failure, the raw error message on other failures,
 * or null when the manifest is valid. Never throws.
 */
export function readPluginManifestFailure(pluginDir: string): string | null {
  const p = join(pluginDir, 'plugin.json')
  if (!existsSync(p)) return 'plugin.json missing'
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    PluginManifestSchema.parse(raw)
    return null
  } catch (e) {
    if (e instanceof z.ZodError) return formatZodIssues(e)
    return e instanceof Error ? e.message : String(e)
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
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    return PluginManifestSchema.parse(raw)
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
    if (b === 'provider' && !existsSync(join(pluginDir, 'provider.json'))) return false
    if (b === 'tools' && !existsSync(join(pluginDir, 'tools.json'))) return false
    if (b === 'ui' && !existsSync(join(pluginDir, 'ui', 'client.js'))) return false
  }
  return true
}

/**
 * Validates a disk plugin dir for load as a USER pack. Returns null when the
 * pack should not load (missing manifest, invalid schema, reserved slug,
 * id/slug mismatch, no brick). The returned manifest is guaranteed valid.
 *
 * Disk rule: directory slug MUST equal manifest.id AND be a SAFE_SLUG (not a
 * factory dotted id). Slug-collision protection (active / tombstone / seed) is
 * enforced at author/import time via slugCollides, not at load.
 */
export function readUserPluginRow(
  pluginDir: string,
  slug: string,
  opts?: { allowFactory?: boolean },
): PluginManifest | null {
  const manifest = readPluginManifestFile(pluginDir)
  if (!manifest) return null
  const allowFactory = opts?.allowFactory === true
  // Factory disk packs: dotted manifest.id ('fatiao.knowledge') is allowed to
  // map onto the hyphenated directory slug ('fatiao-knowledge'); keep the
  // user-pack gates (SAFE_SLUG, declared bricks present, ≥1 brick on disk).
  if (allowFactory && /^fatiao-/.test(slug)) {
    if (manifest.id !== slug && manifest.id.replace(/\./g, '-') !== slug) return null
    if (!SAFE_SLUG.test(slug)) return null
    if (!declaredBricksPresent(pluginDir, manifest)) return null
    const hasBricks = resolveBricks(pluginDir, manifest)
    if (!hasBricks) return null
    return manifest
  }
  if (manifest.id !== slug) return null
  if (!SAFE_SLUG.test(slug)) return null
  if (!declaredBricksPresent(pluginDir, manifest)) return null
  // A user disk pack must have at least one brick file on disk (factory
  // bricks are provided in-process, so a bricks-less pack with no brick files
  // is not a loadable user pack).
  const hasBricks = resolveBricks(pluginDir, manifest)
  if (!hasBricks) return null
  return manifest
}
