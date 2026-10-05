// familyTools.ts — capability-driven registration layer for the seven desktop
// tool families (windowsOps / file / clipboard / systemNotify / browser / web / deck).
//
// Declarations come from the OWNER pack's tools.json (kind 'desktop',
// target === name), or — for the families listed in SKILL_FAMILY_DIRS — from a
// BUNDLED, READ-ONLY skill directory (resources/skills/<slug>/tools.json) gated
// by that skill's enabled state. The host executor module for each family is
// dynamically imported and its ToolDefs bound to the declared names.
// syncFamilyRegistrations is an idempotent diff against the shared registry.

import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'node:url'
import type { ToolDef } from './types'
import { register, unregister, isRegistered, replaceTool, getTool } from './registry'
import { listPluginCapabilities, type CapabilityKey } from '../pluginHost/capabilityRegistry'
import { pluginsRoot } from '../pluginsStore'
import { validatePluginToolSpec, type PluginToolSpec } from '../pluginToolSpec'
import type { ToolRisk } from '../agent/types'
// activePackBackends is cycle-free here (hostBridge → pluginManifest only); used
// to read the windows pack backend's registered tool handlers for overlay.
import { activePackBackends } from '../plugins/hostBridge'
import { listSkills } from '../skillsStore'

// The seven families this layer owns. FamilyCap ⊂ CapabilityKey; scoped so the
// owner table is total without listing every (unrelated) manifest capability.
type FamilyCap = 'windowsOps' | 'file' | 'clipboard' | 'systemNotify' | 'browser' | 'web' | 'deck'

// Seed-layout pack dir names (resources/plugins/<slug>) for the PACK-owned
// families. Skill-owned families (SKILL_FAMILY_DIRS) live under resources/skills
// instead and are resolved from there — no pack dir for them.
const SEED_FAMILY_DIRS: Record<Exclude<FamilyCap, 'deck'>, string> = {
  windowsOps: 'windows',
  file: 'file',
  clipboard: 'clipboard',
  systemNotify: 'notify',
  browser: 'browser',
  web: 'web',
}

// Families whose declaration lives in a bundled SKILL instead of a pack:
// resources/skills/<slug>/tools.json. The gate is that skill's ENABLED state in
// the data root (skillsStore.listSkills — the same reader skill.setEnabled
// writes), so disabling/removing the skill unregisters the family.
//
// TRUST BOUNDARY (critical): the manifest is read ONLY from the read-only
// bundled seed root (findBundledSkillRoot). It must NEVER be read from
// <dataRoot>/agent/skills — the agent can write there, and a writable manifest
// could grant the agent host tools.
const SKILL_FAMILY_DIRS: Partial<Record<FamilyCap, string>> = {
  deck: 'fatiao-slides',
}

// A family's owner is the ENABLED plugin whose manifest declares the
// corresponding capability (the same rule capabilityRegistry uses for gating).
// Deterministic: when several packs declare the same family cap, the
// slug-sorted-first wins — mirroring listPluginCapabilities' ordering rule for
// multi-declarers. Null means no enabled pack declares the cap (family closed).
function resolveFamilyOwners(dataRoot: string): Record<FamilyCap, string | null> {
  const out = {} as Record<FamilyCap, string | null>
  for (const cap of FAMILY_ORDER) out[cap] = null
  const rows = listPluginCapabilities(dataRoot)
    .slice()
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  for (const { slug, capabilities } of rows) {
    for (const cap of FAMILY_ORDER) {
      // Skill-declared families have exactly one owner, the bundled skill; a
      // pack must never own them (see SKILL_FAMILY_DIRS / readFamilyDecls).
      if (SKILL_FAMILY_DIRS[cap]) continue
      if (out[cap]) continue
      const v = (capabilities as Record<string, unknown>)[cap]
      if (v === undefined || v === null) continue
      if (typeof v === 'object') {
        out[cap] = slug
        continue
      }
      if (v) out[cap] = slug
    }
  }
  return out
}

