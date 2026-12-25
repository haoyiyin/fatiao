/**
 * Steam workshop install — one IPC installs a listed item onto existing SoR.
 * Fail-closed: every failure throws WorkshopError or a plain Error and never
 * leaves a partial dest (stores already fail-closed).
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from '../pluginHost/pluginErrors'
import { comparePkgVersions } from './workshopVersion'
import {
  getWorkshopClientAsync,
  isSteamArchUnsupported,
  isHelperMode,
  isSteamArchUnsupportedAsync,
  E_STEAM_HELPER_MISSING,
  E_STEAM_HELPER_CRASHED,
  parsePublishedFileId,
  itemReadyToImport,
  yieldToEventLoop,
  type AsyncWorkshopClient,
  type WorkshopKind,
} from './steamClient'
import {
  clearSkillTombstone,
  findSkillDirBySlug,
  importSkillDir,
  isSafeSlug as isSafeSkillSlug,
  listSkills,
  parseFrontmatter,
  readUninstalledSkillSlugs,
  removeSkill,
  setSkillEnabled,
} from '../skillsStore'
import {
  clearPluginTombstone,
  getPlugin,
  importPluginDir,
  listEnabledPluginProviders,
  listPlugins,
  pluginsRoot,
  resolvePluginDir,
  setPluginDisabledKey,
  isSafeSlug as isSafePluginSlug,
  parsePluginFrontmatter,
  readUninstalledPluginSlugs,
  removePlugin,
} from '../pluginsStore'
import { pluginProviderId } from '../pluginProviders'
import { DEFAULT_BOT_ID, assertSafeBotId, type BotRecord } from '../bots/types'
import { RETIRED_BUNDLED_SLUGS } from '../seedPlugins'
import { createBot, getBot, updateBot, isReservedBotId, botSkillsDir } from '../bots/store'
import { sanitizeBotAvatar, sanitizeBotDefaultModel, BOT_PACKAGE_MARKER, BOT_PACKAGE_VERSION, redactBotText, type BotWorkshopManifest } from './workshopPublish'

/**
 * Provider ids that can actually be resolved on THIS machine: pi's runtime
 * providers (builtins + custom_* + plugin_*) at the moment of import. A bot's
 * published `defaultModel` is only adopted when its provider exists here;
 * `undefined` means "could not ask" and disables the filter (never silently
 * drops a model just because the runtime was not ready).
 */
async function collectAvailableProviderIds(dataRoot: string): Promise<Set<string> | undefined> {
  try {
    const { getModelAuthRuntime } = await import('../agent/modelAuth')
    const runtime = await getModelAuthRuntime()
    const ids = new Set<string>()
    for (const provider of runtime.getProviders()) ids.add(provider.id)
    return ids
  } catch {
    return undefined
  }
}

export type InstallResult = {
  status: 'installed' | 'already_installed' | 'downloading'
  /** Absent for 'downloading' — Steam has not resolved the package yet. */
  slug?: string
  itemId: string
  row?: unknown
  pluginsChanged?: boolean
}

export type UnsubscribeResult = {
  status: 'unsubscribed' | 'not_subscribed'
  slug?: string
  itemId: string
}

export class WorkshopError extends Error {
  fatiaoCode: string
  agreementUrl?: string
  constructor(code: string, message: string, agreementUrl?: string) {
    super(message)
    this.name = 'WorkshopError'
    this.fatiaoCode = code
    if (agreementUrl) this.agreementUrl = agreementUrl
  }
}

export const WORKSHOP_NEEDS_AGREEMENT_CODE = 'E_WORKSHOP_NEEDS_AGREEMENT'
export const WORKSHOP_NOT_OWNER_CODE = 'E_WORKSHOP_NOT_OWNER'

/** Map a helper-host spawn/rpc rejection to a WorkshopError, or rethrow. */
export function rethrowHelperError(err: unknown): never {
  const code = (err as { code?: unknown })?.code
  if (isHelperMode() && (code === E_STEAM_HELPER_MISSING || code === E_STEAM_HELPER_CRASHED)) {
    throw new WorkshopError(
      code,
      (err as { message?: string })?.message ?? 'Steam helper unavailable',
    )
  }
  throw err
}

/** Throw the right WorkshopError when no client is available (helper or not). */
export async function throwSteamUnavailable(): Promise<never> {
  if (isHelperMode()) {
    if (await isSteamArchUnsupportedAsync()) {
      throw new WorkshopError(
        'E_STEAM_ARCH_UNSUPPORTED',
        'Steam workshop requires x64 Electron on ARM64 Windows (Unsupported OS: win32 arm64)',
      )
    }
    throw new WorkshopError('E_STEAM_UNAVAILABLE', 'Steam is not running')
  }
  if (isSteamArchUnsupported()) {
    throw new WorkshopError(
      'E_STEAM_ARCH_UNSUPPORTED',
      'Steam workshop requires x64 Electron on ARM64 Windows (Unsupported OS: win32 arm64)',
    )
  }
  throw new WorkshopError('E_STEAM_UNAVAILABLE', 'Steam is not running')
}

export function isWorkshopAgreementError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '')
  return (
    /needsToAcceptAgreement/i.test(msg) ||
    /UserNeedsToAcceptWorkshopLegalAgreement/i.test(msg) ||
    /workshoplegalagreement/i.test(msg)
  )
}

const POLL_INTERVAL_MS = 1000
const POLL_TIMEOUT_MS = 120_000

import { lstatSync } from 'node:fs'

export type PollItemReadyOpts = {
  deadlineMs?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

/**
 * Poll Steam until a subscribed item's content is ready to import.
 * Returns the install folder, or null when the budget runs out — the caller
 * treats that as "still downloading": the subscribe+download registration
 * already succeeded and syncWorkshopSubscriptions() owns the eventual import.
 */
export async function pollItemReady(
  steam: AsyncWorkshopClient,
  id: bigint,
  opts: PollItemReadyOpts = {},
): Promise<{ folder: string } | null> {
  const intervalMs = opts.intervalMs ?? POLL_INTERVAL_MS
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = Date.now() + (opts.deadlineMs ?? POLL_TIMEOUT_MS)
  while (Date.now() < deadline) {
    const state = await steam.workshop.state(id)
    const candidate = await steam.workshop.installInfo(id)
    if (itemReadyToImport(state) && candidate?.folder) return candidate
    await sleep(intervalMs)
  }
  return null
}

// ── Workshop subscriptions map (SoR: agent/workshop-subscriptions.json) ──
// itemId (decimal string) -> { kind, slug }. Persists slug so unsubscribe
// can remove the local SoR copy even when Steam installInfo is gone.
function subscriptionsPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'workshop-subscriptions.json')
}
type SubEntry = { kind: WorkshopKind; slug: string; sig?: string }
export function readSubscriptions(dataRoot: string): Record<string, SubEntry> {
  const p = subscriptionsPath(dataRoot)
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, SubEntry> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^\d+$/.test(k)) continue
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as { kind?: unknown; slug?: unknown; sig?: unknown }
      if (
        (rec.kind !== 'skill' && rec.kind !== 'plugin' && rec.kind !== 'bot') ||
        typeof rec.slug !== 'string'
      ) {
        continue
      }
      let isSafe: boolean
      if (rec.kind === 'skill') isSafe = isSafeSkillSlug(rec.slug)
      else if (rec.kind === 'plugin') isSafe = isSafePluginSlug(rec.slug)
      else {
        // A bot slug is the local bot id: assertSafeBotId enforces [A-Za-z0-9_-]{1,64}
        try {
          isSafe = assertSafeBotId(rec.slug) === rec.slug
        } catch {
          isSafe = false
        }
      }
      if (!isSafe) continue
      const entry: SubEntry = { kind: rec.kind, slug: rec.slug }
      // Old files (no sig) stay valid: pass sig through only when present.
      if (typeof rec.sig === 'string' && rec.sig) entry.sig = rec.sig
      out[k] = entry
    }
    return out
  } catch {
    return {}
  }
}
export function writeSubscription(dataRoot: string, itemId: string, entry: SubEntry): void {
  const map = readSubscriptions(dataRoot)
  map[itemId] = entry
  const target = subscriptionsPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
  renameSync(tmp, target)
}
function removeSubscription(dataRoot: string, itemId: string): void {
  const map = readSubscriptions(dataRoot)
  if (!(itemId in map)) return
  delete map[itemId]
  const target = subscriptionsPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
  renameSync(tmp, target)
}

// ── Locally unsubscribed bot items ──
// Steam is the other half of the subscription: unsubscribing while offline (or
// with the helper down) removes the local map entry, but Steam still hands the
// item back on the next `getSubscribedItems()`. Without this memory the next
// sync would treat it as a brand-new bot and clone a duplicate. Persisted, so
// the guarantee survives a restart between "offline unsubscribe" and "online sync".
function unsubscribedBotsPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'workshop-unsubscribed-bots.json')
}
export function readUnsubscribedBotItems(dataRoot: string): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(unsubscribedBotsPath(dataRoot), 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(raw.filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id)))
  } catch {
    return new Set()
  }
}
function writeUnsubscribedBotItems(dataRoot: string, ids: Set<string>): void {
  const target = unsubscribedBotsPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify([...ids].sort(), null, 2), 'utf-8')
  renameSync(tmp, target)
}
function markBotUnsubscribed(dataRoot: string, itemId: string): void {
  const ids = readUnsubscribedBotItems(dataRoot)
  if (ids.has(itemId)) return
  ids.add(itemId)
  writeUnsubscribedBotItems(dataRoot, ids)
}
function clearBotUnsubscribed(dataRoot: string, itemId: string): void {
  const ids = readUnsubscribedBotItems(dataRoot)
  if (!ids.delete(itemId)) return
  writeUnsubscribedBotItems(dataRoot, ids)
}



/**
 * Park a dir out of the way before reinstall. Old install survives until the
 * new copy succeeds, then the caller rmSync's it.
 */
function parkDir(absPath: string): string {
  const parked = absPath + '.bak-' + Date.now()
  renameSync(absPath, parked)
  return parked
}

/** Local structural view of the steamworks.js client — do not touch steamClient.ts. */
type WorkshopClient = {
  workshop: {
    subscribe: (id: bigint) => Promise<void>
    unsubscribe: (id: bigint) => Promise<void>
    download: (id: bigint, highPriority: boolean) => void
    state: (id: bigint) => number
    installInfo: (id: bigint) => { folder: string } | null
    getSubscribedItems: () => bigint[]
  }
}

/**
 * Copy the parked package's USER STATE back onto the freshly imported copy:
 * config.json (secrets) and data/ (the pack's own runtime store — memory entries,
 * harness history, ...). Both belong to the user, so a workshop update must never
 * destroy them. Absent pieces are skipped, so this is safe for packs without data.
 */
export function restoreParkedPluginState(parked: string, dest: string): void {
  const parkedCfg = join(parked, 'config.json')
  if (existsSync(parkedCfg)) copyFileSync(parkedCfg, join(dest, 'config.json'))
  const parkedData = join(parked, 'data')
  if (existsSync(parkedData)) cpSync(parkedData, join(dest, 'data'), { recursive: true })
}

/**
 * FIX 10 (update half): release a loaded pack backend BEFORE its directory is
 * renamed away. sqlite on win32 opens without FILE_SHARE_DELETE, so parkDir's
 * renameSync can fail (EPERM/EBUSY) while the pack still holds its DB file.
 * Generic + fail-soft: no loaded backend → no-op; a throwing disposer is logged
 * (the import below still decides success/failure).
 */
async function deactivateBeforeReplace(slug: string): Promise<void> {
  try {
    const rt = await import('../pluginRuntime')
    await rt.deactivatePackBackend(slug)
  } catch (err) {
    console.warn(`[workshop] backend dispose before replacing ${slug} failed:`, err)
  }
}

/**
 * FIX 11: bring a freshly imported/updated pack backend live in THIS process.
 * loadEnabledPackBackends only runs at boot, so without this the new pack's UI
 * (`ctx.host.call`) fails with 'plugin backend not active' until a restart.
 * Fail-soft: a pack whose backend fails to load must not fail the install — the
 * next boot re-loads every enabled pack anyway. Skills have no backend.
 */