// Skill-declared families are owned by the bundled skill dir listed in
// SKILL_FAMILY_DIRS, gated on that skill being ENABLED in the data root. No
// second enablement source: listSkills is what skill.setEnabled mutates. An
// absent / disabled / removed skill yields no owner → the family is closed
// (fail-closed). Pack declarations cannot reopen a SKILL_FAMILY_DIRS cap.
function resolveSkillFamilyOwners(dataRoot: string): Partial<Record<FamilyCap, string>> {
  const out: Partial<Record<FamilyCap, string>> = {}
  const caps = Object.keys(SKILL_FAMILY_DIRS) as FamilyCap[]
  if (caps.length === 0) return out
  const enabled = new Set(listSkills(dataRoot).filter((r) => r.enabled).map((r) => r.slug))
  for (const cap of caps) {
    const dir = SKILL_FAMILY_DIRS[cap]
    if (dir && enabled.has(dir)) out[cap] = dir
  }
  return out
}

// Pre-dataRoot owner map for the test-only escape hatch (no manifest scan).
function seedFamilyOwners(): Record<FamilyCap, string | null> {
  const out = {} as Record<FamilyCap, string | null>
  for (const cap of FAMILY_ORDER) {
    out[cap] =
      SKILL_FAMILY_DIRS[cap] ?? SEED_FAMILY_DIRS[cap as Exclude<FamilyCap, 'deck'>] ?? null
  }
  return out
}

const FAMILY_ORDER: FamilyCap[] = ['windowsOps', 'file', 'clipboard', 'systemNotify', 'browser', 'web', 'deck']

export type FamilyDecl = {
  name: string
  target: string
  risk: ToolRisk
  description: string
  parameters: Record<string, unknown>
  cap: CapabilityKey
}

// Same read+validate loop as pluginRuntime.readPluginToolSpecs (that fn is
// private there). Per-tool validation delegates to the shared exported
// validatePluginToolSpec so the two paths agree; only JSON read + filter lives
// here. Fail-closed: read/parse errors contribute nothing, never throw.
function readFamilySpecsAt(packRoot: string, owner: string): PluginToolSpec[] {
  const file = join(packRoot, owner, 'tools.json')
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as { tools?: unknown }
    if (!Array.isArray(raw.tools)) return []
    const out: PluginToolSpec[] = []
    for (const t of raw.tools) {
      const v = validatePluginToolSpec(t)
      if (!v.ok || !v.tool) {
        console.warn(`[familyTools] skip bad tool in ${owner}/tools.json: ${v.message}`)
        continue
      }
      out.push(v.tool)
    }
    return out
  } catch (e) {
    console.warn(`[familyTools] failed to read ${owner}/tools.json`, e)
    return []
  }
}

function readFamilySpecs(dataRoot: string, owner: string): PluginToolSpec[] {
  return readFamilySpecsAt(pluginsRoot(dataRoot), owner)
}

/**
 * systemNotify family tool names, owned by the notify pack: the desktop
 * notification plus the two sound tools that moved here from the windows pack
 * (macOS port, Phase 6.3 — see the FAMILY_NAMESPACE comment below).
 */
const SYSTEM_NOTIFY_FAMILY = /^system\.(?:notify|beep|playSound)$/

// Family namespace each cap must stay inside. A declaration whose name does
// not match its cap's namespace is rejected (fail-closed) so a malformed or
// hostile owner pack cannot smuggle a foreign tool onto a privileged family.
const FAMILY_NAMESPACE: Record<FamilyCap, RegExp> = {
  // Sound moved to the systemNotify family (macOS port, Phase 6.3): the windows
  // pack is excluded from every shipped build, so owning the sound tools there
  // meant macOS had no sound at all.
  windowsOps: /^(?:mouse|key|vision|window)\./,
  file: /^file\./,
  clipboard: /^clipboard\./,
  systemNotify: SYSTEM_NOTIFY_FAMILY,
  browser: /^browser\./,
  web: /^web\./,
  deck: /^deck\./,
}

// Decls shared by the data-root reader (readFamilyDecls) and the test-only
// reader (readFamilyDeclsFromRoot). Both apply the same kind/target filter.
function toFamilyDecls(specs: PluginToolSpec[], cap: FamilyCap): FamilyDecl[] {
  const out: FamilyDecl[] = []
  for (const spec of specs) {
    if (spec.kind !== 'desktop') continue
    if (spec.target !== spec.name) continue
    if (!FAMILY_NAMESPACE[cap].test(spec.name)) {
      console.warn(`[familyTools] tool "${spec.name}" not in family namespace "${cap}"; skipping`)
      continue
    }
    out.push({
      name: spec.name,
      target: spec.target ?? spec.name,
      // ponytail: packs omitting `risk` default to 'none' (least-restrictive
      // gate). Tighten to a hard default if packs ever omit it.
      risk: spec.risk ?? 'none',
      description: spec.description,
      parameters: spec.parameters,
      cap,
    })
  }
  return out
}