async function activateImportedPlugin(
  dataRoot: string,
  kind: WorkshopKind,
  slug: string,
): Promise<void> {
  if (kind !== 'plugin') return
  try {
    const rt = await import('../pluginRuntime')
    await rt.reloadPackBackend(dataRoot, slug)
  } catch (err) {
    console.warn(`[workshop] backend activation for ${slug} failed:`, err)
  }
}
export function hashPackageDir(packageRoot: string, marker: string): string {
  const h = createHash('sha256')
  const stack: string[] = ['']
  const files: string[] = []
  while (stack.length > 0) {
    const rel = stack.pop()!
    const dir = rel ? join(packageRoot, rel) : packageRoot
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const entRel = rel ? join(rel, ent.name) : ent.name
      const abs = join(packageRoot, entRel)
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        // Pack runtime state (<pack>/data) is user data, not package content: it
        // changes on every run, so including it would make every sync look
        // "changed" and re-import the pack forever.
        if (rel === '' && ent.name === 'data') continue
        stack.push(entRel)
      } else if (ent.isFile() && !ent.isSymbolicLink()) files.push(entRel)
    }
  }
  files.sort()
  for (const rel of files) {
    // Only hash the workshop-visible package (exclude secrets like config.json which we never stage)
    if (rel === 'config.json') continue
    h.update(rel + '\0')
    h.update(readFileSync(join(packageRoot, rel)))
    h.update('\0')
  }
  // marker name binds skill vs plugin
  h.update(marker)
  return h.digest('hex')
}

/**
 * Cheap change signature for a package dir: same walk/file set as
 * hashPackageDir (config.json excluded), but sha1 over rel + size + mtimeMs
 * only — file contents are never read.
 */
export function dirSignature(root: string, marker: string): string {
  const h = createHash('sha1')
  const stack: string[] = ['']
  const files: string[] = []
  while (stack.length > 0) {
    const rel = stack.pop()!
    const dir = rel ? join(root, rel) : root
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const entRel = rel ? join(rel, ent.name) : ent.name
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        // Same exclusion as hashPackageDir so the two file sets stay identical.
        if (rel === '' && ent.name === 'data') continue
        stack.push(entRel)
      } else if (ent.isFile() && !ent.isSymbolicLink()) files.push(entRel)
    }
  }
  files.sort()
  for (const rel of files) {
    // Match hashPackageDir's file set exactly (secrets like config.json never staged)
    if (rel === 'config.json') continue
    const st = statSync(join(root, rel))
    h.update(rel + '\0')
    h.update(String(st.size) + '\0' + String(st.mtimeMs) + '\0')
  }
  // marker name binds skill vs plugin (same as hashPackageDir)
  h.update(marker)
  return h.digest('hex')
}

/** Best-effort dirSignature: '' when the walk fails (dir vanished, perms). */
function tryDirSignature(root: string, marker: string): string {
  try {
    return dirSignature(root, marker)
  } catch {
    return ''
  }
}

/**
 * Best-effort import failures used to be silent; a subscribed pack that can
 * never import (e.g. a workshop copy the current manifest validation rejects)
 * then silently re-hashes on every sync. Warn once per (item, slug, message).
 */
const importFailureWarned = new Set<string>()
function warnImportFailure(itemId: string, slug: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err)
  const key = `${itemId}:${slug}:${msg}`
  if (importFailureWarned.has(key)) return
  importFailureWarned.add(key)
  console.warn(`[workshop] import failed ${slug} (item ${itemId}): ${msg}`)
}

/**
 * Process-level memo for hashPackageDir keyed by the cheap dir signature.
 * Some subscribed factory packs fail manifest validation on import (stale
 * workshop copies), so their content hash would be recomputed on EVERY sync —
 * 2.3s for a 939MB pack. The signature says whether the tree moved; only then
 * is the content re-hashed.
 */
const packageHashMemo = new Map<string, { sig: string; hash: string }>()

function hashPackageDirCached(root: string, marker: string): string {
  const sig = tryDirSignature(root, marker)
  const key = `${root}\0${marker}`
  if (sig) {
    const hit = packageHashMemo.get(key)
    if (hit && hit.sig === sig) return hit.hash
  }
  const hash = hashPackageDir(root, marker)
  if (sig) packageHashMemo.set(key, { sig, hash })
  return hash
}

/**
 * Package root = marker at folder root, else exactly one real (non-symlink)
 * child dir that has the marker. No deep walk.
 */
export function resolvePackageRoot(folder: string, marker: string): string | null {
  try {
    if (existsSync(join(folder, marker))) return folder
    const children = readdirSync(folder, { withFileTypes: true }).filter(
      (ent) => ent.isDirectory() && !ent.isSymbolicLink(),
    )
    if (children.length !== 1) return null
    const child = join(folder, children[0].name)
    return existsSync(join(child, marker)) ? child : null
  } catch {
    return null
  }
}

/**
 * Nested child (staged as <slug>/MARKER) may be any safe slug, including digits.
 * Marker at the Steam content root is a publishedFileId folder — refuse all-digit
 * basename and fall back to frontmatter name.
 */
export function derivePackageSlug(
  packageRoot: string,
  steamFolder: string,
  marker: string,
  isSkill: boolean,
): string | null {
  const isSafeSlug = isSkill ? isSafeSkillSlug : isSafePluginSlug
  const nested = resolve(packageRoot) !== resolve(steamFolder)
  const base = basename(packageRoot)
  if (isSafeSlug(base) && (nested || !/^\d+$/.test(base))) return base
  let name: string | undefined
  try {
    if (isSkill) {
      name = parseFrontmatter(readFileSync(join(packageRoot, marker), 'utf-8')).name
    } else {
      const m = JSON.parse(readFileSync(join(packageRoot, marker), 'utf-8')) as {
        id?: unknown
        name?: unknown
      }
      name = typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : undefined
    }
  } catch {
    name = undefined
  }
  if (name && isSafeSlug(name) && !/^\d+$/.test(name)) return name
  return null
}



/**
 * Validate a bot package before import: reject symlinks anywhere in tree,
 * verify version === 1, safe name/avatar/slugs, reject retired host-integrated plugins.
 */
function validateBotPackage(packageRoot: string, existingBotId?: string): void {
  // Reject symlinks anywhere in the staged tree
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const dir = rel ? join(packageRoot, rel) : packageRoot
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(packageRoot, rel ? join(rel, ent.name) : ent.name)
      if (lstatSync(abs).isSymbolicLink()) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `bot package contains a symlink: ${rel ? join(rel, ent.name) : ent.name}`)
      }
      if (ent.isDirectory()) stack.push(rel ? join(rel, ent.name) : ent.name)
    }
  }

  // Read and validate bot.json with try/catch + plain-object check
  const botJsonPath = join(packageRoot, BOT_PACKAGE_MARKER)
  if (!existsSync(botJsonPath)) {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'bot package missing bot.json')
  }
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(botJsonPath, 'utf-8')) as Record<string, unknown>
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new WorkshopError('E_WORKSHOP_INVALID', 'bot.json must be a plain object')
    }
  } catch (err) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `bot.json parse error: ${err instanceof Error ? err.message : String(err)}`)
  }
  const rec = manifest as {
    version?: unknown
    name?: unknown
    avatar?: unknown
    enabledSkills?: unknown
    enabledPlugins?: unknown
  }

  if ((rec.version ?? null) !== BOT_PACKAGE_VERSION) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `bot package version ${(rec.version ?? 'undefined')} != expected ${BOT_PACKAGE_VERSION}`)
  }

  if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'bot name must be a non-empty string')
  }

  // Avatar: only allow preset key / emoji / data:image URL, strip local paths
  const sanitizedAvatar = sanitizeBotAvatar(manifest.avatar)
  if (manifest.avatar !== undefined && sanitizedAvatar === undefined) {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'bot avatar contains local path or invalid format')
  }

  // Skill slugs: must be safe
  if (Array.isArray(manifest.enabledSkills)) {
    for (const slug of manifest.enabledSkills) {
      if (typeof slug !== 'string' || !isSafeSkillSlug(slug)) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `invalid skill slug: ${JSON.stringify(slug)}`)
      }
    }
  } else {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'enabledSkills must be an array')
  }

  // Plugin slugs: must be safe and not a retired host-integrated pack.
  if (Array.isArray(manifest.enabledPlugins)) {
    for (const slug of manifest.enabledPlugins) {
      if (typeof slug !== 'string' || !isSafePluginSlug(slug)) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `invalid plugin slug: ${JSON.stringify(slug)}`)
      }
      if (RETIRED_BUNDLED_SLUGS.has(slug)) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `retired host-integrated plugin not allowed in bot: ${slug}`)
      }
    }
  } else {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'enabledPlugins must be an array')
  }

  // Never overwrite DEFAULT_BOT_ID or unrelated existing bot
  if (existingBotId === DEFAULT_BOT_ID) {
    throw new WorkshopError('E_WORKSHOP_INVALID', 'cannot update default bot via workshop')
  }
}

/**
 * Import a bot workshop package: create/update bot record, import skills/plugins,
 * enable them for this bot only. Returns installed bot + changed flags.
 */
export async function importBotWorkshopPackage(
  dataRoot: string,
  packageRoot: string,
  opts?: { existingBotId?: string; availableProviderIds?: ReadonlySet<string> },
): Promise<{
  botId: string
  bot: BotRecord
  importedSkills: string[]
  installedPlugins: string[]
  pluginsChanged: boolean
}> {
  const { existingBotId, availableProviderIds } = opts ?? {}

  // Validate package structure
  validateBotPackage(packageRoot, existingBotId)

  const botJsonPath = join(packageRoot, BOT_PACKAGE_MARKER)
  const manifest = JSON.parse(readFileSync(botJsonPath, 'utf-8')) as BotWorkshopManifest

  let bot: BotRecord
  const existingBot = existingBotId ? getBot(dataRoot, existingBotId) : null

  if (existingBot) {
    // Update existing bot - sanitize defaultModel via sanitizeBotDefaultModel
    const patch: Record<string, unknown> = {
      name: redactBotText(manifest.name),
      touch: true,
    }
    if (manifest.avatar !== undefined) {
      const sanitized = sanitizeBotAvatar(manifest.avatar)
      if (sanitized !== undefined) patch.avatar = sanitized
    }
    if (manifest.soul !== undefined) {
      patch.soul = redactBotText(manifest.soul)
    }
    if (manifest.defaultModel !== undefined) {
      const sanitized = sanitizeBotDefaultModel(manifest.defaultModel)
      patch.defaultModel =
        sanitized &&
        !sanitized.providerId.startsWith('custom_') &&
        (!availableProviderIds || availableProviderIds.has(sanitized.providerId))
          ? sanitized
          : null
    }
    bot = updateBot(dataRoot, existingBot.id, patch as any)
  } else {
    // Fresh install: let createBot auto-generate unique bot-* id to avoid collision with "default" or existing bots
    const defaultModel = (() => {
      if (!manifest.defaultModel) return null
      const sanitized = sanitizeBotDefaultModel(manifest.defaultModel)
      if (!sanitized) return null
      // Strip custom_* providers or providers not in available list
      if (sanitized.providerId.startsWith('custom_')) return null
      if (availableProviderIds && !availableProviderIds.has(sanitized.providerId)) return null
      return sanitized
    })()

    bot = createBot(dataRoot, {
      name: redactBotText(manifest.name),
      avatar: manifest.avatar ? sanitizeBotAvatar(manifest.avatar) ?? undefined : undefined,
      soul: manifest.soul ? redactBotText(manifest.soul) : undefined,
      defaultModel,
    })
  }

  // Import skills into bot's isolated skills dir
  const importedSkills: string[] = []
  const skillsDir = botSkillsDir(dataRoot, bot.id)
  mkdirSync(skillsDir, { recursive: true })

  for (const slug of manifest.enabledSkills) {
    const srcDir = join(packageRoot, 'skills', slug)
    if (!existsSync(srcDir)) continue
    try {
      importSkillDir(dataRoot, srcDir, { preferredSlug: slug, botId: bot.id })
      importedSkills.push(slug)
    } catch (err) {
      console.warn(`[workshop] failed to import skill ${slug} for bot ${bot.id}:`, err instanceof Error ? err.message : String(err))
    }
  }

  // Install/enable plugins for this bot
  const installedPlugins: string[] = []
  const pluginsRootDir = pluginsRoot(dataRoot)
  mkdirSync(pluginsRootDir, { recursive: true })

  let pluginsChanged = false
  for (const slug of manifest.enabledPlugins) {
    const srcDir = join(packageRoot, 'plugins', slug)
    if (!existsSync(srcDir)) continue

    const destDir = join(pluginsRootDir, slug)
    const alreadyInstalled = existsSync(destDir)

    if (!alreadyInstalled) {
      // Install fresh via importPluginDir (validates manifest, strips symlinks, clears tombstones)
      try {
        importPluginDir(dataRoot, srcDir, { preferredSlug: slug })
        pluginsChanged = true
      } catch (err) {
        console.warn(`[workshop] failed to install plugin ${slug} for bot ${bot.id}:`, err instanceof Error ? err.message : String(err))
        continue
      }
    }
    // If already installed, DO NOT overwrite config.json/data/

    // Enable plugin for this bot (never mutate other bots)
    try {
      setPluginDisabledKey(dataRoot, slug, false, bot.id)
      installedPlugins.push(slug)
    } catch (err) {
      console.warn(`[workshop] failed to enable plugin ${slug} for bot ${bot.id}:`, err instanceof Error ? err.message : String(err))
    }

    // Activate backend if freshly installed
    if (!alreadyInstalled) {
      try {
        const rt = await import('../pluginRuntime')
        await rt.reloadPackBackend(dataRoot, slug)
      } catch (err) {
        console.warn(`[workshop] backend activation for ${slug} failed:`, err instanceof Error ? err.message : String(err))
      }
    }
  }

  return {
    botId: bot.id,
    bot,
    importedSkills,
    installedPlugins,
    pluginsChanged,
  }
}