/**
 * Locate the bundled seed pack root (resources/plugins) without a dataRoot.
 * Mirrors seedPlugins.findPluginSeedRoot's candidate walk so the @test-only
 * registerFamilyToolsForTest can read the seven owner packs directly. Returns
 * null when no root with a known owner pack is found — fail-closed.
 */
function findBundledPackRoot(): string | null {
  const candidates: string[] = []
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'plugins'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'plugins'))
    }
  } catch {
    // electron not available (or ESM context where require is undefined)
  }
  let selfDir: string | null = null
  try {
    selfDir = dirname(fileURLToPath(import.meta.url))
  } catch {
    selfDir = null
  }
  for (const base of [process.cwd(), selfDir ?? null].filter((x): x is string => !!x)) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'plugins'))
      candidates.push(join(cur, '..', 'resources', 'plugins'))
      const parent = resolve(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  for (const raw of candidates) {
    const p = resolve(raw)
    // A known owner pack present ⇒ this is the bundle root.
    if (existsSync(join(p, 'windows', 'plugin.json')) && existsSync(join(p, 'windows', 'tools.json'))) return p
  }
  return null
}

// Cached so the candidate walk runs once per process. undefined = not probed
// yet; null = probed and not found (fail-closed).
let bundledSkillRootCache: string | null | undefined

/**
 * Locate the bundled seed SKILL root (resources/skills) without a dataRoot.
 * Anchored on every skill family owner's SKILL.md so a random directory named
 * "skills" cannot pass. This is the ONLY root a skill-family declaration may be
 * read from (see SKILL_FAMILY_DIRS). Returns null — fail-closed — when no such
 * root is found.
 */
function findBundledSkillRoot(): string | null {
  if (bundledSkillRootCache !== undefined) return bundledSkillRootCache
  const anchors = Object.values(SKILL_FAMILY_DIRS).filter((s): s is string => !!s)
  if (anchors.length === 0) {
    bundledSkillRootCache = null
    return null
  }
  const candidates: string[] = []
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'skills'))
    }
    if (typeof app?.getAppPath === 'function') {
      candidates.push(join(app.getAppPath(), 'resources', 'skills'))
    }
  } catch {
    // electron not available (or ESM context where require is undefined)
  }
  let selfDir: string | null = null
  try {
    selfDir = dirname(fileURLToPath(import.meta.url))
  } catch {
    selfDir = null
  }
  for (const base of [process.cwd(), selfDir ?? null].filter((x): x is string => !!x)) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'skills'))
      candidates.push(join(cur, '..', 'resources', 'skills'))
      const parent = resolve(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  for (const raw of candidates) {
    const p = resolve(raw)
    if (anchors.every((a) => existsSync(join(p, a, 'SKILL.md')))) {
      bundledSkillRootCache = p
      return p
    }
  }
  bundledSkillRootCache = null
  return null
}

function readFamilyDeclsFromRoot(packRoot: string): FamilyDecl[] {
  const out: FamilyDecl[] = []
  // Skill-declared families live one level over: resources/skills/<slug>/tools.json.
  const skillRoot = resolve(join(packRoot, '..', 'skills'))
  for (const cap of FAMILY_ORDER) {
    const skillOwner = SKILL_FAMILY_DIRS[cap]
    if (skillOwner) {
      out.push(...toFamilyDecls(readFamilySpecsAt(skillRoot, skillOwner), cap))
      continue
    }
    out.push(...toFamilyDecls(readFamilySpecsAt(packRoot, SEED_FAMILY_DIRS[cap as Exclude<FamilyCap, 'deck'>]), cap))
  }
  return out
}