async function installWorkshopItemInner(
  dataRoot: string,
  args: { itemId: string; kind: 'skill' | 'plugin' | 'bot'; reinstall?: boolean },
): Promise<InstallResult> {
  let steam: AsyncWorkshopClient | null
  try {
    steam = await getWorkshopClientAsync()
  } catch (err) {
    rethrowHelperError(err)
  }
  if (steam === null) throw await throwSteamUnavailable()

  let id: bigint
  try {
    id = parsePublishedFileId(args.itemId)
  } catch (err) {
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      err instanceof Error ? err.message : String(err),
    )
  }

  const isSkill = args.kind === 'skill'
  const marker = isSkill ? 'SKILL.md' : 'plugin.json'
  const isBot = args.kind === 'bot'

  await steam.workshop.subscribe(id)
  await steam.workshop.download(id, true)

  // Subscribe+download are already registered with Steam. If the content is
  // not on disk within the poll budget this is NOT an install failure — the
  // import is owned by syncWorkshopSubscriptions() (runs on the next panel
  // open / boot sync), so report "downloading" and keep the subscription.
  const info = await pollItemReady(steam, id)
  if (info === null) return { status: 'downloading', itemId: args.itemId }

  // Bot install path: different marker, no slug derivation from Steam folder
  if (isBot) {
    const botMarker = BOT_PACKAGE_MARKER
    const botPackageRoot = resolvePackageRoot(info.folder, botMarker)
    if (!botPackageRoot) {
      throw new WorkshopError('E_WORKSHOP_INVALID', 'workshop item is not a valid bot package')
    }

    // Read manifest to get bot id — validateBotPackage guards the raw parse
    // (a malformed or `null` bot.json is E_WORKSHOP_INVALID, never a TypeError).
    validateBotPackage(botPackageRoot)
    const botJsonPath = join(botPackageRoot, botMarker)
    const manifest = JSON.parse(readFileSync(botJsonPath, 'utf-8')) as { version?: unknown; name?: unknown }
    if (manifest.version !== BOT_PACKAGE_VERSION || typeof manifest.name !== 'string') {
      throw new WorkshopError('E_WORKSHOP_INVALID', 'invalid bot package manifest')
    }

    // Explicit install is the user overriding any earlier local unsubscribe.
    clearBotUnsubscribed(dataRoot, args.itemId)

    // Check subscription state BEFORE importing
    const subMap = readSubscriptions(dataRoot)
    const existingSub = subMap[args.itemId]

    // If already subscribed and bot exists, treat as installed
    if (existingSub?.kind === 'bot') {
      const existingBot = getBot(dataRoot, existingSub.slug)
      if (existingBot && !args.reinstall) {
        const sig = tryDirSignature(botPackageRoot, botMarker)
        writeSubscription(dataRoot, args.itemId, { kind: 'bot', slug: existingSub.slug, ...(sig ? { sig } : {}) })
        return { status: 'already_installed', slug: existingSub.slug, itemId: args.itemId }
      }
    }

    // Import bot package - pass existingBotId for updates and the set of
    // providers this machine can resolve (custom_* / missing packs dropped).
    let pluginsChanged = false
    const availableProviderIds = await collectAvailableProviderIds(dataRoot)
    const importOpts = {
      ...(existingSub?.kind === 'bot' && getBot(dataRoot, existingSub.slug) ? { existingBotId: existingSub.slug } : {}),
      ...(availableProviderIds ? { availableProviderIds } : {}),
    }
    const res = await importBotWorkshopPackage(dataRoot, botPackageRoot, importOpts)
    pluginsChanged = res.pluginsChanged
    const sig = tryDirSignature(botPackageRoot, botMarker)
    writeSubscription(dataRoot, args.itemId, { kind: 'bot', slug: res.botId, ...(sig ? { sig } : {}) })
    return { status: 'installed', slug: res.botId, itemId: args.itemId, pluginsChanged }
  }

  const packageRoot = resolvePackageRoot(info.folder, marker)
  if (!packageRoot) {
    throw new WorkshopError(
      isSkill ? 'E_WORKSHOP_INVALID' : PLUGIN_ERR.NEEDS_MANIFEST,
      isSkill
        ? 'workshop item is not a valid skill/plugin package'
        : PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST,
    )
  }

  const slug = derivePackageSlug(packageRoot, info.folder, marker, isSkill)
  if (!slug) {
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      'workshop item directory name is not a safe slug',
    )
  }

  // Retired host-integrated packs (memory/automation + the #117 host folds)
  // must never be reinstalled from the workshop: the host owns those
  // capabilities and a lingering Steam item must not resurrect a dead pack.
  if (!isSkill && RETIRED_BUNDLED_SLUGS.has(slug)) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `plugin '${slug}' is retired and cannot be installed from the workshop`)
  }

  // Deliberate install from the workshop panel clears the user's uninstall
  // tombstone: from here on the slug is wanted again — future seeds may
  // replant it and syncWorkshopSubscriptions resumes delivering updates.
  // (Auto paths never reach here for tombstoned slugs: autoSubscribe skips
  // them up front and the sync loop gates before import.)
  if (isSkill) clearSkillTombstone(dataRoot, slug)
  else clearPluginTombstone(dataRoot, slug)

  const existing = isSkill
    ? findSkillDirBySlug(dataRoot, slug)
    : getPlugin(dataRoot, slug)
  // Fingerprint dedup: if contents identical to what's already on disk, no write.
  if (existing) {
    const existingRoot = isSkill
      ? (existing as { path: string }).path
      : join(pluginsRoot(dataRoot), slug)
    try {
      const incomingHash = hashPackageDir(packageRoot, marker)
      const existingHash = hashPackageDir(existingRoot, marker)
      if (incomingHash === existingHash) {
        writeSubscription(dataRoot, args.itemId, {
          kind: args.kind,
          slug,
          sig: tryDirSignature(packageRoot, marker),
        })
        return { status: 'already_installed', slug, itemId: args.itemId }
      }
    } catch {
      // hashing is best-effort
    }
  }
  if (existing && !args.reinstall) {
    // Content was NOT verified equal here (hash mismatch or hash failure).
    // Do NOT record a sig: doing so would claim SoR == incoming and make the
    // next syncWorkshopSubscriptions fast path skip the park-overwrite that
    // would otherwise deliver the differing content. No sig -> next sync runs
    // the content hash gate as before.
    writeSubscription(dataRoot, args.itemId, { kind: args.kind, slug })
    return { status: 'already_installed', slug, itemId: args.itemId }
  }

  if (existing && args.reinstall) {
    // Park, import, commit: never delete the old install before a good copy.
    const originalPath = isSkill
      ? (existing as { path: string }).path
      : join(pluginsRoot(dataRoot), slug)
    // FIX 10: release the loaded backend first — a held sqlite handle can make
    // the rename below fail on Windows.
    if (!isSkill) await deactivateBeforeReplace(slug)
    const parked = parkDir(originalPath)
    try {
      const row = isSkill
        ? importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
        : importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })
      if (!isSkill) restoreParkedPluginState(parked, originalPath)
      rmSync(parked, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
      writeSubscription(dataRoot, args.itemId, {
        kind: args.kind,
        slug,
        sig: tryDirSignature(packageRoot, marker),
      })
      await activateImportedPlugin(dataRoot, args.kind, slug)
      return { status: 'installed', slug, itemId: args.itemId, row }
    } catch (err) {
      // Import failed: restore the old install if it left no dest behind.
      if (!existsSync(originalPath) && existsSync(parked)) {
        renameSync(parked, originalPath)
      }
      // FIX 11: the dispose above killed the old backend; if the old tree is
      // back on disk, bring it live again instead of leaving the pack dead
      // until the next restart.
      await activateImportedPlugin(dataRoot, args.kind, slug)
      throw err
    }
  }

  const row = isSkill
    ? importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
    : importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })
  writeSubscription(dataRoot, args.itemId, {
    kind: args.kind,
    slug,
    sig: tryDirSignature(packageRoot, marker),
  })
  await activateImportedPlugin(dataRoot, args.kind, slug)
  return { status: 'installed', slug, itemId: args.itemId, row }
}