export function readFamilyDecls(dataRoot: string): FamilyDecl[] {
  const out: FamilyDecl[] = []
  const owners = resolveFamilyOwners(dataRoot)
  const skillOwners = resolveSkillFamilyOwners(dataRoot)
  const skillRoot = Object.keys(skillOwners).length > 0 ? findBundledSkillRoot() : null
  for (const cap of FAMILY_ORDER) {
    // Skill-declared caps are owned ONLY by the bundled skill. A pack declaring
    // the same capability must NOT reopen the family when the skill is
    // disabled/absent — so this branch never falls through to the pack owner.
    if (SKILL_FAMILY_DIRS[cap]) {
      const skillOwner = skillOwners[cap]
      // TRUST BOUNDARY: bundled read-only seed only — never the agent-writable
      // data-root skill copy. A missing seed root closes the family.
      if (skillOwner && skillRoot) {
        out.push(...toFamilyDecls(readFamilySpecsAt(skillRoot, skillOwner), cap))
      }
      continue
    }
    const owner = owners[cap]
    // Owner present ⇒ an enabled pack declares the family capability; both the
    // capability gate and the owner-present+enabled gate collapse into this.
    if (!owner) continue
    out.push(...toFamilyDecls(readFamilySpecs(dataRoot, owner), cap))
  }
  return out
}

// ── Executor binding ──

async function loadFamilyExecutors(
  names: string[],
  owners: Record<FamilyCap, string | null>,
): Promise<Map<string, ToolDef>> {
  const want = new Set(names)
  const needs = (pred: (n: string) => boolean) => [...want].some(pred)
  const map = new Map<string, ToolDef>()
  const addAll = (defs: ToolDef[]) => {
    for (const d of defs) map.set(d.name, d)
  }

  if (needs((n) => /^(mouse|key|vision|window)\./.test(n))) {
    const m = await import('./adapters')
    addAll(m.CORE_TOOLS)
    // S5b prefer-pack: overlay the windows pack backend handlers over the
    // host koffi executors when the pack ships a backend.js. loadPackBackend is
    // pulled via dynamic import (breaks the pluginRuntime → bridgePolicy →
    // familyTools cycle). Fail-closed: an import/register failure throws and
    // fails the whole sync. The host ToolDef's schema/description/risk are
    // preserved; only fn is replaced by the pack handler, so arg validation
    // stays identical. (system.beep / system.playSound used to be covered by
    // this loop; they moved to the systemNotify family — see FAMILY_NAMESPACE.)
    const { loadPackBackend } = await import('../pluginRuntime')
    const root = findBundledPackRoot()
    const owner = owners.windowsOps
    if (root && owner) {
      await loadPackBackend(join(root, owner), owner)
      const be = activePackBackends.get(owner)
      if (be) {
        const winNs = /^(?:mouse|key|vision|window)\./
        for (const def of m.CORE_TOOLS) {
          // only windowsOps-family host defs — CORE_TOOLS also carries
          // process.kill + web tools owned by other families.
          if (!winNs.test(def.name)) continue
          const pack = be.tools.get(def.name)
          const host = map.get(def.name)
          if (pack && host) map.set(def.name, { ...host, fn: pack.fn })
        }
      }
    }
  }
  if (needs((n) => n.startsWith('clipboard.') || SYSTEM_NOTIFY_FAMILY.test(n))) {
    const m = await import('./clipboardNotifyTools')
    addAll(m.CLIPBOARD_NOTIFY_TOOLS)
    // S4 prefer-pack: overlay the clipboard + notify pack backends'
    // handlers over the host executors when the packs ship a backend.js.
    // loadPackBackend is pulled via dynamic import (breaks the pluginRuntime →
    // bridgePolicy → familyTools cycle). Fail-closed: an import/register failure
    // throws and fails the whole sync. The host ToolDef's schema/description/risk
    // are preserved; only fn is replaced by the pack handler.
    const { loadPackBackend } = await import('../pluginRuntime')
    const root = findBundledPackRoot()
    const cbOwner = owners.clipboard
    if (root && cbOwner) {
      await loadPackBackend(join(root, cbOwner), cbOwner)
      const cb = activePackBackends.get(cbOwner)
      if (cb) {
        for (const name of ['clipboard.get', 'clipboard.set']) {
          const pack = cb.tools.get(name)
          const host = map.get(name)
          if (pack && host) map.set(name, { ...host, fn: pack.fn })
        }
      }
    }
    const nfOwner = owners.systemNotify
    if (root && nfOwner) {
      await loadPackBackend(join(root, nfOwner), nfOwner)
      const nf = activePackBackends.get(nfOwner)
      if (nf) {
        // Covers system.notify plus the two sound tools the notify pack took
        // over from the windows pack (macOS port, Phase 6.3).
        for (const name of ['system.notify', 'system.beep', 'system.playSound']) {
          const pack = nf.tools.get(name)
          const host = map.get(name)
          if (pack && host) map.set(name, { ...host, fn: pack.fn })
        }
      }
    }
  }
  if (needs((n) => n.startsWith('browser.'))) {
    const m = await import('./browserTools')
    addAll(m.BROWSER_TOOLS)
  }
  if (needs((n) => n.startsWith('file.'))) {
    const m = await import('./fileSearch')
    addAll(m.FILE_SEARCH_TOOLS)
    // S3 prefer-pack: overlay the file pack backend handlers over the host
    // executors when the pack ships a backend.js. loadPackBackend is pulled via
    // dynamic import (breaks the pluginRuntime → bridgePolicy → familyTools
    // cycle). It is fail-closed: an import/register failure throws and fails the
    // whole sync. The host ToolDef's schema/description/risk are preserved; only
    // fn is replaced by the pack handler, so arg validation stays identical.
    const { loadPackBackend } = await import('../pluginRuntime')
    const root = findBundledPackRoot()
    const owner = owners.file
    if (root && owner) {
      await loadPackBackend(join(root, owner), owner)
      const be = activePackBackends.get(owner)
      if (be) {
        for (const def of m.FILE_SEARCH_TOOLS) {
          const pack = be.tools.get(def.name)
          const host = map.get(def.name)
          if (pack && host) map.set(def.name, { ...host, fn: pack.fn })
        }
      }
    }
  }
  if (needs((n) => n.startsWith('web.'))) {
    // webTools re-exports WEB_SEARCH_TOOL from webSearch, so one import yields both.
    const m = await import('./webTools')
    addAll([m.WEB_FETCH_TOOL, m.WEB_SEARCH_TOOL])
    // S2 prefer-pack: overlay the web pack backend handlers over the host
    // executors when the pack ships a backend.js. loadPackBackend is pulled via
    // dynamic import (breaks the pluginRuntime → bridgePolicy → familyTools
    // cycle). It is fail-closed: an import/register failure throws and fails the
    // whole sync. The host ToolDef's schema/description/risk are preserved; only
    // fn is replaced by the pack handler, so arg validation stays identical.
    const { loadPackBackend } = await import('../pluginRuntime')
    const root = findBundledPackRoot()
    const owner = owners.web
    if (root && owner) {
      await loadPackBackend(join(root, owner), owner)
      const be = activePackBackends.get(owner)
      if (be) {
        for (const name of [m.WEB_FETCH_TOOL.name, m.WEB_SEARCH_TOOL.name]) {
          const pack = be.tools.get(name)
          const host = map.get(name)
          if (pack && host) map.set(name, { ...host, fn: pack.fn })
        }
      }
    }
  }
  if (needs((n) => n.startsWith('deck.'))) {
    // Host-only executor (no pack backend overlay): the deck engine lives in main.
    const m = await import('./deckTools')
    addAll(m.DECK_TOOLS)
  }
  return map
}

// ── Idempotent sync ──

const managed = new Set<string>()

// Serialize syncs: rapid enable/disable/remove toggles must not interleave
// (two concurrent diffs could double-register or double-unregister the same
// tool). Each call chains onto the previous one; a failed sync does not
// poison the chain for the next caller.
let syncChain: Promise<void> = Promise.resolve()
export function syncFamilyRegistrations(dataRoot: string): Promise<void> {
  const next = syncChain.then(() => doSyncFamilyRegistrations(dataRoot))
  syncChain = next.catch(() => {})
  return next
}

async function doSyncFamilyRegistrations(dataRoot: string): Promise<void> {
  const desired = readFamilyDecls(dataRoot).map((d) => d.name)
  const desiredSet = new Set(desired)
  const defs = await loadFamilyExecutors(desired, resolveFamilyOwners(dataRoot))

  for (const n of desired) {
    const def = defs.get(n)
    if (!def) {
      console.warn(`[familyTools] no executor def for ${n}; skipping`)
      continue
    }
    if (isRegistered(n)) {
      // S5b/S4/S3/S2 overlay: a core/host placeholder (fail-closed) may already
      // be registered; if the family executor's fn differs, replace it so the
      // pack-backed fn takes effect instead of the stub. See replaceTool() in
      // registry.ts. If fns match, leave the existing registration untouched.
      const existing = getTool(n)
      if (existing && existing.fn !== def.fn) replaceTool(def)
      managed.add(n)
      continue
    }
    register(def)
    managed.add(n)
  }

  for (const n of [...managed]) {
    if (!desiredSet.has(n)) {
      unregister(n)
      managed.delete(n)
    }
  }

  // Invalidation points: anything that mutates what readFamilyDecls returns —
  // this fn, plus the agent-tool enable/disable/remove path, plus IPC cap
  // toggles — must drop the per-dataRoot caches, or familyToolNames /
  // familyRiskMap keep returning a stale set (e.g. a just-unregistered tool
  // still gates 'allow').
  invalidateFamilyCaches(dataRoot)
}