export async function unsubscribeWorkshopItem(
  dataRoot: string,
  args: { itemId: string; kind: 'skill' | 'plugin' | 'bot' },
): Promise<UnsubscribeResult> {
  let id: bigint
  try {
    id = parsePublishedFileId(args.itemId)
  } catch (err) {
    throw new WorkshopError('E_WORKSHOP_INVALID', err instanceof Error ? err.message : String(err))
  }
  // Derive slug before Steam call: try live installInfo for both kinds, then persisted map.
  // This must happen before unsubscribe because after unsubscribe installInfo/folder may vanish.
  let slug: string | undefined
  let slugKind: WorkshopKind | undefined
  let steam: AsyncWorkshopClient | null = null
  try {
    steam = await getWorkshopClientAsync()
  } catch (err) {
    console.warn(
      `[workshop] unsubscribe helper unavailable (${(err as { message?: string })?.message ?? err}): proceeding to local delete`,
    )
  }
  if (steam !== null) {
    const probeKinds: Array<'skill' | 'plugin'> =
      args.kind === 'skill' ? ['skill', 'plugin'] : ['plugin', 'skill']
    for (const probe of probeKinds) {
      try {
        const marker = probe === 'skill' ? 'SKILL.md' : 'plugin.json'
        const isSkillProbe = probe === 'skill'
        const info = await steam.workshop.installInfo(id)
        if (info?.folder) {
          const root = resolvePackageRoot(info.folder, marker)
          if (root) {
            const derived = derivePackageSlug(root, info.folder, marker, isSkillProbe)
            if (derived) {
              slug = derived
              slugKind = probe
              break
            }
          }
        }
      } catch {
        // best-effort per probe
      }
    }
  }
  if (!slug) {
    const sub = readSubscriptions(dataRoot)[args.itemId]
    if (sub) {
      slug = sub.slug
      slugKind = sub.kind
    }
  }

  // Steam unsubscribe is best-effort: if Steam is off or the call fails we
  // still delete the local SoR copy and the subscription map so "退订" always
  // deletes. Only the legal-agreement error is surfaced as a WorkshopError.
  if (steam !== null) {
    try {
      await steam.workshop.unsubscribe(id)
    } catch (err) {
      if (isWorkshopAgreementError(err)) {
        throw new WorkshopError(
          WORKSHOP_NEEDS_AGREEMENT_CODE,
          '请先在 Steam 接受工坊法律协议',
          'https://steamcommunity.com/sharedfiles/workshoplegalagreement',
        )
      }
      console.warn(`[workshop] unsubscribe Steam failed (continuing to local delete): ${err instanceof Error ? err.message : String(err)}`)
    }
  } else {
    console.warn('[workshop] unsubscribe without Steam: proceeding to local delete')
  }

  removeSubscription(dataRoot, args.itemId)

  // Bot unsubscribe: NEVER delete local bot, sessions, memory, skills, or plugins!
  // Only remove subscription entry from map. Remember the item id locally: if
  // Steam was offline, the still-active subscription would otherwise be
  // re-imported as a NEW bot on the next sync.
  if (args.kind === 'bot') {
    markBotUnsubscribed(dataRoot, args.itemId)
    return { status: 'unsubscribed', itemId: args.itemId }
  }

  // Delete local SoR copy for skill/plugin only. Prefer the kind we derived;
  // fall back to both. Async because plugin removal now drains subagents +
  // disposes the pack backend before deleting (FIX 5/10).
  const tryRemove = async (kind: 'skill' | 'plugin', targetSlug: string): Promise<boolean> => {
    try {
      if (kind === 'skill') {
        const found = findSkillDirBySlug(dataRoot, targetSlug)
        if (found) {
          removeSkill(dataRoot, `skill:${targetSlug}`)
          return true
        }
      } else {
        const p = getPlugin(dataRoot, targetSlug)
        if (p) {
          await removePlugin(dataRoot, targetSlug)
          return true
        }
      }
    } catch (e) {
      console.warn(`[workshop] local delete failed for ${kind}:${targetSlug}: ${e instanceof Error ? e.message : String(e)}`)
    }
    return false
  }

  if (slug && slugKind) {
    if (slugKind !== 'bot') await tryRemove(slugKind, slug)
    // If the derived kind didn't match the requested kind, also try the requested kind
    // (covers map-kind drift after a tag change).
    if (slugKind !== args.kind && (args.kind === 'skill' || args.kind === 'plugin')) {
      await tryRemove(args.kind, slug)
    }
    return { status: 'unsubscribed', slug, itemId: args.itemId }
  }
  if (slug) {
    // slug without kind (should not happen, but be safe) — try both
    await tryRemove('skill', slug)
    await tryRemove('plugin', slug)
    return { status: 'unsubscribed', slug, itemId: args.itemId }
  }
  // No slug could be resolved (e.g. never installed locally) — still success:
  // Steam unsubscribe (if any) already attempted and map cleared.
  return { status: 'unsubscribed', itemId: args.itemId }
}