/**
 * @test-only — full-surface escape hatch for E2E harnesses that need all seven
 * families' tools without seeding a dataRoot. Reads the declared tools
 * straight from the bundled seed root's seven owner packs, bypassing the
 * capability and owner-enable gates (fail-open by design, test only).
 * Idempotent: already-registered names are skipped, so it can be layered on
 * top of another registration call.
 */
export async function registerFamilyToolsForTest(): Promise<void> {
  // @test-only escape hatch. E2E harnesses run Electron unpackaged
  // (app.isPackaged === false) and pass through; a packaged production build
  // throws. A context with no loadable Electron fails closed too.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged) {
      throw new Error('[familyTools] test-only guard: registerFamilyToolsForTest')
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('[familyTools] test-only guard')) throw e
    throw new Error('[familyTools] test-only guard: registerFamilyToolsForTest')
  }
  const packRoot = findBundledPackRoot()
  if (!packRoot) throw new Error('[familyTools] registerFamilyToolsForTest: cannot locate bundled plugin packs')
  const names = readFamilyDeclsFromRoot(packRoot).map((d) => d.name)
  const defs = await loadFamilyExecutors(names, seedFamilyOwners())
  for (const n of names) {
    const def = defs.get(n)
    if (!def) {
      console.warn(`[familyTools] no executor def for ${n}; skipping`)
      continue
    }
    if (isRegistered(n)) {
      // S5b/S4/S3/S2 overlay: a core/host placeholder (fail-closed) may already
      // be registered by registerCoreTools; if the family executor's fn differs,
      // replace it so the pack-backed fn takes effect. See replaceTool().
      const existing = getTool(n)
      if (existing && existing.fn !== def.fn) replaceTool(def)
      continue
    }
    register(def)
  }
}

// ── Pure exports for bridgePolicy ──

let nameCache: { dataRoot: string; set: Set<string> } | null = null
export function familyToolNames(dataRoot: string): Set<string> {
  if (nameCache?.dataRoot === dataRoot) return nameCache.set
  const set = new Set<string>()
  for (const d of readFamilyDecls(dataRoot)) set.add(d.name)
  nameCache = { dataRoot, set }
  return set
}

let riskCache: { dataRoot: string; map: Map<string, ToolRisk> } | null = null
export function familyRiskMap(dataRoot: string): Map<string, ToolRisk> {
  if (riskCache?.dataRoot === dataRoot) return riskCache.map
  const map = new Map<string, ToolRisk>()
  for (const d of readFamilyDecls(dataRoot)) map.set(d.name, d.risk)
  riskCache = { dataRoot, map }
  return map
}

/**
 * Drop the per-dataRoot family caches (nameCache/riskCache). Pass a dataRoot
 * to clear only that root's entries (the shape syncFamilyRegistrations and the
 * agent-tool path use); omit it (undefined) to clear both caches entirely.
 * The agent-tool enable/disable/remove path calls this *before* re-syncing so
 * a stale familyToolNames/'allow' gate can't outlive a disabled owner pack.
 */
export function invalidateFamilyCaches(dataRoot?: string): void {
  if (dataRoot === undefined) {
    nameCache = null
    riskCache = null
    return
  }
  if (nameCache?.dataRoot === dataRoot) nameCache = null
  if (riskCache?.dataRoot === dataRoot) riskCache = null
}