/**
 * Opportunistic sync: Steam auto-downloads subscribed items in background;
 * this copies ready items into SoR when the on-disk content differs (hash).
 * No polling download() and no timer — called on app start and when the
 * workshop tab mounts. Fail-closed, never throws.
 *
 * Tombstone guarantee: slugs the user uninstalled (agent/{skills,plugins}/
 * uninstalled.json) are never re-imported here, even when a lingering Steam
 * subscription keeps delivering updated content — uninstall must not resurrect.
 */
/**
 * Version of a package directory, read from its manifest. Plugins only - skills
 * have no version contract.
 */
function pkgVersionOf(root: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')) as { version?: unknown }
    return typeof raw.version === 'string' ? raw.version : null
  } catch {
    return null
  }
}

export async function syncWorkshopSubscriptions(dataRoot: string): Promise<{ synced: number; botsSynced?: string[]; pluginsChanged?: boolean }> {
  const steam = await getWorkshopClientAsync()
  if (steam === null) return { synced: 0 }
  const t0 = Date.now()
  // Dev-only counters (FATIAO_WS_TIMING=1): how many items took which path.
  const timing = process.env.FATIAO_WS_TIMING === '1'
  const stats = { fast: 0, hashed: 0 }
  let ids: bigint[]
  try {
    ids = (await steam.workshop.getSubscribedItems()) ?? []
  } catch {
    return { synced: 0 }
  }
  let synced = 0
  const botsSynced: string[] = []
  let pluginsChanged = false
  // Bots the user unsubscribed locally (possibly while Steam was offline) must
  // never be re-imported from a lingering Steam subscription.
  const unsubscribedBots = readUnsubscribedBotItems(dataRoot)
  const availableProviderIds = await collectAvailableProviderIds(dataRoot)
  const providerOpts = availableProviderIds ? { availableProviderIds } : {}
  // Read once per sync: tombstoned slugs are skipped for BOTH import and the
  // map-write (a tombstoned slug must not silently re-enter the subscriptions
  // map either — that would make uninstall look subscribed again in the UI).
  const tombstonedSkills = readUninstalledSkillSlugs(dataRoot)
  const tombstonedPlugins = readUninstalledPluginSlugs(dataRoot)
  const subMap = readSubscriptions(dataRoot)
  for (const id of ids) {
    // Native state/installInfo calls run on the main thread in-process; let the
    // window paint between items so a full-catalog sync never beachballs.
    await yieldToEventLoop()
    let idStr: string
    try {
      idStr = String(id)
    } catch {
      continue
    }
    // Handle bot subscriptions first (different marker/path)
    const botSub = subMap[idStr]
    if (botSub?.kind === 'bot') {
      if (unsubscribedBots.has(idStr)) continue
      let state: number
      try {
        state = await steam.workshop.state(id)
      } catch {
        continue
      }
      if (!itemReadyToImport(state)) continue

      const botMarker = BOT_PACKAGE_MARKER
      const botFolder = (await steam.workshop.installInfo(id))?.folder
      if (!botFolder) continue
      const botPackageRoot = resolvePackageRoot(botFolder, botMarker)
      if (!botPackageRoot) continue

      // Check if bot exists locally and is not default - use slug from subscription directly
      if (botSub.slug === DEFAULT_BOT_ID) continue
      const existingBot = getBot(dataRoot, botSub.slug)
      if (!existingBot) continue

      // Compute signature and check if update needed
      const sig = tryDirSignature(botPackageRoot, botMarker)
      if (botSub.sig && sig && botSub.sig === sig) {
        continue
      }

      // Import updated bot package using existingBotId from subscription
      try {
        const res = await importBotWorkshopPackage(dataRoot, botPackageRoot, { existingBotId: botSub.slug, ...providerOpts })
        writeSubscription(dataRoot, idStr, { kind: 'bot', slug: botSub.slug, ...(sig ? { sig } : {}) })
        botsSynced.push(botSub.slug)
        if (res.pluginsChanged) pluginsChanged = true
        synced++
      } catch (err) {
        warnImportFailure(idStr, botSub.slug, err)
      }
      continue
    }

    // UNKNOWN SUBSCRIPTION: initial install timed out with { status: 'downloading' }
    // Before skill/plugin loop, check if this is a bot package we need to import fresh
    const remembered = subMap[idStr]
    if (!remembered) {
      if (unsubscribedBots.has(idStr)) continue
      let state: number
      try {
        state = await steam.workshop.state(id)
      } catch {
        continue
      }
      if (!itemReadyToImport(state)) continue
      let info: { folder: string } | null = null
      try {
        info = await steam.workshop.installInfo(id)
      } catch {
        info = null
      }
      if (info?.folder) {
        const botMarker = BOT_PACKAGE_MARKER
        const botPackageRoot = resolvePackageRoot(info.folder, botMarker)
        if (botPackageRoot) {
          // Fresh import for unknown bot subscription
          try {
            const res = await importBotWorkshopPackage(dataRoot, botPackageRoot, providerOpts)
            const sig = tryDirSignature(botPackageRoot, botMarker)
            writeSubscription(dataRoot, idStr, { kind: 'bot', slug: res.botId, ...(sig ? { sig } : {}) })
            botsSynced.push(res.botId)
            if (res.pluginsChanged) pluginsChanged = true
            synced++
            continue
          } catch (err) {
            warnImportFailure(idStr, 'unknown-bot', err)
          }
        }
      }
    }

    // Try both markers: we don't know kind without querying tags, so probe both.
    // Prefer remembered kind to avoid double import attempt.
    const kinds: Array<'skill' | 'plugin'> = remembered && (remembered.kind === 'skill' || remembered.kind === 'plugin')
      ? [remembered.kind]
      : ['skill', 'plugin']
    for (const kind of kinds) {
      const marker = kind === 'skill' ? 'SKILL.md' : 'plugin.json'
      const isSkill = kind === 'skill'
      let state: number
      try {
        state = await steam.workshop.state(id)
      } catch {
        continue
      }
      if (!itemReadyToImport(state)) continue
      let info: { folder: string } | null
      try {
        info = await steam.workshop.installInfo(id)
      } catch {
        continue
      }
      if (!info?.folder) continue
      const packageRoot = resolvePackageRoot(info.folder, marker)
      if (!packageRoot) continue
      const slug = derivePackageSlug(packageRoot, info.folder, marker, isSkill)
      if (!slug) continue
      if (!isSkill && RETIRED_BUNDLED_SLUGS.has(slug)) continue
      // Tombstone guarantee (see function doc): never import or re-record a
      // slug the user uninstalled.
      if (isSkill ? tombstonedSkills.has(slug) : tombstonedPlugins.has(slug)) continue
      // Only sync if this item's slug matches the remembered one (or if no memory, first match wins).
      if (remembered && remembered.slug !== slug) continue
      const existingRoot = isSkill
        ? findSkillDirBySlug(dataRoot, slug)?.path
        : existsSync(join(pluginsRoot(dataRoot), slug))
          ? join(pluginsRoot(dataRoot), slug)
          : null
      let needsImport = true
      // Cheap size+mtime signature of the incoming package, computed once.
      const sig = tryDirSignature(packageRoot, marker)
      if (existingRoot && remembered?.sig && sig && remembered.sig === sig) {
        // Fast path: tree unchanged since we recorded the sig -> skip content hashing.
        needsImport = false
        if (timing) stats.fast++
      } else if (existingRoot) {
        if (timing) stats.hashed++
        try {
          const incomingHash = hashPackageDirCached(packageRoot, marker)
          const existingHash = hashPackageDirCached(existingRoot, marker)
          if (incomingHash === existingHash) needsImport = false
        } catch {
          // hash failure -> re-import
        }
      }
      if (!needsImport) {
        // Ensure map is up to date (and remember the dir signature so the next
        // sync can take the fast path) — skip the file write when nothing moved.
        const unchanged =
          Boolean(sig) &&
          remembered?.kind === kind &&
          remembered.slug === slug &&
          remembered.sig === sig
        if (!unchanged) {
          writeSubscription(dataRoot, idStr, { kind, slug, ...(sig ? { sig } : {}) })
        }
        break
      }
      // A stale Steam copy must not overwrite newer code. Bundled packs ship inside
      // the app package, so a client that has not finished downloading the latest
      // item yet used to hand us an older tree and the import silently replaced the
      // newer local copy with it (a payload pack then lost the fixes it shipped
      // with). Explicit user installs intentionally bypass this guard.
      if (!isSkill && existingRoot) {
        const incoming = pkgVersionOf(packageRoot)
        const installed = pkgVersionOf(existingRoot)
        const cmp = incoming && installed ? comparePkgVersions(incoming, installed) : null
        if (cmp === -1) {
          console.log(
            `[workshop] keeping installed ${slug} ${installed} - the Steam copy is older (${incoming}); ` +
              'steam://url/CommunityFilePage/' + idStr,
          )
          // Deliberately no subscription write: leave the sig unrecorded so a later,
          // actually newer download is imported instead of taking the fast path.
          continue
        }
      }
      // Park-overwrite import (same as reinstall path but without reinstall flag)
      try {
        const existing = isSkill ? findSkillDirBySlug(dataRoot, slug) : getPlugin(dataRoot, slug)
        if (existing) {
          const originalPath = isSkill
            ? (existing as { path: string }).path
            : join(pluginsRoot(dataRoot), slug)
          // FIX 10: same as the reinstall path — dispose before the rename.
          if (!isSkill) await deactivateBeforeReplace(slug)
          const parked = parkDir(originalPath)
          try {
            if (isSkill) importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
            else {
              importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })
              restoreParkedPluginState(parked, originalPath)
            }
            rmSync(parked, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
          } catch (err) {
            if (!existsSync(originalPath) && existsSync(parked)) {
              try {
                renameSync(parked, originalPath)
              } catch {}
            }
            // FIX 11: re-arm the pack backend we disposed for the replace so a
            // failed import does not leave the pack dead until restart.
            await activateImportedPlugin(dataRoot, kind, slug)
            warnImportFailure(idStr, slug, err)
            continue
          }
        } else {
          if (isSkill) importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
          else importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })
        }
        writeSubscription(dataRoot, idStr, { kind, slug, sig })
        // A regular pack import changes what the host can load: the IPC layer
        // must broadcast plugins-changed and refresh providers.
        if (!isSkill) pluginsChanged = true
        // FIX 11: make the freshly synced backend live in this process now.
        await activateImportedPlugin(dataRoot, kind, slug)
        synced++
      } catch (err) {
        // per-item best-effort (the failure itself is still surfaced once)
        warnImportFailure(idStr, slug, err)
      }
      break // one kind per itemId post-derive
    }
  }
  if (process.env.FATIAO_WS_TIMING === '1') {
    console.log(
      `[ws-timing] sync ${Date.now() - t0}ms (${ids.length} subscribed, ${synced} imported,` +
        ` fast=${stats.fast} hashed=${stats.hashed}, bots=${botsSynced.join(',')})`,
    )
  }
  return { synced, botsSynced, pluginsChanged }
}

/**
 * Serialized per `${kind}:${itemId}`: a double-click must not start two imports
 * of the same item (two Bots cloned, two writers racing the same dest dir).
 * Pre-slug awaits (subscribe/download) stay inside the lock on purpose — the
 * second caller then observes the first install and reports already_installed.
 */
const installLocks = new Map<string, Promise<void>>()

export async function installWorkshopItem(
  dataRoot: string,
  args: { itemId: string; kind: 'skill' | 'plugin' | 'bot'; reinstall?: boolean },
): Promise<InstallResult> {
  const key = `${args.kind}:${args.itemId}`
  const prev = installLocks.get(key)
  let release!: () => void
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  installLocks.set(key, mine)
  try {
    if (prev) await prev
    return await installWorkshopItemInner(dataRoot, args)
  } finally {
    release()
    // Identity check: only the tail removes the entry, never a predecessor.
    if (installLocks.get(key) === mine) installLocks.delete(key)
  }
}


